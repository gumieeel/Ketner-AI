/**
 * Сделка в Bitrix24 владельца из сценария (docs/BITRIX24.md, 4).
 *
 * - Повторы: у сделки стоит `originId` — id действия. Перед созданием Ketner ищет сделку с ним, а сам
 *   запрос несёт `Idempotency-Key`: ответ потерян — второй сделки не будет.
 * - Контакт с тем же телефоном или почтой привязываем как есть и ничего в нём не меняем: в форме
 *   можно написать чужой номер.
 * - Воронку и стадию выбирает Bitrix24: первая стадия основной воронки. Они запоминаются: по ним
 *   видно, трогал ли сделку владелец.
 * - Отмена переносит сделку на провальную стадию, а не удаляет: что удалённое попадёт в корзину, в
 *   документации метода не сказано.
 */

import {
  Bitrix24Error,
  callBitrix24,
  type Bitrix24ErrorCode,
  type Bitrix24Webhook,
} from '../bitrix24/api.js';
import type { Bitrix24Store } from '../bitrix24/store.js';
import { amocrmContactKind } from '../n8n/catalogue.js';
import { DEAL_UNDO_MS } from './crm-deal.js';
import type { PlannedStep } from './plan.js';
import type { ActionHandler, HandlerResult } from './runner.js';
import type { ActionOutcome, AiAction } from './store.js';

const ORIGINATOR = 'ketner';
const TITLE_MAX = 255;
const DEAL_FIELDS = ['id', 'title', 'opportunity', 'categoryId', 'stageId', 'stageSemanticId'];

type DealStep = Extract<PlannedStep, { do: 'record.create_external' }>;

export interface Bitrix24DealDeps {
  store: Pick<Bitrix24Store, 'activeOf' | 'webhookOf' | 'noted'>;
  /** Выключатель и пилот: закрыто — сделки ждут, а не создаются. */
  enabledFor: (userId: string) => boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface Bitrix24Deal {
  id: number;
  title: string;
  opportunity: number;
  categoryId: number;
  stageId: string;
  lost: boolean;
}

export type Bitrix24Call = (
  method: string,
  params: Record<string, unknown>,
  options?: { classic?: boolean; idempotencyKey?: string },
) => Promise<unknown>;

/** Bitrix24 точно ничего не сделал, и повтор не поможет. */
const REFUSED: ReadonlySet<Bitrix24ErrorCode> = new Set(['rejected', 'forbidden', 'unsupported']);

/** Запросы действующей ссылкой; что ссылка больше не работает, запоминается для карточки. */
export async function withBitrix24<T>(
  deps: Bitrix24DealDeps,
  userId: string,
  run: (call: Bitrix24Call, webhook: Bitrix24Webhook) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: Bitrix24ErrorCode | 'disconnected' }> {
  const webhook = deps.enabledFor(userId) ? deps.store.webhookOf(userId) : undefined;
  if (!webhook) return { ok: false, code: 'disconnected' };
  let failure: Bitrix24ErrorCode | null = null;
  let value: T;
  try {
    value = await run(
      (method, params, options) =>
        callBitrix24(webhook, method, params, {
          ...options,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        }),
      webhook,
    );
  } catch (error) {
    if (!(error instanceof Bitrix24Error)) throw error;
    failure = error.code;
  }
  // Отметка для карточки: её сбой не меняет того, что стало со сделкой.
  await deps.store.noted(userId, webhook, failure).catch(() => undefined);
  return failure === null ? { ok: true, value: value! } : { ok: false, code: failure };
}

export const itemsOf = (result: unknown): Record<string, unknown>[] => {
  const items = (result as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Bitrix24Error('bad_response');
  return items as Record<string, unknown>[];
};

const idOf = (value: unknown): number => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Bitrix24Error('bad_response');
  return id;
};

const toDeal = (item: Record<string, unknown>): Bitrix24Deal => ({
  id: idOf(item.id),
  title: String(item.title ?? ''),
  opportunity: Number(item.opportunity ?? 0),
  categoryId: Number(item.categoryId ?? 0),
  stageId: String(item.stageId ?? ''),
  lost: item.stageSemanticId === 'F',
});

export async function getBitrix24Deal(call: Bitrix24Call, id: number): Promise<Bitrix24Deal> {
  const result = (await call('crm.deal.get', { id, select: DEAL_FIELDS })) as {
    item?: Record<string, unknown>;
  } | null;
  if (!result?.item) throw new Bitrix24Error('bad_response');
  return toDeal(result.item);
}

/** Сделка этого действия, если прошлая попытка успела. */
async function findDeal(call: Bitrix24Call, actionId: string): Promise<Bitrix24Deal | null> {
  const [item] = itemsOf(
    await call('crm.deal.list', {
      select: DEAL_FIELDS,
      filter: [
        ['originatorId', '=', ORIGINATOR],
        ['originId', '=', actionId],
      ],
      pagination: { limit: 1 },
    }),
  );
  return item ? toDeal(item) : null;
}

export const bitrix24DealUrl = (host: string, id: number) =>
  `https://${host}/crm/deal/details/${id}/`;

/** Комментарий Bitrix24 понимает разметку: в тексте клиента её быть не должно. */
export const plainComment = (text: string): string =>
  text.replace(/[[\]<>]/g, (char) => ({ '[': '(', ']': ')', '<': '‹', '>': '›' })[char]!);

const titleOf = (title: string, trial: boolean): string =>
  (trial ? `Проба: ${title}` : title).slice(0, TITLE_MAX);

/** Номер, каким его могли записать в Bitrix24: `8 700…` и `+7 700…` — один и тот же. */
function searchValues(kind: 'PHONE' | 'EMAIL', contact: string): string[] {
  if (kind === 'EMAIL') return [contact];
  const digits = contact.replace(/\D/g, '');
  return [
    ...new Set([contact, /^[78]\d{10}$/.test(digits) ? `+7${digits.slice(1)}` : `+${digits}`]),
  ];
}

/** Id контакта или `null`: контакта нет или Bitrix24 его не принял — тогда он в комментарии. */
async function contactOf(
  call: Bitrix24Call,
  { lead }: DealStep,
  actionId: string,
): Promise<number | null> {
  const contact = lead.contact?.trim() ?? '';
  const kind = amocrmContactKind(contact);
  const name = lead.name?.trim() || contact;
  if (!name) return null;
  try {
    if (kind) {
      const found = (await call(
        'crm.duplicate.findbycomm',
        { entity_type: 'CONTACT', type: kind, values: searchValues(kind, contact) },
        { classic: true },
      )) as { CONTACT?: unknown } | null;
      const ids = Array.isArray(found?.CONTACT) ? found.CONTACT.map(idOf) : [];
      if (ids.length > 0) return Math.min(...ids);
    }
    const field = kind === 'EMAIL' ? 'email' : 'phone';
    const added = (await call(
      'crm.contact.add',
      {
        fields: {
          name: name.slice(0, TITLE_MAX),
          ...(kind ? { [field]: [{ valueTypeId: 'WORK', value: contact.slice(0, 200) }] } : {}),
        },
      },
      { idempotencyKey: `${actionId}-contact` },
    )) as { id?: unknown } | null;
    return idOf(added?.id);
  } catch (error) {
    if (error instanceof Bitrix24Error && REFUSED.has(error.code)) return null;
    throw error;
  }
}

export function createBitrix24DealHandler(
  deps: Bitrix24DealDeps,
): ActionHandler<'record.create_external'> {
  const now = () => deps.now?.() ?? Date.now();
  const details = (step: DealStep) => ({
    crm: 'bitrix24',
    title: step.title,
    amount: step.amount,
    name: step.lead.name,
    contact: step.lead.contact,
    note: step.note,
  });
  const done = (step: DealStep, host: string, deal: Bitrix24Deal): ActionOutcome => ({
    status: 'done',
    details: { ...details(step), categoryId: deal.categoryId, stageId: deal.stageId },
    targetUrl: bitrix24DealUrl(host, deal.id),
    targetRef: `${host}/${deal.id}`,
    undo: { kind: 'partial', until: new Date(now() + DEAL_UNDO_MS).toISOString() },
  });

  return {
    details,
    async perform(step, { run, action, trial }) {
      // Создание сделки могло дойти, даже если ответа нет.
      let sent = false;
      const made = await withBitrix24(deps, run.userId, async (call, { host }) => {
        const before = await findDeal(call, action.id);
        if (before) return done(step, host, before);
        const contactId = await contactOf(call, step, action.id);
        const contact = step.lead.contact?.trim() ?? '';
        // Ник, ссылка или контакт, который Bitrix24 не принял, — в комментарий.
        const loose = contact && (contactId === null || !amocrmContactKind(contact));
        const comments = [step.note, loose ? `Контакт: ${contact}` : null]
          .filter(Boolean)
          .join('\n');
        sent = true;
        const added = (await call(
          'crm.deal.add',
          {
            fields: {
              title: titleOf(step.title, trial),
              ...(step.amount === null ? {} : { opportunity: step.amount }),
              ...(contactId === null ? {} : { contactsId: [contactId] }),
              ...(step.place ? { categoryId: step.place.pipeline, stageId: step.place.stage } : {}),
              ...(comments ? { comments: plainComment(comments) } : {}),
              originatorId: ORIGINATOR,
              originId: action.id,
            },
          },
          { idempotencyKey: action.id },
        )) as { id?: unknown } | null;
        const id = idOf(added?.id);
        try {
          return done(step, host, await getBitrix24Deal(call, id));
        } catch (error) {
          if (!(error instanceof Bitrix24Error)) throw error;
          // Сделка есть, но на какой она стадии — неизвестно: отменить её мы не сможем.
          return {
            status: 'done',
            targetUrl: bitrix24DealUrl(host, id),
            targetRef: `${host}/${id}`,
          } satisfies ActionOutcome;
        }
      });
      if (made.ok) return { ...made.value, counted: true };
      const { code } = made;
      if (code !== 'disconnected' && REFUSED.has(code))
        return { status: 'failed', errorCode: code };
      // Повтор сначала поищет сделку. Проба повтора не ждёт.
      return trial && sent && (code === 'unavailable' || code === 'bad_response')
        ? { status: 'unknown', errorCode: 'no_answer' }
        : ({ status: 'later', errorCode: code } satisfies HandlerResult);
    },
    async check(step, { run, action }) {
      const found = await withBitrix24(deps, run.userId, async (call, { host }) => {
        const deal = await findDeal(call, action.id);
        return deal && done(step, host, deal);
      });
      return found.ok ? (found.value ?? 'not_done') : null;
    },
  };
}

/** «Закрыть сделку». Сделку меняли или вели дальше — не трогаем. */
export async function undoBitrix24Deal(
  deps: Bitrix24DealDeps,
  action: AiAction,
): Promise<'closed' | 'changed' | { failed: string }> {
  const [host, id] = (action.targetRef ?? '').split('/');
  const { title, amount, categoryId, stageId } = action.details;
  const result = await withBitrix24(deps, action.userId, async (call, webhook) => {
    // Подключили другой Bitrix24: под тем же номером там чужая сделка.
    if (webhook.host !== host || !id) return { failed: 'other_account' };
    let deal: Bitrix24Deal;
    try {
      deal = await getBitrix24Deal(call, Number(id));
    } catch (error) {
      if (error instanceof Bitrix24Error && error.code === 'not_found') return 'closed' as const;
      throw error;
    }
    if (deal.lost) return 'closed' as const;
    const untouched =
      deal.title === titleOf(String(title), action.trial) &&
      deal.opportunity === (typeof amount === 'number' ? amount : 0) &&
      deal.categoryId === categoryId &&
      deal.stageId === stageId;
    if (!untouched) return 'changed' as const;
    const stages = itemsOf(
      await call('crm.deal.category.stage.list', {
        filter: ['categoryId', '=', deal.categoryId],
        pagination: { limit: 100 },
      }),
    );
    const lost = stages.find((stage) => stage.semantics === 'failure')?.stageId;
    if (typeof lost !== 'string') return { failed: 'no_stage' };
    await call('crm.deal.update', { id: deal.id, fields: { stageId: lost } });
    return 'closed' as const;
  });
  return result.ok ? result.value : { failed: result.code };
}
