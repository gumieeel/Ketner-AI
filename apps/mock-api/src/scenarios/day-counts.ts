/** Числа «Итога дня» (docs/CORE_V3.md, раздел 2): считает код по базе, модель не участвует. */

import type { InboxView } from '../builder/inbox.js';
import type { BuilderStore } from '../builder/store.js';
import type { Solution } from '../builder/types.js';
import { readWorkerSettings } from '../builder/worker/settings.js';
import type { BookingStore } from '../builder/worker/store.js';
import type { DayCounts } from './schedule.js';
import type { ScenarioStore } from './store.js';

const ROWS = 1_000;

export interface DayCountsDeps {
  solutions: () => Pick<BuilderStore, 'listConversations' | 'listLeadsBetween'> | null;
  bookings: () => Pick<BookingStore, 'listForOwner'> | null;
  scenarios: () => Pick<ScenarioStore, 'formLeads' | 'journal'> | null;
  inbox: (userId: string) => Promise<Pick<InboxView, 'counts'> | null>;
}

/** Сколько ждёт решения владельца: «Входящие» и действия сценариев, по всему аккаунту. */
export async function waitingCount(
  deps: Pick<DayCountsDeps, 'inbox' | 'scenarios'>,
  userId: string,
): Promise<number> {
  const [inbox, actions] = await Promise.all([
    deps.inbox(userId),
    deps.scenarios()?.journal(userId, { limit: 100, waiting: true }) ?? [],
  ]);
  return Object.values(inbox?.counts ?? {}).reduce((sum, item) => sum + item, actions.length);
}

export const dayCounts =
  (deps: DayCountsDeps) =>
  async (userId: string, agentId: string, from: number, to: number): Promise<DayCounts> => {
    const [since, until] = [from, to].map((at) => new Date(at).toISOString()) as [string, string];
    const [conversations, chatLeads, formLeads, bookings, waiting] = await Promise.all([
      deps.solutions()?.listConversations(userId, agentId, ROWS) ?? [],
      deps.solutions()?.listLeadsBetween(agentId, since, until, ROWS) ?? [],
      deps.scenarios()?.formLeads(userId, since, until, agentId) ?? 0,
      deps.bookings()?.listForOwner(userId, agentId, from, ROWS) ?? [],
      waitingCount(deps, userId),
    ]);
    const inDay = (at: string) => Date.parse(at) >= from && Date.parse(at) < to;
    return {
      conversations: conversations.filter(({ updatedAt }) => inDay(updatedAt)).length,
      leads: chatLeads.length + formLeads,
      // Новые записи; перенос — та же запись, отменённая — уже не запись.
      bookings: bookings.filter(
        ({ createdAt, status, rescheduledFrom }) =>
          inDay(createdAt) &&
          rescheduledFrom === null &&
          (status === 'confirmed' || status === 'awaiting_owner'),
      ).length,
      waiting,
    };
  };

export const DEFAULT_TIME_ZONE = 'Europe/Moscow';

/** Пояс, в котором агент записывает клиентов. */
export const bookingTimeZone = (agent: Pick<Solution, 'bot'> | null | undefined): string =>
  readWorkerSettings(agent?.bot?.worker)?.timeZone ?? DEFAULT_TIME_ZONE;

/** Часы владельца: выбранный им пояс, иначе пояс записи агента, иначе московский. */
export const ownerTimeZone = async (
  deps: {
    timeZoneOf: (userId: string) => string | null;
    solutions: () => Pick<BuilderStore, 'getSolution'> | null;
  },
  userId: string,
  agentId: string,
): Promise<string> => {
  const chosen = deps.timeZoneOf(userId);
  if (chosen) return chosen;
  return bookingTimeZone(await deps.solutions()?.getSolution(userId, agentId));
};
