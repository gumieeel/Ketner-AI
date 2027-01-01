/**
 * Воронка ведёт себя сама (docs/SKILLS_V4.md, 2.1): раз в минуту раскладываем по сделкам то, что
 * случилось с прошлого обхода. Первый обход — последние 30 дней, по суткам, без модели. Отметка
 * «разложено до» — в базе, поэтому перезапуск и простой сервера событий не теряют.
 */

import type { DealStore, SalesAccount } from './deal-store.js';
import { formDeal } from './deal-events.js';
import { applyEvents, isClosed, type DealEvent } from './deals.js';
import type { CustomerStore } from './customer-store.js';
import type { SkillsPlan } from './plan.js';

const DAY_MS = 24 * 60 * 60_000;
export const BACKFILL_DAYS = 30;
/** Запись о событии могла появиться в базе чуть позже его времени: отрезки перекрываются. */
const OVERLAP_MS = 2 * 60_000;
const PURGE_EVERY_MS = DAY_MS;
/** Сколько аккаунтов за обход: остальные — через минуту, давно не обойдённые идут первыми. */
const ACCOUNTS_PER_TICK = 200;
export const SKILLS_SWEEP_MS = 60_000;

export interface DealSyncDeps {
  store: () => DealStore | null;
  enabledFor: (userId: string) => boolean;
  /** База клиентов: у новой сделки с контактом появляется карточка. */
  customers?: () => Pick<CustomerStore, 'collect' | 'purge'> | null;
  /** Пределы без тарифа (plan.ts); нет — без пределов. */
  plan?: Pick<SkillsPlan, 'dealRoom' | 'dealSkipped'>;
  now?: () => number;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export class DealSync {
  private readonly now: () => number;
  private busy = false;
  private purgedAt = 0;

  constructor(private readonly deps: DealSyncDeps) {
    this.now = deps.now ?? Date.now;
  }

  async sweep(): Promise<void> {
    const store = this.deps.store();
    if (!store || this.busy) return;
    this.busy = true;
    try {
      for (const account of await store.salesAccounts(ACCOUNTS_PER_TICK)) {
        if (!this.deps.enabledFor(account.userId)) continue;
        try {
          await this.account(store, account);
        } catch (error) {
          console.error(`[skills] сделки не разложены: ${errorName(error)}`);
        }
      }
      // Срок хранения действует и при выключенном умении.
      if (this.now() - this.purgedAt >= PURGE_EVERY_MS) {
        await store.purge();
        await this.deps.customers?.()?.purge();
        this.purgedAt = this.now();
      }
    } finally {
      this.busy = false;
    }
  }

  async account(store: DealStore, { userId, syncedUntil }: SalesAccount): Promise<void> {
    const end = this.now();
    const since = syncedUntil ? Date.parse(syncedUntil) - OVERLAP_MS : 0;
    let from = Math.max(since, end - BACKFILL_DAYS * DAY_MS);
    while (from < end) {
      const to = Math.min(from + DAY_MS, end);
      const [start, until] = [from, to].map((ms) => new Date(ms).toISOString()) as [string, string];
      const events = await store.events(userId, start, until);
      // Заявка с формы могла продолжиться в чате: сначала сделка по ней, потом разговор.
      const isForm = (event: DealEvent) => event.kind === 'form';
      await this.apply(store, userId, events.filter(isForm));
      await store.joinChats(userId, start, until);
      await this.apply(
        store,
        userId,
        events.filter((event) => !isForm(event)),
      );
      await store.synced(userId, until);
      from = to;
    }
    await store.closeSilent(userId);
    await this.deps.customers?.()?.collect(userId);
  }

  /** Заявка с формы, сразу при приёме: сценария у формы может не быть, и тогда её больше нигде нет. */
  async form(input: {
    userId: string;
    agentId: string;
    key: string;
    /** Ключ той же заявки в прошлом окне повторов (scenarios/form-intake.ts). */
    previous: string | null;
    event: Record<string, string>;
  }): Promise<void> {
    const store = this.deps.store();
    if (!store || !this.deps.enabledFor(input.userId)) return;
    try {
      if (!(await store.settings(input.userId)).enabled) return;
      const event = formDeal(
        input.agentId,
        input.key,
        new Date(this.now()).toISOString(),
        input.event,
      );
      if (input.previous) {
        const before = { ...event, sourceKey: input.previous };
        if ((await store.related(input.userId, [before])).length > 0) return;
      }
      await this.apply(store, input.userId, [event]);
    } catch (error) {
      console.error(`[skills] заявка с формы не стала сделкой: ${errorName(error)}`);
    }
  }

  private async apply(store: DealStore, userId: string, events: DealEvent[]): Promise<void> {
    if (events.length === 0) return;
    // Сделку тем временем мог поправить владелец: читаем заново и решаем ещё раз.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await store.related(userId, events);
      const { created, changed } = applyEvents(userId, existing, events);
      let stale = false;
      let room = created.length > 0 ? ((await this.deps.plan?.dealRoom(userId)) ?? Infinity) : 0;
      let skipped = false;
      for (const deal of created) {
        if (!isClosed(deal.stage)) {
          skipped ||= room <= 0;
          if (room <= 0) continue;
          room -= 1;
        }
        stale = !(await store.create(deal)) || stale;
      }
      if (skipped) await this.deps.plan!.dealSkipped(userId);
      for (const deal of changed) stale = !(await store.save(deal)) || stale;
      if (!stale) return;
    }
    throw new Error('сделки меняются быстрее, чем раскладываются');
  }
}

let timer: NodeJS.Timeout | null = null;

export function startSkillsSweep(
  sync: { sweep: () => Promise<unknown> },
  intervalMs = SKILLS_SWEEP_MS,
) {
  if (timer) return;
  timer = setInterval(() => {
    sync.sweep().catch((error: unknown) => {
      console.error(`[skills] обход упал: ${errorName(error)}`);
    });
  }, intervalMs);
  timer.unref();
}
