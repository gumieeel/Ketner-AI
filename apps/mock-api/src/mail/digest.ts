/**
 * Утренняя сводка по почте в боте Ketner (docs/PRODUCT_V2.md, 2.6, шаг 2b): сколько писем пришло за
 * сутки по категориям, кому нужен ответ, задачи со сроком сегодня, суммы счетов. Без модели — из
 * сохранённого разбора.
 *
 * - Сутки — от часа сводки вчера до часа сводки сегодня по поясу владельца; час — в карточке «Почта».
 * - Не ушла вовремя (сервер лежал) — уходит в ближайшие `SEND_WITHIN_HOURS`; позже — уже нет.
 * - Одна в день и при нескольких процессах: отметка `mail-digest:<userId>:<день>` ставится до
 *   отправки, не ушло — снимается. Новых писем нет — сообщения нет.
 * - Всё, что из письма (имя, суть, задачи, валюта), — в одну строку, укорочено и экранировано.
 */

import type { CounterStore } from '../billing/cost-counters.js';
import { escapeHtml } from '../builder/lead-notify.js';
import { fromWallTime, wallTime } from '../builder/worker/time.js';
import { clip } from './letter-text.js';
import type { MailDigestData, MailStore, Top } from './mail-store.js';
import type { MailCategory } from './triage.js';

/** Час сводки, если владелец его не менял. */
export const DIGEST_HOUR = 8;
/** Какие часы можно выбрать. */
export const DIGEST_HOURS = { min: 5, max: 12 } as const;
/** Пояс, пока браузер владельца его не сообщил. */
export const DIGEST_TIME_ZONE = 'Europe/Moscow';
export const SEND_WITHIN_HOURS = 4;
export const DIGEST_SWEEP_MS = 10 * 60_000;
/** Строк в каждом списке; остальные — «и ещё N». */
export const DIGEST_LINES = 5;

const HOUR = 60 * 60_000;

/** Порядок в сводке: сначала то, что важно для дела. */
const CATEGORIES: ReadonlyArray<[MailCategory | null, string]> = [
  ['lead', 'новые заявки'],
  ['customer', 'от клиентов'],
  ['invoice', 'счета'],
  ['supplier', 'от поставщиков'],
  ['personal', 'личные'],
  ['other', 'другие'],
  ['notification', 'уведомления'],
  ['newsletter', 'рассылки'],
  ['spam', 'спам'],
  [null, 'без разбора'],
];

export interface DigestPeriod {
  since: string;
  until: string;
  /** День сводки по поясу владельца, `2026-12-24`. */
  today: string;
}

/** Период сводки, если её пора отправлять; иначе `null`. */
export function digestPeriod(now: number, hour: number, timeZone: string): DigestPeriod | null {
  const { year, month, day } = wallTime(now, timeZone);
  const until = fromWallTime({ year, month, day, hour, minute: 0 }, timeZone);
  const before = new Date(Date.UTC(year, month - 1, day - 1));
  const since = fromWallTime(
    {
      year: before.getUTCFullYear(),
      month: before.getUTCMonth() + 1,
      day: before.getUTCDate(),
      hour,
      minute: 0,
    },
    timeZone,
  );
  if (until === null || since === null) return null;
  if (now < until || now >= until + SEND_WITHIN_HOURS * HOUR) return null;
  return {
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    today: new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10),
  };
}

/** Текст из письма: одна строка, не длиннее `max`, без разметки. */
const safe = (value: string, max: number) =>
  escapeHtml(clip(value.replace(/[\p{Cc}\s]+/gu, ' ').trim(), max));

const list = <T>(title: string, { total, items }: Top<T>, line: (item: T) => string): string[] =>
  total === 0
    ? []
    : [
        '',
        `<b>${title}: ${total}</b>`,
        ...items.map((item) => `• ${line(item)}`),
        ...(total > items.length ? [`и ещё ${total - items.length}`] : []),
      ];

/** Telegram HTML; писем за период нет — `null`. */
export function digestText(data: MailDigestData): string | null {
  const total = data.counts.reduce((sum, item) => sum + item.count, 0);
  if (total === 0) return null;
  const count = (category: MailCategory | null) =>
    data.counts.find((item) => item.category === category)?.count ?? 0;
  const parts = CATEGORIES.filter(([category]) => count(category) > 0).map(
    ([category, label]) => `${label} — ${count(category)}`,
  );
  return [
    `☀️ <b>Почта за сутки: новых писем — ${total}</b>`,
    parts.join(', '),
    ...list(
      'Нужен ваш ответ',
      data.toAnswer,
      (item) => `${safe(item.from, 60)}: ${safe(item.about ?? 'без темы', 200)}`,
    ),
    ...list(
      'Срок сегодня',
      data.tasks,
      (item) => `${safe(item.text, 200)} (${safe(item.from, 60)})`,
    ),
    ...list(
      'Суммы в счетах',
      data.invoices,
      (item) =>
        `${item.value.toLocaleString('ru-RU')} ${safe(item.currency ?? '', 10)}`.trim() +
        ` — ${safe(item.what || 'счёт', 120)} (${safe(item.from, 60)})`,
    ),
  ].join('\n');
}

export interface MailDigestDeps {
  store: () => Pick<MailStore, 'owners' | 'digest'> | null;
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  /** Почта открыта этому владельцу (mail/switch.ts). */
  allowed: (userId: string) => boolean;
  /** `null` — сводка выключена. */
  hourOf: (userId: string) => number | null;
  timeZoneOf: (userId: string) => string | null;
  telegram: {
    canNotify: (userId: string) => boolean;
    /** Бросает, если сообщение не ушло. */
    send: (userId: string, html: string) => Promise<void>;
  };
  now?: () => number;
}

/** Отправить сводки, которым пора. Возвращает число отправленных. */
export async function sendMailDigests(deps: MailDigestDeps): Promise<number> {
  const store = deps.store();
  const claims = deps.claims();
  if (!store || !claims) return 0;
  const now = deps.now?.() ?? Date.now();
  let sent = 0;
  for (const userId of await store.owners()) {
    const hour = deps.hourOf(userId);
    if (hour === null || !deps.allowed(userId) || !deps.telegram.canNotify(userId)) continue;
    const period = digestPeriod(now, hour, deps.timeZoneOf(userId) ?? DIGEST_TIME_ZONE);
    if (!period) continue;
    const key = `mail-digest:${userId}:${period.today}`;
    if (!(await claims.claim(key))) continue;
    try {
      const html = digestText(await store.digest(userId, period, DIGEST_LINES));
      if (!html) continue;
      await deps.telegram.send(userId, html);
      sent += 1;
    } catch (error) {
      // Не ушло — отметку снимаем: следующий обход попробует снова.
      await claims.release(key).catch(() => undefined);
      const name = error instanceof Error ? error.name : 'unknown';
      console.warn(`[mail] сводка для ${userId} не отправлена (${name})`);
    }
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;

/** Один обход на процесс. `ready` — отметки в Postgres: в памяти они не переживают перезапуск. */
export function startMailDigestSweep(
  deps: MailDigestDeps,
  ready: () => boolean,
  intervalMs = DIGEST_SWEEP_MS,
): void {
  if (timer) return;
  let running = false;
  timer = setInterval(() => {
    if (running || !ready()) return;
    running = true;
    void sendMailDigests(deps)
      .catch((error: unknown) => {
        const name = error instanceof Error ? error.name : 'unknown';
        console.error(`[mail] обход сводок упал: ${name}`);
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
}
