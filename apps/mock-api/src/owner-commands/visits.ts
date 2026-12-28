/**
 * Кто пришёл (docs/CORE_V3.md, 5.2): вечером бот Ketner показывает прошедшие записи и просит отметить,
 * кого не было. Без отметки человек в список «напиши всем, кто не пришёл» не попадает: о визите знает
 * только владелец.
 */

import type { CounterStore } from '../billing/cost-counters.js';
import { escapeHtml } from '../builder/lead-notify.js';
import { formatSlot } from '../builder/worker/slots.js';
import type { Booking, BookingStore, VisitOutcome } from '../builder/worker/store.js';
import { wallTime } from '../builder/worker/time.js';
import { clip } from '../mail/letter-text.js';
import type { CommandButton, CommandReply } from './run.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Спрашиваем с 20:00 по часам записи; до 23:00 — если сервер в это время перезапускался. */
const ASK_FROM_HOUR = 20;
const ASK_UNTIL_HOUR = 23;
const CHECK_EVERY = 10 * MINUTE;
/** Записей в одном сообщении; их больше — отметить в кабинете. */
const PER_MESSAGE = 30;
const PER_CHECK = 2_000;
/** Старое сообщение «остальные пришли» уже не нажимается. */
const BUTTON_DAYS = 14;

export interface VisitMarksDeps {
  enabledFor: (userId: string) => boolean;
  bookings: () => Pick<BookingStore, 'finishedVisits'> | null;
  /** Поставить или снять отметку; `null` — такой прошедшей записи нет. */
  mark: (userId: string, id: string, outcome: VisitOutcome | null) => Promise<Booking | null>;
  timeZoneOf: (userId: string, agentId: string) => Promise<string>;
  /** Кнопка «Спросить, как всё прошло» (skills/reviews.ts); `null` — умения закрыты. */
  askHow?: (userId: string) => CommandButton | null;
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  canNotify: (userId: string) => boolean;
  send: (userId: string, message: CommandReply) => Promise<void>;
  now?: () => number;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');
const oneLine = (value: string, max: number) => clip(value.replace(/\s+/g, ' ').trim(), max);

export class VisitMarks {
  private readonly now: () => number;
  private checkedAt = 0;
  private ticking = false;

  constructor(private readonly deps: VisitMarksDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Обход: спросить тех, у кого вечер. Сколько сообщений ушло. */
  async tick(): Promise<number> {
    const store = this.deps.bookings();
    const claims = this.deps.claims();
    const now = this.now();
    if (!store || !claims || this.ticking || now - this.checkedAt < CHECK_EVERY) return 0;
    this.ticking = true;
    this.checkedAt = now;
    let sent = 0;
    try {
      const byOwner = new Map<string, Booking[]>();
      for (const visit of await store.finishedVisits(now - DAY, now, PER_CHECK)) {
        byOwner.set(visit.userId, [...(byOwner.get(visit.userId) ?? []), visit]);
      }
      for (const [userId, visits] of byOwner) {
        if (!this.deps.enabledFor(userId) || !this.deps.canNotify(userId)) continue;
        try {
          if (await this.ask(claims, userId, visits, now)) sent += 1;
        } catch (error) {
          console.error(`[visits] владельца не спросили: ${errorName(error)}`);
        }
      }
    } finally {
      this.ticking = false;
    }
    return sent;
  }

  private async ask(
    claims: Pick<CounterStore, 'claim' | 'release'>,
    userId: string,
    visits: readonly Booking[],
    now: number,
  ): Promise<boolean> {
    const zone = await this.deps.timeZoneOf(userId, visits[0]!.solutionId);
    const { year, month, day, hour } = wallTime(now, zone);
    if (hour < ASK_FROM_HOUR || hour >= ASK_UNTIL_HOUR) return false;
    const key = `visits:${userId}:${year}-${month}-${day}`;
    if (!(await claims.claim(key))) return false;
    try {
      await this.deps.send(userId, question(visits, zone, now));
      return true;
    } catch (error) {
      await claims.release(key);
      throw error;
    }
  }

  /** `n` — не было, `c` — был, `a` — остальные из того сообщения пришли. */
  async button(userId: string, action: string, value: string): Promise<CommandReply | null> {
    if (action === 'a') return this.rest(userId, Number(value) * MINUTE);
    if (action !== 'n' && action !== 'c') return null;
    const missed = action === 'n';
    const visit = await this.deps.mark(userId, value, missed ? 'no_show' : 'came');
    if (!visit) return { html: 'Такой прошедшей записи уже нет.', buttons: [] };
    const zone = await this.deps.timeZoneOf(userId, visit.solutionId);
    return {
      html: `${missed ? 'Отмечено: визита не было' : '✅ Отмечено: визит был'}.\n${line(visit, zone)}`,
      buttons: [
        [
          missed
            ? { text: '↩️ Визит был', callback_data: `cm:c:${visit.id}` }
            : { text: '↩️ Визита не было', callback_data: `cm:n:${visit.id}` },
        ],
        ...(missed ? [] : this.askHow(userId)),
      ],
    };
  }

  private async rest(userId: string, until: number): Promise<CommandReply> {
    const store = this.deps.bookings();
    const now = this.now();
    if (!store || !(until <= now) || until < now - BUTTON_DAYS * DAY) {
      return { html: 'Кнопка устарела. Отметки — в разделе «Записи» агента.', buttons: [] };
    }
    let count = 0;
    for (const { id } of await store.finishedVisits(until - DAY, until, PER_MESSAGE, userId)) {
      if (await this.deps.mark(userId, id, 'came')) count += 1;
    }
    const html = count > 0 ? `✅ Отмечено визитов: ${count}.` : 'Все уже отмечены.';
    return { html, buttons: count > 0 ? this.askHow(userId) : [] };
  }

  private askHow(userId: string): CommandButton[][] {
    const button = this.deps.askHow?.(userId);
    return button ? [[button]] : [];
  }
}

const line = (visit: Booking, zone: string) =>
  escapeHtml(
    `${formatSlot(Date.parse(visit.startsAt), zone, 'ru')} — ${oneLine(visit.customerName, 40)}, ${oneLine(visit.serviceName, 60)}`,
  );

function question(visits: readonly Booking[], zone: string, now: number): CommandReply {
  const [first] = visits;
  if (visits.length === 1 && first) {
    const row: CommandButton[] = [
      { text: '✅ Визит был', callback_data: `cm:c:${first.id}` },
      { text: 'Не было', callback_data: `cm:n:${first.id}` },
    ];
    return { html: `<b>Клиент пришёл?</b>\n\n${line(first, zone)}`, buttons: [row] };
  }
  const shown = visits.slice(0, PER_MESSAGE);
  const more = visits.length - shown.length;
  const time = new Intl.DateTimeFormat('ru-RU', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
  });
  const buttons: CommandButton[][] = shown.map((visit) => [
    {
      text: `Не было: ${time.format(new Date(visit.startsAt))} ${oneLine(visit.customerName, 30)}`,
      callback_data: `cm:n:${visit.id}`,
    },
  ]);
  // Записей больше, чем видно: «остальные» отметило бы и тех, кого владелец не видел.
  if (more === 0) {
    const until = Math.floor(now / MINUTE);
    buttons.push([{ text: '✅ Остальные пришли', callback_data: `cm:a:${until}` }]);
  }
  return {
    html: [
      '<b>Кто не пришёл?</b>',
      shown.map((visit) => `• ${line(visit, zone)}`).join('\n'),
      ...(more > 0 ? [`И ещё ${more} — в разделе «Записи» агента.`] : []),
    ].join('\n\n'),
    buttons,
  };
}
