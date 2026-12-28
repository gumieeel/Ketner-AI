/**
 * Сделка в amoCRM владельца из сценария (docs/CORE_V3.md, разделы 2.4 и 6; docs/N8N_AMOCRM.md) —
 * напрямую, без n8n.
 *
 * - Ключа от повторов у amoCRM нет, поэтому в конце названия стоит метка действия, и перед каждым
 *   созданием Ketner смотрит, нет ли уже сделки с ней.
 * - Этап — первый в главной воронке. Он запоминается: по нему видно, трогал ли сделку владелец.
 * - Отмена закрывает сделку как нереализованную, а не удаляет: удаление через API не подтверждено.
 */

import {
  AMOCRM_LOST,
  AmocrmApiError,
  addAmocrmNote,
  amocrmLeadUrl,
  closeAmocrmDeal,
  createAmocrmDeal,
  findNewAmocrmDeal,
  getAmocrmDeal,
  listAmocrmPipelines,
} from '../n8n/amocrm-api.js';
import { amocrmContactKind, amocrmLeadMark } from '../n8n/catalogue.js';
import type { PlannedStep } from './plan.js';
import type { ActionHandler, HandlerResult } from './runner.js';
import type { ActionOutcome, AiAction } from './store.js';

export const DEAL_UNDO_MS = 30 * 24 * 60 * 60_000;
/** Часы у Ketner и amoCRM могут расходиться. */
const CLOCK_SKEW_MS = 10 * 60_000;
const NAME_MAX = 255;

type Access = { accessToken: string; host: string };

export interface DealDeps {
  /** Действующий токен аккаунта; `renew` — прежний amoCRM отклонила. */
  access: (
    userId: string,
    renew?: boolean,
  ) => Promise<Access | 'disconnected' | 'reconnect' | 'unavailable'>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

type DealStep = Extract<PlannedStep, { do: 'record.create_external' }>;
interface Api {
  host: string;
  token: string;
  fetchImpl: typeof fetch;
}

/** Запросы с действующим токеном; отклонён — один раз с новым. */
export async function withCrm<T>(
  deps: DealDeps,
  userId: string,
  run: (api: Api) => Promise<T>,
): Promise<{ ok: true; value: T; host: string } | { ok: false; code: string }> {
  for (const renew of [false, true]) {
    const access = await deps.access(userId, renew);
    if (typeof access === 'string') return { ok: false, code: access };
    const { host, accessToken: token } = access;
    try {
      const value = await run({ host, token, fetchImpl: deps.fetchImpl ?? fetch });
      return { ok: true, value, host };
    } catch (error) {
      if (!(error instanceof AmocrmApiError)) throw error;
      if (error.code !== 'unauthorized' || renew) return { ok: false, code: error.code };
    }
  }
  return { ok: false, code: 'unauthorized' };
}

/** Название с меткой действия: по ней сделка находится, если ответ потерян. */
export function dealName(title: string, actionId: string, trial: boolean): string {
  const tail = ` · ${amocrmLeadMark(actionId)}`;
  const name = trial ? `Проба: ${title}` : title;
  return name.slice(0, NAME_MAX - tail.length) + tail;
}

/** Первый этап главной воронки. */
async function firstStage(api: Api) {
  const pipelines = await listAmocrmPipelines(api.host, api.token, api.fetchImpl);
  const found = pipelines.find((pipeline) => pipeline.stages.length > 0);
  return found ? { pipelineId: found.id, statusId: found.stages[0]!.id } : null;
}

function noteOf({ note, lead }: DealStep): string {
  const contact = lead.contact?.trim();
  return [
    note,
    // Ник или ссылка: своего поля в контакте у них нет.
    contact && !amocrmContactKind(contact) ? `Контакт: ${contact}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

export function createDealHandler(deps: DealDeps): ActionHandler<'record.create_external'> {
  const now = () => deps.now?.() ?? Date.now();
  const details = (step: DealStep) => ({
    crm: 'amocrm',
    title: step.title,
    // Сумма в amoCRM — целое число.
    amount: step.amount === null ? null : Math.round(step.amount),
    name: step.lead.name,
    contact: step.lead.contact,
    note: step.note,
  });
  const find = (api: Api, action: AiAction) =>
    findNewAmocrmDeal(
      api.host,
      api.token,
      amocrmLeadMark(action.id),
      Date.parse(action.createdAt) - CLOCK_SKEW_MS,
      api.fetchImpl,
    );
  const done = (
    step: DealStep,
    host: string,
    deal: { id: string; pipelineId: number; statusId: number },
    noteMissing: boolean,
  ): ActionOutcome => {
    const url = amocrmLeadUrl(host, deal.id);
    return {
      status: 'done',
      details: {
        ...details(step),
        pipelineId: deal.pipelineId,
        statusId: deal.statusId,
        ...(noteMissing ? { noteMissing } : {}),
      },
      ...(url ? { targetUrl: url } : {}),
      targetRef: `${host}/${deal.id}`,
      undo: { kind: 'partial', until: new Date(now() + DEAL_UNDO_MS).toISOString() },
    };
  };

  return {
    details,
    async perform(step, { run, action, trial }) {
      const note = noteOf(step);
      const found = await withCrm(deps, run.userId, async (api) => ({
        // Прошлая попытка могла успеть: ответ не дошёл, а сделка есть.
        deal: await find(api, action),
        place: step.place
          ? { pipelineId: step.place.pipeline, statusId: Number(step.place.stage) }
          : await firstStage(api),
      }));
      if (!found.ok) return { status: 'later', errorCode: found.code };
      const { deal, place } = found.value;
      // Примечание к сделке, созданной раньше, могло не записаться: владелец увидит это в журнале.
      if (deal) return { ...done(step, found.host, deal, note !== ''), counted: true };
      if (!place) return { status: 'failed', errorCode: 'no_pipeline' };

      const contact = step.lead.contact?.trim() ?? '';
      const kind = amocrmContactKind(contact);
      const person = step.lead.name?.trim() || contact;
      const created = await withCrm(deps, run.userId, (api) =>
        createAmocrmDeal(
          api.host,
          api.token,
          {
            name: dealName(step.title, action.id, trial),
            price: step.amount === null ? null : Math.round(step.amount),
            ...place,
            contact: person
              ? { name: person.slice(0, NAME_MAX), kind, value: contact.slice(0, 200) }
              : null,
          },
          api.fetchImpl,
        ),
      );
      if (!created.ok) {
        if (created.code === 'rejected') return { status: 'failed', errorCode: 'rejected' };
        const unclear = created.code === 'unavailable' || created.code === 'bad_response';
        // Повтор сначала поищет сделку по метке. Проба повтора не ждёт.
        return trial && unclear
          ? { status: 'unknown', errorCode: 'no_answer' }
          : ({ status: 'later', errorCode: created.code } satisfies HandlerResult);
      }
      const noted =
        note === '' ||
        (
          await withCrm(deps, run.userId, (api) =>
            addAmocrmNote(api.host, api.token, created.value, note, api.fetchImpl),
          )
        ).ok;
      return {
        ...done(step, created.host, { id: created.value, ...place }, !noted),
        counted: true,
      };
    },
    async check(step, { run, action }) {
      const found = await withCrm(deps, run.userId, (api) => find(api, action));
      if (!found.ok) return null;
      return found.value ? done(step, found.host, found.value, noteOf(step) !== '') : 'not_done';
    },
  };
}

/** «Закрыть сделку». Сделку меняли или вели дальше — не трогаем. */
export async function undoDeal(
  deps: DealDeps,
  action: AiAction,
): Promise<'closed' | 'changed' | { failed: string }> {
  const [host, id] = (action.targetRef ?? '').split('/');
  const { title, amount, pipelineId, statusId } = action.details;
  const result = await withCrm(deps, action.userId, async (api) => {
    // Подключили другой аккаунт amoCRM: под тем же номером там чужая сделка.
    if (api.host !== host || !id) return { failed: 'other_account' };
    const deal = await getAmocrmDeal(api.host, api.token, id, api.fetchImpl);
    if (!deal || deal.statusId === AMOCRM_LOST) return 'closed' as const;
    const untouched =
      deal.name === dealName(String(title), action.id, action.trial) &&
      deal.price === (typeof amount === 'number' ? amount : 0) &&
      deal.pipelineId === pipelineId &&
      deal.statusId === statusId;
    if (!untouched) return 'changed' as const;
    await closeAmocrmDeal(api.host, api.token, deal, api.fetchImpl);
    await addAmocrmNote(
      api.host,
      api.token,
      id,
      'Сделка закрыта из журнала Ketner.',
      api.fetchImpl,
    ).catch(() => undefined);
    return 'closed' as const;
  });
  return result.ok ? result.value : { failed: result.code };
}
