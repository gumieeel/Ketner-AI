/**
 * Сделки «Продаж» — в CRM владельца, только в одну сторону (docs/SKILLS_V4.md, 2.1): создание, этап,
 * сумма, контакт. Раз в минуту, без модели.
 *
 * - Сделку уже создал сценарий — берём её, второй не будет.
 * - Этап или сумму в CRM поменяли руками — дальше их не трогаем.
 * - CRM не ответила — повтор позже: сначала ищем сделку по метке.
 */

import type { ActionOutcome } from '../scenarios/store.js';
import type { CrmLink } from './crm-link.js';
import { crmActionId, type CrmStore } from './crm-store.js';
import { crmAmount, crmChange, differs, type CrmMark, type CrmSettings } from './crm-stages.js';
import type { DealStore } from './deal-store.js';
import type { Deal } from './deals.js';

const MINUTE = 60_000;
/** Пауза перед повтором; за сутки не вышло — «не создана». */
const RETRY_MS = 10 * MINUTE;
const GIVE_UP_MS = 24 * 60 * MINUTE;
/** За обход на аккаунт: у Bitrix24 на одну сделку уходит до пяти запросов, а предел — два в секунду. */
const PER_SWEEP = 5;
const ACCOUNTS = 200;

export interface CrmSyncDeps {
  enabledFor: (userId: string) => boolean;
  store: () => CrmStore | null;
  deals: () => Pick<DealStore, 'settings'> | null;
  link: (userId: string) => Promise<CrmLink | null>;
  /** Включён шаблон «Заявка → amoCRM»: он уже создаёт сделки по заявкам. */
  templateOn: (userId: string) => boolean;
  /** Не кончились ли действия месяца (scenarios/limits.ts). */
  allowed: (userId: string) => Promise<boolean>;
  now?: () => number;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export class CrmSync {
  private readonly now: () => number;
  private busy = false;

  constructor(private readonly deps: CrmSyncDeps) {
    this.now = deps.now ?? Date.now;
  }

  async sweep(): Promise<void> {
    const store = this.deps.store();
    if (!store || this.busy) return;
    this.busy = true;
    try {
      for (const { userId, settings } of await store.accounts(ACCOUNTS)) {
        if (!this.deps.enabledFor(userId) || this.deps.templateOn(userId)) continue;
        try {
          await this.account(store, userId, settings);
        } catch (error) {
          console.error(`[skills] сделки не переданы в CRM: ${errorName(error)}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async account(store: CrmStore, userId: string, settings: CrmSettings): Promise<void> {
    const link = await this.deps.link(userId);
    if (!link || link.kind !== settings.kind || link.account !== settings.account) return;
    const currency = (await this.deps.deals()!.settings(userId)).currency;
    for (const { deal, mark } of await store.changed(userId, link.kind, link.account, PER_SWEEP)) {
      if (!(await this.update(store, link, settings, currency, deal, mark))) return;
    }
    for (const deal of await store.fresh(userId, settings.since, RETRY_MS, PER_SWEEP)) {
      if (!(await this.add(store, link, settings, currency, deal))) return;
    }
  }

  /** `false` — CRM сейчас не отвечает: остальные сделки подождут. */
  private async add(
    store: CrmStore,
    link: CrmLink,
    settings: CrmSettings,
    currency: string,
    deal: Deal,
  ): Promise<boolean> {
    const made = await store.byScenario(deal, link.kind, link.account);
    if (made) {
      const state = await link.state(made.ref);
      if (!state.ok) return false;
      const { pipelineId, statusId, categoryId, stageId, amount, contact } = made.details;
      await store.adopt(deal, link.kind, made.ref, {
        // Сценарий кладёт заявку: этап и сумма, которых он не знал, уйдут следующим обходом.
        stage: 'new',
        amount: typeof amount === 'number' ? amount : null,
        contact: typeof contact === 'string' ? contact : null,
        pipelineId: Number(pipelineId ?? categoryId ?? state.value?.pipelineId),
        crmStage: String(statusId ?? stageId ?? state.value?.stage),
        crmAmount: typeof amount === 'number' ? amount : 0,
        ...(state.value ? {} : { gone: true as const }),
      });
      return true;
    }
    if (!(await this.deps.allowed(deal.userId))) return false;
    const task = await store.start(deal, link.kind, RETRY_MS);
    if (!task) return true;
    const place = { pipelineId: settings.pipelineId, stage: settings.stages[deal.stage] };
    const amount = crmAmount(deal, currency, link.kind);
    const result = await link.create(crmActionId(deal.id), task.startedAt, {
      title: deal.title,
      amount,
      name: deal.customerName,
      contact: deal.customerContact,
      place,
    });
    if (result.status === 'later') {
      if (this.now() - Date.parse(task.startedAt) >= GIVE_UP_MS) {
        await store.finish(deal, link.kind, { status: 'failed', errorCode: result.errorCode });
      }
      return false;
    }
    await store.finish(deal, link.kind, ownOutcome(result), {
      stage: deal.stage,
      amount,
      contact: deal.customerContact,
      ...placed(result, place),
      crmAmount: placedAmount(result, amount),
    });
    return true;
  }

  private async update(
    store: CrmStore,
    link: CrmLink,
    settings: CrmSettings,
    currency: string,
    deal: Deal,
    mark: CrmMark,
  ): Promise<boolean> {
    if (!differs(deal, mark, currency, link.kind)) {
      await store.marked(deal, mark, true);
      return true;
    }
    const later = async (code: string) => {
      console.warn(`[skills] сделка ${deal.id} в CRM не обновлена: ${code}`);
      const after = new Date(this.now() + RETRY_MS).toISOString();
      await store.marked(deal, { ...mark, after }, false);
      return false;
    };
    const state = await link.state(deal.crmRef!);
    if (!state.ok) return later(state.code);
    if (!state.value) {
      await store.marked(deal, { ...mark, gone: true }, true);
      return true;
    }
    const next = crmChange(deal, mark, state.value, settings, currency);
    const done = await link.change(deal.crmRef!, next.change);
    if (done.ok) {
      await store.marked(deal, next.mark, true);
      return true;
    }
    if (done.code !== 'rejected' && done.code !== 'forbidden') return later(done.code);
    // Повтор не поможет: ждём следующего изменения сделки.
    console.warn(`[skills] CRM не приняла изменение сделки ${deal.id}: ${done.code}`);
    await store.marked(deal, { ...mark, stage: deal.stage, amount: next.mark.amount }, true);
    return true;
  }
}

/** Отмены из журнала у этой строки нет: сделку ведёт воронка. */
const ownOutcome = ({ undo: _undo, ...outcome }: ActionOutcome): ActionOutcome => outcome;

/** Где сделка стоит на самом деле: прошлая попытка могла создать её на другом этапе. */
function placed(
  { details }: ActionOutcome,
  place: { pipelineId: number; stage: string },
): Pick<CrmMark, 'pipelineId' | 'crmStage'> {
  const pipeline = details?.pipelineId ?? details?.categoryId;
  const stage = details?.statusId ?? details?.stageId;
  return {
    pipelineId: typeof pipeline === 'number' ? pipeline : place.pipelineId,
    crmStage: stage === undefined ? place.stage : String(stage),
  };
}

/** amoCRM хранит сумму целым числом. */
const placedAmount = ({ details }: ActionOutcome, amount: number | null) =>
  typeof details?.amount === 'number' ? details.amount : (amount ?? 0);
