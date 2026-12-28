/**
 * Кто и когда читает разговоры для воронки (docs/SKILLS_V4.md, 2.1): разговор затих на 10 минут, и в
 * нём есть новое — `ketner-mini` читает его один раз (deal-reader.ts). Что код уже разложил сам
 * (deal-sync.ts), остаётся и без модели: сбой чтения этапов не теряет.
 */

import type { AIGateway } from '../ai/gateway.js';
import type { CounterStore } from '../billing/cost-counters.js';
import type { TaskCaller } from '../discovery/run-task.js';
import type { Language } from '../types.js';
import { sourceOf } from './deal-events.js';
import { applyReading, READ_TURNS, readDeal } from './deal-reader.js';
import type { DealStore, QuietChat } from './deal-store.js';
import { currencyIn } from './money.js';

const MINUTE = 60_000;
const QUIET_MS = 10 * MINUTE;
/** Старше не читаем: первые 30 дней раскладывает код, а после простоя сервера хватит суток. */
const WINDOW_MS = 24 * 60 * MINUTE;
export const READS_PER_DAY = 100;
const PER_ACCOUNT = 10;
const PER_SWEEP = 60;
/** «Здравствуйте» и «ок» без сделки модели не показываем. */
const MIN_CHARS = 15;

export interface DealReadingDeps {
  store: () => DealStore | null;
  claims: () => Pick<CounterStore, 'claim' | 'reserve'> | null;
  gateway: Pick<AIGateway, 'stream'>;
  callerOf: (userId: string) => TaskCaller | null;
  enabledFor: (userId: string) => boolean;
  /** Сколько ещё сделок можно открыть (plan.ts); нет — без предела. */
  dealRoom?: (userId: string) => Promise<number>;
  /** Чем занимается агент — словами владельца, и его язык; `null` — агента уже нет. */
  agentOf: (
    userId: string,
    agentId: string,
  ) => Promise<{ purpose: string; language: Language } | null>;
  timeZoneOf: (userId: string, agentId: string) => Promise<string>;
  now?: () => number;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

/** День по часам бизнеса, `2027-01-14`. */
export const dayIn = (at: number, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(at);

export class DealReading {
  private readonly now: () => number;
  private busy = false;

  constructor(private readonly deps: DealReadingDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Сколько разговоров прочитано. */
  async sweep(): Promise<number> {
    const [store, claims] = [this.deps.store(), this.deps.claims()];
    if (!store || !claims || this.busy) return 0;
    this.busy = true;
    let read = 0;
    try {
      const now = this.now();
      const [since, quiet] = [now - WINDOW_MS, now - QUIET_MS].map((ms) =>
        new Date(ms).toISOString(),
      ) as [string, string];
      for (const { userId } of await store.salesAccounts(PER_SWEEP)) {
        if (read >= PER_SWEEP) break;
        if (!this.deps.enabledFor(userId)) continue;
        // Место кончилось — модель за сделку, которую не завести, не платит.
        const full = ((await this.deps.dealRoom?.(userId)) ?? 1) <= 0;
        for (const chat of await store.quietChats(userId, since, quiet, PER_ACCOUNT)) {
          if (chat.dealId === null && (full || chat.said < MIN_CHARS)) continue;
          try {
            // Одно чтение на сообщение, на всех серверах и после перезапуска.
            if (!(await claims.claim(`deal-read:${chat.id}:${chat.lastAt}`))) continue;
            const day = `deal-reads:${userId}:${new Date(now).toISOString().slice(0, 10)}`;
            if (!(await claims.reserve([{ key: day, limitUsd: READS_PER_DAY }], 1))) break;
            read += 1;
            await this.read(store, userId, chat);
          } catch (error) {
            console.error(`[skills] разговор ${chat.id} не прочитан: ${errorName(error)}`);
          }
        }
      }
    } finally {
      this.busy = false;
    }
    return read;
  }

  private async read(store: DealStore, userId: string, chat: QuietChat): Promise<void> {
    const caller = this.deps.callerOf(userId);
    const agent = await this.deps.agentOf(userId, chat.agentId);
    if (!caller || !agent) return;
    const turns = await store.turns(userId, chat.id, READ_TURNS);
    if (turns.length === 0) return;
    const zone = await this.deps.timeZoneOf(userId, chat.agentId);
    const { reading, code } = await readDeal({
      gateway: this.deps.gateway,
      caller,
      taskId: `deal-${chat.id}`,
      language: agent.language,
      today: dayIn(this.now(), zone),
      purpose: agent.purpose,
      turns,
    });
    if (code) {
      console.warn(`[skills] разговор ${chat.id}: модель не ответила (${code})`);
      return;
    }
    if (!reading) return;
    const currency =
      currencyIn(turns.map(({ text }) => text).join('\n')) ??
      (await store.settings(userId)).currency;
    // Пока модель читала, сделку мог поправить владелец или обход: прочитанное — к свежей.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await store.ofChat(userId, chat.id, chat.askedAt);
      if (before === 'closed') return;
      const next = applyReading(before, reading, {
        userId,
        agentId: chat.agentId,
        conversationId: chat.id,
        source: sourceOf(chat.visitorId),
        currency,
        language: agent.language,
        at: chat.lastAt,
      });
      if (!(before ? await store.save(next) : await store.create(next))) continue;
      if (!before || before.stage !== next.stage) {
        await store.log(next, { from: before?.stage ?? null });
      }
      return;
    }
  }
}
