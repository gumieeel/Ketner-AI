/**
 * Сделка Ketner в CRM владельца: воронки, создание, этап и сумма (docs/SKILLS_V4.md, 2.1). Создание —
 * то же, что у сценариев (`scenarios/crm-deal.ts`, `scenarios/bitrix24-deal.ts`): с меткой действия и
 * поиском перед повтором. Какая CRM подключена, видно по аккаунту: одновременно бывает одна.
 */

import { Bitrix24Error } from '../bitrix24/api.js';
import {
  AMOCRM_LOST,
  AMOCRM_WON,
  addAmocrmNote,
  amocrmLeadUrl,
  getAmocrmDeal,
  listAmocrmPipelines,
  updateAmocrmDeal,
} from '../n8n/amocrm-api.js';
import {
  bitrix24DealUrl,
  createBitrix24DealHandler,
  getBitrix24Deal,
  itemsOf,
  plainComment,
  withBitrix24,
  type Bitrix24Call,
  type Bitrix24DealDeps,
} from '../scenarios/bitrix24-deal.js';
import { createDealHandler, withCrm, type DealDeps } from '../scenarios/crm-deal.js';
import type { HandlerResult } from '../scenarios/runner.js';
import type { CrmChange, CrmKind, CrmPipeline, CrmState } from './crm-stages.js';

export type CrmResult<T> = { ok: true; value: T } | { ok: false; code: string };

export interface NewCrmDeal {
  title: string;
  amount: number | null;
  name: string | null;
  contact: string | null;
  place: { pipelineId: number; stage: string };
}

export interface CrmLink {
  kind: CrmKind;
  /** Адрес аккаунта: `studio.amocrm.ru`, `firma.bitrix24.kz`. */
  account: string;
  pipelines(): Promise<CrmResult<CrmPipeline[]>>;
  /** `actionId` — метка: повтор найдёт уже созданную. */
  create(actionId: string, createdAt: string, deal: NewCrmDeal): Promise<HandlerResult>;
  /** `null` — сделки в CRM больше нет. */
  state(ref: string): Promise<CrmResult<CrmState | null>>;
  change(ref: string, change: CrmChange): Promise<CrmResult<void>>;
}

export interface CrmLinkDeps {
  amocrm: DealDeps;
  bitrix24: Bitrix24DealDeps;
}

/** `studio.amocrm.ru/9001` → `9001`. */
export const crmIdOf = (ref: string): string => ref.slice(ref.lastIndexOf('/') + 1);
/** Ссылка на сделку для владельца. */
export function crmUrl(kind: CrmKind, ref: string): string | null {
  const host = ref.slice(0, ref.lastIndexOf('/'));
  return kind === 'amocrm'
    ? amocrmLeadUrl(host, crmIdOf(ref))
    : bitrix24DealUrl(host, Number(crmIdOf(ref)));
}

const NOTE = 'Сделку ведёт Ketner («Продажи»).';
const contactLine = (contact: string) => `Контакт: ${contact}`;

const stepOf = ({ title, amount, name, contact, place }: NewCrmDeal) => ({
  do: 'record.create_external' as const,
  key: 'deal',
  title,
  amount,
  note: NOTE,
  lead: { name, contact, question: null },
  place: { pipeline: place.pipelineId, stage: place.stage },
});

/** Подключённая CRM; `null` — не подключена, доступ отозван или сейчас недоступна. */
export async function crmLink(deps: CrmLinkDeps, userId: string): Promise<CrmLink | null> {
  const webhook = deps.bitrix24.enabledFor(userId)
    ? deps.bitrix24.store.webhookOf(userId)
    : undefined;
  if (webhook) return bitrix24Link(deps.bitrix24, userId, webhook.host);
  const access = await deps.amocrm.access(userId);
  return typeof access === 'string' ? null : amocrmLink(deps.amocrm, userId, access.host);
}

type Handler = ReturnType<typeof createDealHandler>;
/** Обработчику сценария от запуска нужны только владелец и метка действия. */
const perform = (
  handler: Handler,
  userId: string,
  action: { id: string; createdAt: string },
  deal: NewCrmDeal,
): Promise<HandlerResult> =>
  handler.perform(stepOf(deal), {
    run: { userId },
    action,
    trial: false,
  } as unknown as Parameters<Handler['perform']>[1]);

function amocrmLink(deps: DealDeps, userId: string, account: string): CrmLink {
  const run = async <T>(work: Parameters<typeof withCrm<T>>[2]): Promise<CrmResult<T>> => {
    const result = await withCrm(deps, userId, async (api) =>
      // Подключили другой аккаунт: под тем же номером там чужая сделка.
      api.host === account ? { value: await work(api) } : null,
    );
    if (!result.ok) return result;
    return result.value
      ? { ok: true, value: result.value.value }
      : { ok: false, code: 'other_account' };
  };
  return {
    kind: 'amocrm',
    account,
    pipelines: () =>
      run(async (api) =>
        (await listAmocrmPipelines(api.host, api.token, api.fetchImpl)).map((pipeline) => ({
          id: pipeline.id,
          name: pipeline.name,
          stages: pipeline.stages.map(({ id, name }) => ({ id: String(id), name })),
          won: String(AMOCRM_WON),
          lost: String(AMOCRM_LOST),
        })),
      ),
    create: (id, createdAt, deal) =>
      perform(createDealHandler(deps), userId, { id, createdAt }, deal),
    state: (ref) =>
      run(async (api) => {
        const deal = await getAmocrmDeal(api.host, api.token, crmIdOf(ref), api.fetchImpl);
        return (
          deal && { pipelineId: deal.pipelineId, stage: String(deal.statusId), amount: deal.price }
        );
      }),
    change: (ref, { place, amount, contact }) =>
      run(async (api) => {
        const id = crmIdOf(ref);
        if (place || amount !== undefined) {
          await updateAmocrmDeal(
            api.host,
            api.token,
            id,
            {
              ...(place
                ? { place: { pipelineId: place.pipelineId, statusId: Number(place.stage) } }
                : {}),
              ...(amount === undefined ? {} : { price: amount }),
            },
            api.fetchImpl,
          );
        }
        if (contact) {
          await addAmocrmNote(api.host, api.token, id, contactLine(contact), api.fetchImpl);
        }
      }),
  };
}

function bitrix24Link(deps: Bitrix24DealDeps, userId: string, account: string): CrmLink {
  const run = async <T>(work: (call: Bitrix24Call) => Promise<T>): Promise<CrmResult<T>> => {
    const result = await withBitrix24(deps, userId, async (call, webhook) =>
      webhook.host === account ? { value: await work(call) } : null,
    );
    if (!result.ok) return result;
    return result.value
      ? { ok: true, value: result.value.value }
      : { ok: false, code: 'other_account' };
  };
  const pipelineOf = async (call: Bitrix24Call, item: Record<string, unknown>) => {
    const id = Number(item.id);
    const stages = itemsOf(
      await call('crm.deal.category.stage.list', {
        filter: ['categoryId', '=', id],
        pagination: { limit: 100 },
      }),
    );
    const closed = (semantics: string) =>
      String(stages.find((stage) => stage.semantics === semantics)?.stageId ?? '');
    return {
      id,
      name: String(item.name ?? '').slice(0, 100),
      stages: stages
        .filter((stage) => stage.semantics === 'process')
        .map((stage) => ({
          id: String(stage.stageId),
          name: String(stage.name ?? stage.stageId).slice(0, 100),
        })),
      won: closed('success'),
      lost: closed('failure'),
    };
  };
  return {
    kind: 'bitrix24',
    account,
    pipelines: () =>
      run(async (call) => {
        const items = itemsOf(
          await call('crm.deal.category.list', { pagination: { limit: PIPELINES_MAX } }),
        );
        const sorted = [...items].sort(
          (a, b) => Number(b.isDefault === true) - Number(a.isDefault === true),
        );
        const pipelines: CrmPipeline[] = [];
        // По одному: предел Bitrix24 — два запроса в секунду.
        for (const item of sorted) pipelines.push(await pipelineOf(call, item));
        return pipelines;
      }),
    create: (id, createdAt, deal) =>
      perform(createBitrix24DealHandler(deps), userId, { id, createdAt }, deal),
    state: (ref) =>
      run(async (call) => {
        try {
          const deal = await getBitrix24Deal(call, Number(crmIdOf(ref)));
          return { pipelineId: deal.categoryId, stage: deal.stageId, amount: deal.opportunity };
        } catch (error) {
          if (error instanceof Bitrix24Error && error.code === 'not_found') return null;
          throw error;
        }
      }),
    change: (ref, { place, amount, contact }) =>
      run(async (call) => {
        const id = Number(crmIdOf(ref));
        if (place || amount !== undefined) {
          await call('crm.deal.update', {
            id,
            fields: {
              // Стадию другой воронки без самой воронки Bitrix24 молча не меняет: передаём обе.
              ...(place ? { categoryId: place.pipelineId, stageId: place.stage } : {}),
              ...(amount === undefined ? {} : { opportunity: amount }),
            },
          });
        }
        if (contact) {
          await call(
            'crm.timeline.comment.add',
            {
              fields: {
                ENTITY_ID: id,
                ENTITY_TYPE: 'deal',
                COMMENT: plainComment(contactLine(contact)),
              },
            },
            { classic: true },
          );
        }
      }),
  };
}

const PIPELINES_MAX = 20;
