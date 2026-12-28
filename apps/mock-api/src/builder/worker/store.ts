/**
 * Записи клиентов агента-работника — таблица `agent_bookings` (миграция 0022,
 * docs/AGENT_WORKER_V1.md, разделы 5.2, 6, 10). Запись в Ketner — источник правды; событие в Google
 * Календаре — её копия (builder/worker/sync.ts).
 *
 * Запись, перенос и удаление идут в транзакции под `pg_advisory_xact_lock(hashtext(solution_id))`:
 * проверка пересечения, лимит на клиента, дневной предел автозаписей и вставка — под одной
 * блокировкой, поэтому два клиента не займут одно время и при двух процессах.
 *
 * Имя и контакт клиента есть только в строке записи: ни в ошибки, ни в логи они не попадают.
 */

import { forgetEvents } from '../../scenarios/erasure.js';
import { randomBytes } from 'node:crypto';
import type { SqlRunner } from '../../code/postgres-driver.js';
import type { SqlTransaction } from '../../google/delivery-journal.js';
import {
  reminderPlan,
  type ReminderPlan,
  type ReminderRule,
  type ReminderStatus,
} from './reminders.js';
import type { Busy } from './slots.js';

export const BOOKING_ID = /^bk[0-9a-v]{24}$/;
const BASE32HEX = '0123456789abcdefghijklmnopqrstuv';

/** `bk` + 24 символа base32hex: Google принимает такой id события (`[a-v0-9]`). */
export function newBookingId(): string {
  const bytes = randomBytes(15);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return `bk${out}`;
}

/** `telegram_business` — личный Telegram владельца (docs/PRODUCT_V2.md, 1.5; CHECK — миграция 0026). */
export type BookingChannel = 'web' | 'telegram' | 'whatsapp' | 'telegram_business';
/** Что ждёт решения владельца (6.1, 6.2). */
export type PendingChange = 'create' | 'reschedule' | 'cancel';
export type BookingStatus =
  'awaiting_owner' | 'confirmed' | 'declined' | 'expired' | 'cancelled' | 'rescheduled';

export type VisitOutcome = 'came' | 'no_show';

export interface Booking {
  id: string;
  userId: string;
  solutionId: string;
  conversationId: string | null;
  channel: BookingChannel;
  serviceKey: string;
  serviceName: string;
  startsAt: string;
  endsAt: string;
  customerName: string;
  customerContact: string | null;
  status: BookingStatus;
  confirmedBy: 'auto' | 'owner' | null;
  rescheduledFrom: string | null;
  pendingChange: PendingChange | null;
  decisionUntil: string | null;
  calendarSynced: boolean;
  reminderStatus: ReminderStatus;
  remindAt: string | null;
  /** Отметка владельца, чем кончился визит; `null` — не отмечен. */
  visitOutcome: VisitOutcome | null;
  /**
   * Запись сделана в системе бизнеса (`booking_external`, 0032), а не в календаре Ketner. Заполняют
   * `get`, `listForOwner`, `activeForVisitor`, `decide`, `expireDue` и всё в visit-store.ts; в остальных ответах поля нет.
   */
  external?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Записей агента за период (`BookingStore.bookingCountsBetween`). */
export interface BookingCount {
  ownerId: string;
  solutionId: string;
  count: number;
}

/**
 * Строка для обхода копий в Google. `movedTo` — у перенесённой (`rescheduled`) записи: её новая
 * строка и кто подтвердил перенос. Решение владельца хранится в самой новой строке
 * (`confirmed_by = 'owner'`), поэтому обход знает, чьим решением отменяется прежнее событие.
 */
export interface UnsyncedBooking extends Booking {
  movedTo: { id: string; confirmedBy: 'auto' | 'owner' } | null;
}

export interface NewBooking {
  userId: string;
  solutionId: string;
  conversationId: string;
  /** Кто клиент: id посетителя разговора (`v_…`, `tg:<chat>`, `wa:<номер>`), 5.3. */
  visitorId: string;
  channel: BookingChannel;
  serviceKey: string;
  serviceName: string;
  startsAt: number;
  endsAt: number;
  customerName: string;
  customerContact: string | null;
}

export interface BookingRules {
  /** Перерыв после записи, минуты. */
  bufferMinutes: number;
  /** Будущих записей у одного клиента — не больше. */
  perCustomerActive: number;
  /** Автоматически подтверждённых записей за день — не больше (5.2, пункт 5). */
  autoPerDay: number;
  /** Начало сегодняшних суток бизнеса (по его часовому поясу). */
  dayStart: number;
  now: number;
  /**
   * Когда запись ждёт владельца (6.1): `always` — настройка «подтверждать каждую запись», иначе —
   * только сверх дневного предела. `until` — срок решения; `null` — ждать некогда (до срока меньше
   * 15 минут): тогда отказ (`daily_cap` или `decision_too_late`), и запись делает человек.
   */
  owner: { always: boolean; until: number | null };
  /** Напоминания решения (раздел 8): срок считается, когда запись подтверждена. Нет — без напоминания. */
  reminders?: ReminderRule | null;
}

export type CreateRefusal = 'slot_taken' | 'customer_limit' | 'daily_cap' | 'decision_too_late';
/** `pending` — по записи уже ждёт решение владельца (перенос или отмена). */
export type ChangeRefusal = 'slot_taken' | 'not_changeable' | 'pending';

/** Итог ожидающего изменения: решение владельца или истёкший срок. */
export interface Decided {
  change: PendingChange;
  outcome: 'confirmed' | 'declined' | 'expired';
  /** Строка, по которой решали (после решения). */
  booking: Booking;
  /** Перенос: прежняя запись после решения (`rescheduled` или без изменений). */
  previous: Booking | null;
  /** Подтверждённый перенос не применён: прежней записи уже нет или она отменена. */
  previousGone?: boolean;
}

export type DecideResult =
  | { ok: true; decided: Decided }
  /** not_found — нет такой записи у владельца; not_pending — решать уже нечего (решено раньше). */
  | { ok: false; code: 'not_found' | 'not_pending'; booking?: Booking };

export type DeleteResult =
  | { ok: true }
  | {
      ok: false;
      /**
       * not_found — нет такой записи; decide_first — по записи (или её переносу) ждёт решение
       * владельца: удаление оставило бы клиента без ответа; cancel_first — будущая подтверждённая
       * (сначала отменить, иначе в Google останется событие без записи); calendar_pending — отмена
       * ещё не дошла до Google; conflict — база отказала (запись изменилась в ту же секунду).
       */
      code: 'not_found' | 'decide_first' | 'cancel_first' | 'calendar_pending' | 'conflict';
    };

export interface BookingStore {
  create(
    input: NewBooking,
    rules: BookingRules,
  ): Promise<{ ok: true; booking: Booking; capped: boolean } | { ok: false; code: CreateRefusal }>;
  get(solutionId: string, id: string): Promise<Booking | null>;
  /** Занятое записями время в [from, to) — без имён, только интервалы с перерывом после записи. */
  busyBetween(
    solutionId: string,
    from: number,
    to: number,
    bufferMinutes: number,
    now: number,
  ): Promise<Busy[]>;
  /** Будущие записи клиента (по всем его разговорам у этого агента), 5.3. */
  activeForVisitor(solutionId: string, visitorId: string, now: number): Promise<Booking[]>;
  /** Перенос: новая подтверждённая строка, у прежней — `rescheduled` (6.2 — без подтверждения). */
  reschedule(
    old: Booking,
    startsAt: number,
    endsAt: number,
    rules: Pick<BookingRules, 'bufferMinutes' | 'now' | 'reminders'>,
  ): Promise<{ ok: true; booking: Booking } | { ok: false; code: ChangeRefusal }>;
  /**
   * Перенос ждёт владельца (6.2): новая строка `awaiting_owner`, `pending_change = 'reschedule'`;
   * прежняя остаётся `confirmed`, её время тоже занято до решения.
   */
  requestReschedule(
    old: Booking,
    startsAt: number,
    endsAt: number,
    rules: Pick<BookingRules, 'bufferMinutes' | 'now'>,
    until: number,
  ): Promise<{ ok: true; booking: Booking } | { ok: false; code: ChangeRefusal }>;
  /** Отмена ждёт владельца (6.2): у записи `pending_change = 'cancel'`, статус `confirmed`. */
  requestCancel(
    booking: Booking,
    until: number,
  ): Promise<{ ok: true; booking: Booking } | { ok: false; code: 'not_changeable' | 'pending' }>;
  /**
   * Отмена подтверждённой записи без ожидающей отмены. Ожидающий перенос этой записи отклоняется в
   * той же транзакции: иначе его подтверждение «перенесло» бы отменённую запись.
   */
  cancel(booking: Booking): Promise<Booking | null>;
  /**
   * Решение владельца по ожидающему изменению. Срок уже истёк — изменение закрывается как
   * `expired` (то же, что сделал бы обход). `solutionId` — null: из Telegram, где известен только
   * владелец. `reminders` — настройка напоминаний решения: подтверждённой записи ставится срок.
   */
  decide(
    userId: string,
    solutionId: string | null,
    id: string,
    approve: boolean,
    now: number,
    reminders?: (solutionId: string) => Promise<ReminderRule | null>,
  ): Promise<DecideResult>;
  /** Обход: закрыть изменения с истёкшим сроком решения. Каждое закрывает ровно один процесс. */
  expireDue(now: number, limit: number): Promise<Decided[]>;
  /** Записи агента для владельца: сначала будущие (ближайшие первыми), затем прошедшие. */
  listForOwner(userId: string, solutionId: string, now: number, limit: number): Promise<Booking[]>;
  deleteByOwner(userId: string, solutionId: string, id: string, now: number): Promise<DeleteResult>;
  /**
   * Отметка о визите; `null` вместо отметки её снимает. Только у подтверждённой записи, которая уже
   * началась; иначе — `null`. `solutionId` — null: из Telegram, где известен только владелец.
   */
  markVisit(
    userId: string,
    solutionId: string | null,
    id: string,
    outcome: VisitOutcome | null,
    now: number,
  ): Promise<Booking | null>;
  /** Отмеченные «был» или «не был» с началом в [from, to), новые первыми. */
  markedVisits(
    userId: string,
    outcome: VisitOutcome,
    from: number,
    to: number,
    limit: number,
  ): Promise<Booking[]>;
  /** Визиты без отметки, которые закончились в (from, to]; без `userId` — всех владельцев. */
  finishedVisits(from: number, to: number, limit: number, userId?: string): Promise<Booking[]>;
  /** Событие Google совпадает со строкой, если её статус всё ещё `status`. */
  markSynced(id: string, status: BookingStatus): Promise<boolean>;
  /**
   * Строки, чьё событие в Google ещё не совпадает с записью и для которых нужное действие ещё не
   * начато (начатое продолжает обход журнала; окончательный сбой ждёт владельца).
   */
  unsynced(limit: number): Promise<UnsyncedBooking[]>;
  /** Срок хранения (180 дней после визита, раздел 10): удаляет старые строки пачкой. */
  purgeOlderThan(cutoff: number, limit: number): Promise<number>;
  /**
   * Сколько записей агент сделал за `[from, to)` по каждому решению — отчёт о пользе в
   * еженедельной сводке (builder/weekly-leads.ts). Считается запись, созданная за период и
   * подтверждённая (сама или владельцем), без переносов: перенос — та же запись. Решения без
   * записей не попадают.
   */
  bookingCountsBetween(from: string, to: string): Promise<BookingCount[]>;
  /**
   * Напоминания, срок которых наступил (раздел 8). Пока по записи ждёт решение (отмена или перенос),
   * напоминание ждёт: после решения оно либо снято, либо уходит.
   */
  dueReminders(now: number, limit: number): Promise<Booking[]>;
  /** Итог напоминания: только из `scheduled` (второй процесс строку уже не изменит). */
  settleReminder(id: string, status: ReminderStatus): Promise<boolean>;
  /**
   * Владелец сменил час или пояс напоминаний либо включил их снова: срок запланированных напоминаний
   * агента пересчитывается по новому правилу (прошёл — `skipped_late`). Меняются только строки, всё
   * ещё `scheduled`; отправленное и начатое (журнал) не трогается. Возвращает число строк.
   */
  rescheduleReminders(solutionId: string, rule: ReminderRule, now: number): Promise<number>;
}

/** Поля напоминания строки по плану. */
function reminderFields(plan: ReminderPlan | null): Pick<Booking, 'reminderStatus' | 'remindAt'> {
  if (plan?.status === 'scheduled')
    return { reminderStatus: 'scheduled', remindAt: new Date(plan.at).toISOString() };
  return { reminderStatus: plan?.status ?? 'none', remindAt: null };
}

/** То же для SQL: `reminder_status`, `remind_at`. */
export function reminderParams(plan: ReminderPlan | null): [ReminderStatus, string | null] {
  const fields = reminderFields(plan);
  return [fields.reminderStatus, fields.remindAt];
}

/** Занятое время для сетки: подтверждённые и ждущие владельца, пока не истёк срок решения. */
export function isBusy(booking: Booking, now: number): boolean {
  if (booking.status === 'confirmed') return true;
  return (
    booking.status === 'awaiting_owner' &&
    booking.decisionUntil !== null &&
    Date.parse(booking.decisionUntil) > now
  );
}

const MINUTE = 60_000;

// ─── Память (тесты, локальный запуск без базы) ────────────────────────────────────────────────

export class MemoryBookingStore implements BookingStore {
  readonly rows = new Map<string, Booking>();
  /** Посетитель разговора — в базе через bot_conversations, здесь — рядом со строкой. */
  private readonly visitors = new Map<string, string>();
  private lock: Promise<void> = Promise.resolve();

  constructor(
    private readonly clock: () => number = Date.now,
    /** Состояние действия в журнале (в базе — строка `executions`); нет — null. */
    private readonly syncState: (bookingId: string, op: 'create' | 'cancel') => SyncState = () =>
      null,
  ) {}

  private async locked<T>(run: () => T | Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise((resolve) => (release = resolve));
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  }

  private overlaps(
    solutionId: string,
    start: number,
    end: number,
    buffer: number,
    now: number,
    except?: string,
  ) {
    return [...this.rows.values()].some(
      (row) =>
        row.solutionId === solutionId &&
        row.id !== except &&
        isBusy(row, now) &&
        Date.parse(row.startsAt) < end + buffer * MINUTE &&
        Date.parse(row.endsAt) + buffer * MINUTE > start,
    );
  }

  async create(input: NewBooking, rules: BookingRules) {
    return this.locked(() => {
      if (
        this.overlaps(
          input.solutionId,
          input.startsAt,
          input.endsAt,
          rules.bufferMinutes,
          rules.now,
        )
      ) {
        return { ok: false as const, code: 'slot_taken' as const };
      }
      const active = [...this.rows.values()].filter(
        (row) =>
          row.solutionId === input.solutionId &&
          row.conversationId !== null &&
          this.visitors.get(row.id) === input.visitorId &&
          isBusy(row, rules.now) &&
          Date.parse(row.endsAt) > rules.now,
      ).length;
      if (active >= rules.perCustomerActive)
        return { ok: false as const, code: 'customer_limit' as const };
      const autoToday = [...this.rows.values()].filter(
        (row) =>
          row.solutionId === input.solutionId &&
          row.confirmedBy === 'auto' &&
          row.rescheduledFrom === null &&
          Date.parse(row.createdAt) >= rules.dayStart,
      ).length;
      const capped = !rules.owner.always && autoToday >= rules.autoPerDay;
      const owner = rules.owner.always || capped;
      if (owner && rules.owner.until === null) {
        return {
          ok: false as const,
          code: capped ? ('daily_cap' as const) : ('decision_too_late' as const),
        };
      }
      const at = new Date(this.clock()).toISOString();
      const booking: Booking = {
        id: newBookingId(),
        userId: input.userId,
        solutionId: input.solutionId,
        conversationId: input.conversationId,
        channel: input.channel,
        serviceKey: input.serviceKey,
        serviceName: input.serviceName,
        startsAt: new Date(input.startsAt).toISOString(),
        endsAt: new Date(input.endsAt).toISOString(),
        customerName: input.customerName,
        customerContact: input.customerContact,
        status: owner ? 'awaiting_owner' : 'confirmed',
        confirmedBy: owner ? null : 'auto',
        rescheduledFrom: null,
        pendingChange: owner ? 'create' : null,
        decisionUntil: owner ? new Date(rules.owner.until!).toISOString() : null,
        calendarSynced: false,
        ...reminderFields(
          owner ? null : reminderPlan(input.startsAt, rules.reminders ?? null, rules.now),
        ),
        visitOutcome: null,
        createdAt: at,
        updatedAt: at,
      };
      if (input.channel === 'web' && !booking.customerContact) {
        // Как ограничение agent_bookings_web_contact в базе.
        throw new Error('agent_bookings_web_contact');
      }
      this.rows.set(booking.id, booking);
      this.visitors.set(booking.id, input.visitorId);
      return { ok: true as const, booking: { ...booking }, capped };
    });
  }

  async get(solutionId: string, id: string) {
    const row = this.rows.get(id);
    return row && row.solutionId === solutionId ? { ...row } : null;
  }

  async busyBetween(
    solutionId: string,
    from: number,
    to: number,
    bufferMinutes: number,
    now: number,
  ) {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.solutionId === solutionId &&
          isBusy(row, now) &&
          Date.parse(row.startsAt) < to &&
          Date.parse(row.endsAt) + bufferMinutes * MINUTE > from,
      )
      .map((row) => ({
        start: Date.parse(row.startsAt),
        end: Date.parse(row.endsAt) + bufferMinutes * MINUTE,
      }));
  }

  async activeForVisitor(solutionId: string, visitorId: string, now: number) {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.solutionId === solutionId &&
          row.conversationId !== null &&
          this.visitors.get(row.id) === visitorId &&
          isBusy(row, now) &&
          Date.parse(row.endsAt) > now,
      )
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))
      .map((row) => ({ ...row }));
  }

  /** Ожидающий перенос этой записи (новая строка `pending_change = 'reschedule'`). */
  private pendingChild(id: string): Booking | undefined {
    return [...this.rows.values()].find(
      (row) => row.rescheduledFrom === id && row.pendingChange === 'reschedule',
    );
  }

  /** Подтверждённая запись без ожидающих изменений — или почему её нельзя менять. */
  private changeable(id: string): Booking | 'not_changeable' | 'pending' {
    const current = this.rows.get(id);
    if (!current || current.status !== 'confirmed') return 'not_changeable';
    if (current.pendingChange !== null || this.pendingChild(id)) return 'pending';
    return current;
  }

  private moved(
    current: Booking,
    startsAt: number,
    endsAt: number,
    pending: number | null,
    plan: ReminderPlan | null = null,
  ) {
    const at = new Date(this.clock()).toISOString();
    const booking: Booking = {
      ...current,
      id: newBookingId(),
      startsAt: new Date(startsAt).toISOString(),
      endsAt: new Date(endsAt).toISOString(),
      status: pending === null ? 'confirmed' : 'awaiting_owner',
      confirmedBy: pending === null ? 'auto' : null,
      rescheduledFrom: current.id,
      pendingChange: pending === null ? null : 'reschedule',
      decisionUntil: pending === null ? null : new Date(pending).toISOString(),
      calendarSynced: false,
      ...reminderFields(pending === null ? plan : null),
      createdAt: at,
      updatedAt: at,
    };
    this.rows.set(booking.id, booking);
    this.visitors.set(booking.id, this.visitors.get(current.id) ?? '');
    return booking;
  }

  async reschedule(
    old: Booking,
    startsAt: number,
    endsAt: number,
    rules: Pick<BookingRules, 'bufferMinutes' | 'now' | 'reminders'>,
  ) {
    return this.locked(() => {
      const current = this.changeable(old.id);
      if (typeof current === 'string') return { ok: false as const, code: current };
      if (this.overlaps(old.solutionId, startsAt, endsAt, rules.bufferMinutes, rules.now, old.id)) {
        return { ok: false as const, code: 'slot_taken' as const };
      }
      const booking = this.moved(
        current,
        startsAt,
        endsAt,
        null,
        reminderPlan(startsAt, rules.reminders ?? null, rules.now),
      );
      this.rows.set(current.id, {
        ...current,
        status: 'rescheduled',
        calendarSynced: false,
        reminderStatus: 'none',
        remindAt: null,
        updatedAt: booking.createdAt,
      });
      return { ok: true as const, booking: { ...booking } };
    });
  }

  async requestReschedule(
    old: Booking,
    startsAt: number,
    endsAt: number,
    rules: Pick<BookingRules, 'bufferMinutes' | 'now'>,
    until: number,
  ) {
    return this.locked(() => {
      const current = this.changeable(old.id);
      if (typeof current === 'string') return { ok: false as const, code: current };
      if (this.overlaps(old.solutionId, startsAt, endsAt, rules.bufferMinutes, rules.now, old.id)) {
        return { ok: false as const, code: 'slot_taken' as const };
      }
      return { ok: true as const, booking: { ...this.moved(current, startsAt, endsAt, until) } };
    });
  }

  async requestCancel(booking: Booking, until: number) {
    return this.locked(() => {
      const current = this.changeable(booking.id);
      if (typeof current === 'string') return { ok: false as const, code: current };
      const next: Booking = {
        ...current,
        pendingChange: 'cancel',
        decisionUntil: new Date(until).toISOString(),
        updatedAt: new Date(this.clock()).toISOString(),
      };
      this.rows.set(current.id, next);
      return { ok: true as const, booking: { ...next } };
    });
  }

  async cancel(booking: Booking) {
    return this.locked(() => {
      const current = this.rows.get(booking.id);
      if (!current || current.status !== 'confirmed' || current.pendingChange !== null) return null;
      const at = new Date(this.clock()).toISOString();
      const child = this.pendingChild(current.id);
      if (child) this.rows.set(child.id, { ...closedRow(child, 'declined'), updatedAt: at });
      const next: Booking = {
        ...current,
        status: 'cancelled',
        calendarSynced: false,
        reminderStatus: 'none',
        remindAt: null,
        updatedAt: at,
      };
      this.rows.set(current.id, next);
      return { ...next };
    });
  }

  /** Закрыть ожидающее изменение строки (под блокировкой). */
  private close(
    row: Booking,
    outcome: Decided['outcome'],
    plan: ReminderPlan | null = null,
  ): Decided {
    const change = row.pendingChange!;
    const at = new Date(this.clock()).toISOString();
    const previousRow =
      change === 'reschedule' && row.rescheduledFrom ? this.rows.get(row.rescheduledFrom) : null;
    if (outcome === 'confirmed' && change === 'reschedule' && previousRow?.status !== 'confirmed') {
      // Прежней записи уже нет или она отменена: перенос не применяется.
      const declined = { ...closedRow(row, 'declined'), updatedAt: at };
      this.rows.set(row.id, declined);
      return {
        change,
        outcome: 'declined',
        booking: { ...declined },
        previous: previousRow ? { ...previousRow } : null,
        previousGone: true,
      };
    }
    const next = { ...closedRow(row, outcome, plan), updatedAt: at };
    this.rows.set(row.id, next);
    let previous: Booking | null = previousRow ? { ...previousRow } : null;
    if (outcome === 'confirmed' && change === 'reschedule' && previousRow) {
      previous = {
        ...previousRow,
        status: 'rescheduled',
        calendarSynced: false,
        reminderStatus: 'none',
        remindAt: null,
        updatedAt: at,
      };
      this.rows.set(previousRow.id, previous);
    }
    return { change, outcome, booking: { ...next }, previous: previous ? { ...previous } : null };
  }

  async decide(
    userId: string,
    solutionId: string | null,
    id: string,
    approve: boolean,
    now: number,
    reminders?: (solutionId: string) => Promise<ReminderRule | null>,
  ): Promise<DecideResult> {
    const found = this.rows.get(id);
    const rule = found && reminders ? await reminders(found.solutionId) : null;
    return this.locked(() => {
      const row = this.rows.get(id);
      if (!row || row.userId !== userId || (solutionId !== null && row.solutionId !== solutionId))
        return { ok: false, code: 'not_found' };
      if (row.pendingChange === null || row.decisionUntil === null)
        return { ok: false, code: 'not_pending', booking: { ...row } };
      if (Date.parse(row.decisionUntil) <= now)
        return { ok: true, decided: this.close(row, 'expired') };
      const plan = reminderPlan(Date.parse(row.startsAt), rule, now);
      return { ok: true, decided: this.close(row, approve ? 'confirmed' : 'declined', plan) };
    });
  }

  async expireDue(now: number, limit: number) {
    return this.locked(() =>
      [...this.rows.values()]
        .filter(
          (row) =>
            row.pendingChange !== null &&
            row.decisionUntil !== null &&
            Date.parse(row.decisionUntil) <= now,
        )
        .sort((a, b) => Date.parse(a.decisionUntil!) - Date.parse(b.decisionUntil!))
        .slice(0, limit)
        .map((row) => this.close(row, 'expired')),
    );
  }

  async listForOwner(userId: string, solutionId: string, now: number, limit: number) {
    const rows = [...this.rows.values()].filter(
      (row) => row.userId === userId && row.solutionId === solutionId,
    );
    const future = rows
      .filter((row) => Date.parse(row.endsAt) > now)
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    const past = rows
      .filter((row) => Date.parse(row.endsAt) <= now)
      .sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt));
    return [...future, ...past].slice(0, limit).map((row) => ({ ...row }));
  }

  async markVisit(
    userId: string,
    solutionId: string | null,
    id: string,
    outcome: VisitOutcome | null,
    now: number,
  ) {
    return this.locked(() => {
      const row = this.rows.get(id);
      const mine = row?.userId === userId && (solutionId === null || row.solutionId === solutionId);
      if (!row || !mine || row.status !== 'confirmed' || Date.parse(row.startsAt) > now)
        return null;
      const next = {
        ...row,
        visitOutcome: outcome,
        updatedAt: new Date(this.clock()).toISOString(),
      };
      this.rows.set(id, next);
      return { ...next };
    });
  }

  async markedVisits(
    userId: string,
    outcome: VisitOutcome,
    from: number,
    to: number,
    limit: number,
  ) {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.userId === userId &&
          row.status === 'confirmed' &&
          row.visitOutcome === outcome &&
          Date.parse(row.startsAt) >= from &&
          Date.parse(row.startsAt) < to,
      )
      .sort((a, b) => b.startsAt.localeCompare(a.startsAt) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async finishedVisits(from: number, to: number, limit: number, userId?: string) {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.status === 'confirmed' &&
          row.visitOutcome === null &&
          (userId === undefined || row.userId === userId) &&
          Date.parse(row.endsAt) > from &&
          Date.parse(row.endsAt) <= to,
      )
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async deleteByOwner(
    userId: string,
    solutionId: string,
    id: string,
    now: number,
  ): Promise<DeleteResult> {
    return this.locked(() => {
      const row = this.rows.get(id);
      if (!row || row.userId !== userId || row.solutionId !== solutionId)
        return { ok: false, code: 'not_found' };
      const refusal = deleteRefusal(
        row,
        now,
        cancelInFlight(this.syncState(id, 'create'), this.syncState(id, 'cancel')),
        this.pendingChild(id) !== undefined,
      );
      if (refusal) return { ok: false, code: refusal };
      for (const other of this.rows.values()) {
        if (other.rescheduledFrom === id)
          this.rows.set(other.id, { ...other, rescheduledFrom: null });
      }
      this.rows.delete(id);
      this.visitors.delete(id);
      return { ok: true };
    });
  }

  async markSynced(id: string, status: BookingStatus) {
    const row = this.rows.get(id);
    if (!row || row.status !== status) return false;
    this.rows.set(id, { ...row, calendarSynced: true });
    return true;
  }

  async unsynced(limit: number) {
    return [...this.rows.values()]
      .filter(
        (row) =>
          !row.calendarSynced &&
          SYNCED_STATUSES.includes(row.status) &&
          this.syncState(row.id, row.status === 'confirmed' ? 'create' : 'cancel') === null,
      )
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
      .slice(0, limit)
      .map((row) => {
        const next =
          row.status === 'rescheduled'
            ? [...this.rows.values()].find(
                (other) => other.rescheduledFrom === row.id && other.confirmedBy !== null,
              )
            : undefined;
        return {
          ...row,
          movedTo: next?.confirmedBy ? { id: next.id, confirmedBy: next.confirmedBy } : null,
        };
      });
  }

  async dueReminders(now: number, limit: number) {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.reminderStatus === 'scheduled' &&
          Date.parse(row.remindAt ?? '') <= now &&
          row.pendingChange === null &&
          !this.pendingChild(row.id),
      )
      .sort((a, b) => Date.parse(a.remindAt!) - Date.parse(b.remindAt!))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async rescheduleReminders(solutionId: string, rule: ReminderRule, now: number) {
    let changed = 0;
    for (const row of this.rows.values()) {
      if (row.solutionId !== solutionId || row.reminderStatus !== 'scheduled') continue;
      this.rows.set(row.id, {
        ...row,
        ...reminderFields(reminderPlan(Date.parse(row.startsAt), rule, now)),
        updatedAt: new Date(this.clock()).toISOString(),
      });
      changed += 1;
    }
    return changed;
  }

  async settleReminder(id: string, status: ReminderStatus) {
    const row = this.rows.get(id);
    if (!row || row.reminderStatus !== 'scheduled') return false;
    this.rows.set(id, {
      ...row,
      reminderStatus: status,
      remindAt: null,
      updatedAt: new Date(this.clock()).toISOString(),
    });
    return true;
  }

  async bookingCountsBetween(from: string, to: string) {
    const counts = new Map<string, BookingCount>();
    for (const row of this.rows.values()) {
      if (row.createdAt < from || row.createdAt >= to) continue;
      if (row.confirmedBy === null || row.rescheduledFrom !== null) continue;
      const current = counts.get(row.solutionId) ?? {
        ownerId: row.userId,
        solutionId: row.solutionId,
        count: 0,
      };
      counts.set(row.solutionId, { ...current, count: current.count + 1 });
    }
    return [...counts.values()];
  }

  async purgeOlderThan(cutoff: number, limit: number) {
    let removed = 0;
    for (const row of [...this.rows.values()]) {
      if (removed >= limit) break;
      if (Date.parse(row.endsAt) >= cutoff) continue;
      const pending = [...this.rows.values()].some(
        (other) => other.rescheduledFrom === row.id && other.pendingChange === 'reschedule',
      );
      if (pending) continue;
      for (const other of this.rows.values()) {
        if (other.rescheduledFrom === row.id)
          this.rows.set(other.id, { ...other, rescheduledFrom: null });
      }
      this.rows.delete(row.id);
      removed += 1;
    }
    return removed;
  }

  /** Тесты: разговор удалён владельцем (в базе — ON DELETE SET NULL). */
  forgetConversation(conversationId: string): void {
    for (const row of this.rows.values()) {
      if (row.conversationId === conversationId)
        this.rows.set(row.id, { ...row, conversationId: null });
    }
  }
}

/**
 * Строка после решения по её ожидающему изменению (6.1, 6.2). Создание и перенос: `confirmed`
 * (владелец), `declined` или `expired` — время освобождается. Отмена: подтверждена — `cancelled`,
 * иначе запись остаётся `confirmed` без ожидания.
 */
function closedRow(
  row: Booking,
  outcome: Decided['outcome'],
  plan: ReminderPlan | null = null,
): Booking {
  const cleared = { ...row, pendingChange: null, decisionUntil: null };
  if (row.pendingChange === 'cancel') {
    return outcome === 'confirmed'
      ? {
          ...cleared,
          status: 'cancelled',
          calendarSynced: false,
          reminderStatus: 'none',
          remindAt: null,
        }
      : cleared;
  }
  return outcome === 'confirmed'
    ? {
        ...cleared,
        status: 'confirmed',
        confirmedBy: 'owner',
        calendarSynced: false,
        ...reminderFields(plan),
      }
    : { ...cleared, status: outcome };
}

/** Статусы, у которых в Google есть что поддерживать: событие или его отмена. */
const SYNCED_STATUSES: readonly BookingStatus[] = ['confirmed', 'cancelled', 'rescheduled'];

/** Состояние исполнения копии в Google (`executions.status`); нет исполнения — null. */
export type SyncState = 'running' | 'succeeded' | 'failed' | null;

/**
 * Идёт ли ещё отмена события в Google. Пока идёт — удалять строку рано: событие осталось бы
 * «подтверждённым» без записи. Сбой окончательный или события не было (вставка не прошла) — ждать
 * нечего: иначе запись нельзя было бы удалить никогда.
 */
export function cancelInFlight(create: SyncState, cancel: SyncState): boolean {
  if (cancel === 'running') return true;
  if (cancel === null) return create === 'running' || create === 'succeeded';
  return false;
}

function deleteRefusal(
  row: Booking,
  now: number,
  syncing: boolean,
  pendingChild: boolean,
): 'decide_first' | 'cancel_first' | 'calendar_pending' | null {
  // Ждёт решения владельца сама запись (создание, отмена) или её перенос: клиент ждёт ответа.
  if (row.pendingChange !== null || pendingChild) return 'decide_first';
  if (row.status === 'confirmed' && Date.parse(row.endsAt) > now) return 'cancel_first';
  if (
    (row.status === 'cancelled' || row.status === 'rescheduled') &&
    !row.calendarSynced &&
    syncing
  ) {
    return 'calendar_pending';
  }
  return null;
}

// ─── Postgres ─────────────────────────────────────────────────────────────────────────────────

export interface BookingRow {
  id: string;
  user_id: string;
  solution_id: string;
  conversation_id: string | null;
  channel: BookingChannel;
  service_key: string;
  service_name: string;
  starts_at: Date | string;
  ends_at: Date | string;
  customer_name: string;
  customer_contact: string | null;
  status: BookingStatus;
  confirmed_by: 'auto' | 'owner' | null;
  rescheduled_from: string | null;
  pending_change: Booking['pendingChange'];
  decision_until: Date | string | null;
  calendar_synced: boolean;
  reminder_status: ReminderStatus;
  remind_at: Date | string | null;
  visit_outcome: VisitOutcome | null;
  created_at: Date | string;
  updated_at: Date | string;
  external?: boolean;
}

const iso = (value: Date | string) => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));

export function toBooking(row: BookingRow): Booking {
  return {
    id: row.id,
    userId: row.user_id,
    solutionId: row.solution_id,
    conversationId: row.conversation_id,
    channel: row.channel,
    serviceKey: row.service_key,
    serviceName: row.service_name,
    startsAt: iso(row.starts_at),
    endsAt: iso(row.ends_at),
    customerName: row.customer_name,
    customerContact: row.customer_contact,
    status: row.status,
    confirmedBy: row.confirmed_by,
    rescheduledFrom: row.rescheduled_from,
    pendingChange: row.pending_change,
    decisionUntil: isoOrNull(row.decision_until),
    calendarSynced: row.calendar_synced,
    reminderStatus: row.reminder_status,
    remindAt: isoOrNull(row.remind_at),
    visitOutcome: row.visit_outcome,
    ...(row.external ? { external: true } : {}),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/** Занятое время в SQL (как `isBusy`): `$now` — номер параметра момента «сейчас». */
export const BUSY_SQL = (now: string) =>
  `(status = 'confirmed' OR (status = 'awaiting_owner' AND decision_until > ${now}))`;

/** Запись в системе бизнеса: события в Google у неё нет, копировать нечего. */
const EXTERNAL_SQL =
  'EXISTS (SELECT 1 FROM booking_external x WHERE x.booking_id = agent_bookings.id)';

export const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('ketner:booking:' || $1))`;

export class PostgresBookingStore implements BookingStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly transaction: SqlTransaction,
  ) {}

  private async overlaps(
    tx: SqlRunner,
    solutionId: string,
    start: number,
    end: number,
    buffer: number,
    now: number,
    except: string | null,
  ): Promise<boolean> {
    const rows = await tx.query(
      `SELECT 1 FROM agent_bookings
        WHERE solution_id = $1 AND ${BUSY_SQL('$5::timestamptz')}
          AND starts_at < $3::timestamptz + make_interval(mins => $4)
          AND ends_at + make_interval(mins => $4) > $2::timestamptz
          AND ($6::text IS NULL OR id <> $6)
        LIMIT 1`,
      [
        solutionId,
        new Date(start).toISOString(),
        new Date(end).toISOString(),
        buffer,
        new Date(now).toISOString(),
        except,
      ],
    );
    return rows.length > 0;
  }

  async create(input: NewBooking, rules: BookingRules) {
    return this.transaction(async (tx) => {
      await tx.query(LOCK_SQL, [input.solutionId]);
      if (
        await this.overlaps(
          tx,
          input.solutionId,
          input.startsAt,
          input.endsAt,
          rules.bufferMinutes,
          rules.now,
          null,
        )
      ) {
        return { ok: false as const, code: 'slot_taken' as const };
      }
      const counts = await tx.query<{ active: number | string; auto_today: number | string }>(
        `SELECT
           (SELECT count(*) FROM agent_bookings b
              JOIN bot_conversations c ON c.id = b.conversation_id
             WHERE b.solution_id = $1 AND c.solution_id = $1 AND c.visitor_id = $2
               AND ${BUSY_SQL('$3::timestamptz')} AND b.ends_at > $3::timestamptz) AS active,
           (SELECT count(*) FROM agent_bookings
             WHERE solution_id = $1 AND confirmed_by = 'auto' AND rescheduled_from IS NULL
               AND created_at >= $4::timestamptz) AS auto_today`,
        [
          input.solutionId,
          input.visitorId,
          new Date(rules.now).toISOString(),
          new Date(rules.dayStart).toISOString(),
        ],
      );
      if (Number(counts[0]?.active ?? 0) >= rules.perCustomerActive) {
        return { ok: false as const, code: 'customer_limit' as const };
      }
      const capped = !rules.owner.always && Number(counts[0]?.auto_today ?? 0) >= rules.autoPerDay;
      const owner = rules.owner.always || capped;
      if (owner && rules.owner.until === null) {
        return {
          ok: false as const,
          code: capped ? ('daily_cap' as const) : ('decision_too_late' as const),
        };
      }
      const rows = await tx.query<BookingRow>(
        `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key,
           service_name, starts_at, ends_at, customer_name, customer_contact, status, confirmed_by,
           pending_change, decision_until, reminder_status, remind_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $10, $11,
           CASE WHEN $12::timestamptz IS NULL THEN 'confirmed' ELSE 'awaiting_owner' END,
           CASE WHEN $12::timestamptz IS NULL THEN 'auto' END,
           CASE WHEN $12::timestamptz IS NOT NULL THEN 'create' END,
           $12::timestamptz, $13, $14::timestamptz)
         RETURNING *`,
        [
          newBookingId(),
          input.userId,
          input.solutionId,
          input.conversationId,
          input.channel,
          input.serviceKey,
          input.serviceName,
          new Date(input.startsAt).toISOString(),
          new Date(input.endsAt).toISOString(),
          input.customerName,
          input.customerContact,
          owner ? new Date(rules.owner.until!).toISOString() : null,
          ...reminderParams(
            owner ? null : reminderPlan(input.startsAt, rules.reminders ?? null, rules.now),
          ),
        ],
      );
      return { ok: true as const, booking: toBooking(rows[0]), capped };
    });
  }

  async get(solutionId: string, id: string) {
    const rows = await this.sql.query<BookingRow>(
      `SELECT *, ${EXTERNAL_SQL} AS external FROM agent_bookings
        WHERE id = $1 AND solution_id = $2`,
      [id, solutionId],
    );
    return rows[0] ? toBooking(rows[0]) : null;
  }

  async busyBetween(
    solutionId: string,
    from: number,
    to: number,
    bufferMinutes: number,
    now: number,
  ) {
    const rows = await this.sql.query<{ starts_at: Date | string; ends_at: Date | string }>(
      `SELECT starts_at, ends_at FROM agent_bookings
        WHERE solution_id = $1 AND ${BUSY_SQL('$5::timestamptz')}
          AND starts_at < $3::timestamptz AND ends_at + make_interval(mins => $4) > $2::timestamptz
        ORDER BY starts_at LIMIT 1000`,
      [
        solutionId,
        new Date(from).toISOString(),
        new Date(to).toISOString(),
        bufferMinutes,
        new Date(now).toISOString(),
      ],
    );
    return rows.map((row) => ({
      start: Date.parse(iso(row.starts_at)),
      end: Date.parse(iso(row.ends_at)) + bufferMinutes * MINUTE,
    }));
  }

  async activeForVisitor(solutionId: string, visitorId: string, now: number) {
    const rows = await this.sql.query<BookingRow>(
      `SELECT b.*, EXISTS (SELECT 1 FROM booking_external x WHERE x.booking_id = b.id) AS external
         FROM agent_bookings b
         JOIN bot_conversations c ON c.id = b.conversation_id
        WHERE b.solution_id = $1 AND c.solution_id = $1 AND c.visitor_id = $2
          AND ${BUSY_SQL('$3::timestamptz')} AND b.ends_at > $3::timestamptz
        ORDER BY b.starts_at
        LIMIT 20`,
      [solutionId, visitorId, new Date(now).toISOString()],
    );
    return rows.map(toBooking);
  }

  /** Под блокировкой: подтверждённая запись без ожидающих изменений — или почему нельзя менять. */
  private async changeable(
    tx: SqlRunner,
    booking: Booking,
  ): Promise<BookingRow | 'not_changeable' | 'pending'> {
    const rows = await tx.query<BookingRow & { pending_child: boolean }>(
      `SELECT b.*, EXISTS (SELECT 1 FROM agent_bookings p
                            WHERE p.rescheduled_from = b.id AND p.pending_change = 'reschedule') AS pending_child
         FROM agent_bookings b WHERE b.id = $1 AND b.solution_id = $2 FOR UPDATE`,
      [booking.id, booking.solutionId],
    );
    const row = rows[0];
    if (!row || row.status !== 'confirmed') return 'not_changeable';
    if (row.pending_change !== null || row.pending_child) return 'pending';
    return row;
  }

  /** Перенос: сам (`until` = null) или ждёт владельца. */
  private async move(
    old: Booking,
    startsAt: number,
    endsAt: number,
    rules: Pick<BookingRules, 'bufferMinutes' | 'now' | 'reminders'>,
    until: number | null,
  ) {
    return this.transaction(async (tx) => {
      await tx.query(LOCK_SQL, [old.solutionId]);
      const current = await this.changeable(tx, old);
      if (typeof current === 'string') return { ok: false as const, code: current };
      if (
        await this.overlaps(
          tx,
          old.solutionId,
          startsAt,
          endsAt,
          rules.bufferMinutes,
          rules.now,
          old.id,
        )
      ) {
        return { ok: false as const, code: 'slot_taken' as const };
      }
      const rows = await tx.query<BookingRow>(
        `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key,
           service_name, starts_at, ends_at, customer_name, customer_contact, status, confirmed_by,
           rescheduled_from, pending_change, decision_until, reminder_status, remind_at)
         SELECT $1, user_id, solution_id, conversation_id, channel, service_key, service_name,
                $2::timestamptz, $3::timestamptz, customer_name, customer_contact,
                CASE WHEN $5::timestamptz IS NULL THEN 'confirmed' ELSE 'awaiting_owner' END,
                CASE WHEN $5::timestamptz IS NULL THEN 'auto' END, id,
                CASE WHEN $5::timestamptz IS NOT NULL THEN 'reschedule' END, $5::timestamptz,
                $6, $7::timestamptz
           FROM agent_bookings WHERE id = $4
         RETURNING *`,
        [
          newBookingId(),
          new Date(startsAt).toISOString(),
          new Date(endsAt).toISOString(),
          old.id,
          until === null ? null : new Date(until).toISOString(),
          ...reminderParams(
            until === null ? reminderPlan(startsAt, rules.reminders ?? null, rules.now) : null,
          ),
        ],
      );
      if (until === null) {
        await tx.query(
          `UPDATE agent_bookings SET status = 'rescheduled', calendar_synced = false,
                  reminder_status = 'none', remind_at = NULL, updated_at = now()
            WHERE id = $1`,
          [old.id],
        );
      }
      return { ok: true as const, booking: toBooking(rows[0]) };
    });
  }

  async reschedule(
    old: Booking,
    startsAt: number,
    endsAt: number,
    rules: Pick<BookingRules, 'bufferMinutes' | 'now' | 'reminders'>,
  ) {
    return this.move(old, startsAt, endsAt, rules, null);
  }

  async requestReschedule(
    old: Booking,
    startsAt: number,
    endsAt: number,
    rules: Pick<BookingRules, 'bufferMinutes' | 'now'>,
    until: number,
  ) {
    return this.move(old, startsAt, endsAt, rules, until);
  }

  async requestCancel(booking: Booking, until: number) {
    return this.transaction(async (tx) => {
      await tx.query(LOCK_SQL, [booking.solutionId]);
      const current = await this.changeable(tx, booking);
      if (typeof current === 'string') return { ok: false as const, code: current };
      const rows = await tx.query<BookingRow>(
        `UPDATE agent_bookings SET pending_change = 'cancel', decision_until = $2::timestamptz,
                updated_at = now()
          WHERE id = $1 RETURNING *`,
        [booking.id, new Date(until).toISOString()],
      );
      return { ok: true as const, booking: toBooking(rows[0]) };
    });
  }

  async cancel(booking: Booking) {
    return this.transaction(async (tx) => {
      await tx.query(LOCK_SQL, [booking.solutionId]);
      const rows = await tx.query<BookingRow>(
        `UPDATE agent_bookings SET status = 'cancelled', calendar_synced = ${EXTERNAL_SQL},
                reminder_status = 'none', remind_at = NULL, updated_at = now()
          WHERE id = $1 AND solution_id = $2 AND status = 'confirmed' AND pending_change IS NULL
          RETURNING *`,
        [booking.id, booking.solutionId],
      );
      if (!rows[0]) return null;
      await tx.query(
        `UPDATE agent_bookings SET status = 'declined', pending_change = NULL, decision_until = NULL,
                updated_at = now()
          WHERE rescheduled_from = $1 AND pending_change = 'reschedule'`,
        [booking.id],
      );
      return toBooking(rows[0]);
    });
  }

  /** Закрыть ожидающее изменение строки (в транзакции, под блокировкой решения). */
  private async close(
    tx: SqlRunner,
    row: BookingRow,
    outcome: Decided['outcome'],
    plan: ReminderPlan | null = null,
  ): Promise<Decided> {
    const change = row.pending_change!;
    let previous: BookingRow | null = null;
    if (change === 'reschedule' && row.rescheduled_from) {
      const found = await tx.query<BookingRow>(
        `SELECT * FROM agent_bookings WHERE id = $1 FOR UPDATE`,
        [row.rescheduled_from],
      );
      previous = found[0] ?? null;
    }
    let applied = outcome;
    let previousGone = false;
    if (outcome === 'confirmed' && change === 'reschedule' && previous?.status !== 'confirmed') {
      applied = 'declined';
      previousGone = true;
    }
    const updated = await tx.query<BookingRow>(
      change === 'cancel'
        ? `UPDATE agent_bookings SET pending_change = NULL, decision_until = NULL,
                  status = CASE WHEN $2 = 'confirmed' THEN 'cancelled' ELSE status END,
                  calendar_synced = CASE WHEN $2 = 'confirmed' THEN ${EXTERNAL_SQL}
                                         ELSE calendar_synced END,
                  reminder_status = CASE WHEN $2 = 'confirmed' THEN 'none' ELSE reminder_status END,
                  remind_at = CASE WHEN $2 = 'confirmed' THEN NULL ELSE remind_at END,
                  updated_at = now()
            WHERE id = $1 RETURNING *, ${EXTERNAL_SQL} AS external`
        : `UPDATE agent_bookings SET pending_change = NULL, decision_until = NULL, status = $2,
                  confirmed_by = CASE WHEN $2 = 'confirmed' THEN 'owner' ELSE confirmed_by END,
                  reminder_status = CASE WHEN $2 = 'confirmed' THEN $3 ELSE reminder_status END,
                  remind_at = CASE WHEN $2 = 'confirmed' THEN $4::timestamptz ELSE remind_at END,
                  calendar_synced = ${EXTERNAL_SQL}, updated_at = now()
            WHERE id = $1 RETURNING *, ${EXTERNAL_SQL} AS external`,
      change === 'cancel'
        ? [row.id, applied]
        : [row.id, applied, ...reminderParams(row.external ? null : plan)],
    );
    if (applied === 'confirmed' && change === 'reschedule' && previous) {
      const moved = await tx.query<BookingRow>(
        `UPDATE agent_bookings SET status = 'rescheduled', calendar_synced = false,
                reminder_status = 'none', remind_at = NULL, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [previous.id],
      );
      previous = moved[0] ?? previous;
    }
    return {
      change,
      outcome: applied,
      booking: toBooking(updated[0]),
      previous: previous ? toBooking(previous) : null,
      ...(previousGone ? { previousGone } : {}),
    };
  }

  async decide(
    userId: string,
    solutionId: string | null,
    id: string,
    approve: boolean,
    now: number,
    reminders?: (solutionId: string) => Promise<ReminderRule | null>,
  ): Promise<DecideResult> {
    const found = await this.sql.query<{ solution_id: string }>(
      `SELECT solution_id FROM agent_bookings
        WHERE id = $1 AND user_id = $2 AND ($3::text IS NULL OR solution_id = $3)`,
      [id, userId, solutionId],
    );
    const solution = found[0]?.solution_id;
    if (!solution) return { ok: false, code: 'not_found' };
    const rule = reminders ? await reminders(solution) : null;
    return this.transaction(async (tx) => {
      await tx.query(LOCK_SQL, [solution]);
      const rows = await tx.query<BookingRow>(
        `SELECT *, ${EXTERNAL_SQL} AS external FROM agent_bookings
          WHERE id = $1 AND user_id = $2 FOR UPDATE`,
        [id, userId],
      );
      const row = rows[0];
      if (!row) return { ok: false, code: 'not_found' } as const;
      if (row.pending_change === null || row.decision_until === null)
        return { ok: false, code: 'not_pending', booking: toBooking(row) } as const;
      const overdue = Date.parse(iso(row.decision_until)) <= now;
      return {
        ok: true,
        decided: await this.close(
          tx,
          row,
          overdue ? 'expired' : approve ? 'confirmed' : 'declined',
          reminderPlan(Date.parse(iso(row.starts_at)), rule, now),
        ),
      } as const;
    });
  }

  async expireDue(now: number, limit: number) {
    const due = await this.sql.query<{ id: string; solution_id: string }>(
      `SELECT id, solution_id FROM agent_bookings
        WHERE decision_until IS NOT NULL AND decision_until <= $1::timestamptz
        ORDER BY decision_until LIMIT $2`,
      [new Date(now).toISOString(), limit],
    );
    const closed: Decided[] = [];
    for (const item of due) {
      const result = await this.transaction(async (tx) => {
        await tx.query(LOCK_SQL, [item.solution_id]);
        // Решение владельца или другой процесс могли успеть: строка берётся, только если срок всё ещё
        // истёк и изменение не закрыто.
        const rows = await tx.query<BookingRow>(
          `SELECT *, ${EXTERNAL_SQL} AS external FROM agent_bookings
            WHERE id = $1 AND pending_change IS NOT NULL AND decision_until <= $2::timestamptz
            FOR UPDATE`,
          [item.id, new Date(now).toISOString()],
        );
        return rows[0] ? this.close(tx, rows[0], 'expired') : null;
      });
      if (result) closed.push(result);
    }
    return closed;
  }

  async listForOwner(userId: string, solutionId: string, now: number, limit: number) {
    const rows = await this.sql.query<BookingRow>(
      `SELECT *, ${EXTERNAL_SQL} AS external FROM agent_bookings
        WHERE user_id = $1 AND solution_id = $2
        ORDER BY (ends_at > $3::timestamptz) DESC,
                 CASE WHEN ends_at > $3::timestamptz THEN starts_at END ASC,
                 starts_at DESC
        LIMIT $4`,
      [userId, solutionId, new Date(now).toISOString(), limit],
    );
    return rows.map(toBooking);
  }

  async markVisit(
    userId: string,
    solutionId: string | null,
    id: string,
    outcome: VisitOutcome | null,
    now: number,
  ) {
    const rows = await this.sql.query<BookingRow>(
      `UPDATE agent_bookings
          SET visit_outcome = $4::text, updated_at = now(),
              visit_outcome_at = CASE WHEN $4::text IS NULL THEN NULL ELSE $5::timestamptz END
        WHERE id = $1 AND user_id = $2 AND ($3::text IS NULL OR solution_id = $3::text)
          AND status = 'confirmed' AND starts_at <= $5::timestamptz
        RETURNING *`,
      [id, userId, solutionId, outcome, new Date(now).toISOString()],
    );
    return rows[0] ? toBooking(rows[0]) : null;
  }

  async markedVisits(
    userId: string,
    outcome: VisitOutcome,
    from: number,
    to: number,
    limit: number,
  ) {
    const rows = await this.sql.query<BookingRow>(
      `SELECT * FROM agent_bookings
        WHERE user_id = $1 AND status = 'confirmed' AND visit_outcome = $5
          AND starts_at >= $2::timestamptz AND starts_at < $3::timestamptz
        ORDER BY starts_at DESC, id LIMIT $4::int`,
      [userId, new Date(from).toISOString(), new Date(to).toISOString(), limit, outcome],
    );
    return rows.map(toBooking);
  }

  async finishedVisits(from: number, to: number, limit: number, userId?: string) {
    const rows = await this.sql.query<BookingRow>(
      `SELECT * FROM agent_bookings
        WHERE status = 'confirmed' AND visit_outcome IS NULL
          AND ends_at > $1::timestamptz AND ends_at <= $2::timestamptz
          AND ($4::text IS NULL OR user_id = $4::text)
        ORDER BY starts_at, id LIMIT $3::int`,
      [new Date(from).toISOString(), new Date(to).toISOString(), limit, userId ?? null],
    );
    return rows.map(toBooking);
  }

  async deleteByOwner(
    userId: string,
    solutionId: string,
    id: string,
    now: number,
  ): Promise<DeleteResult> {
    try {
      return await this.transaction(async (tx) => {
        await tx.query(LOCK_SQL, [solutionId]);
        const rows = await tx.query<BookingRow & { pending_child: boolean }>(
          `SELECT b.*, EXISTS (SELECT 1 FROM agent_bookings p
                                WHERE p.rescheduled_from = b.id AND p.pending_change = 'reschedule') AS pending_child
             FROM agent_bookings b WHERE b.id = $1 AND b.user_id = $2 AND b.solution_id = $3 FOR UPDATE`,
          [id, userId, solutionId],
        );
        if (!rows[0]) return { ok: false, code: 'not_found' } as const;
        const sync = await tx.query<{ id: string; status: string }>(
          `SELECT id, status FROM executions WHERE user_id = $1 AND kind = 'booking' AND id = ANY($2::text[])`,
          [userId, [`booking:${id}:create`, `booking:${id}:cancel`]],
        );
        const state = (op: 'create' | 'cancel'): SyncState => {
          const status = sync.find((row) => row.id === `booking:${id}:${op}`)?.status;
          if (status === undefined) return null;
          return status === 'running' || status === 'succeeded' ? status : 'failed';
        };
        const refusal = deleteRefusal(
          toBooking(rows[0]),
          now,
          cancelInFlight(state('create'), state('cancel')),
          rows[0].pending_child,
        );
        if (refusal) return { ok: false, code: refusal } as const;
        // Ожидающего переноса здесь нет (decide_first), а новый не появится: перенос берёт ту же
        // блокировку решения. Прямой DELETE при нём отверг бы agent_bookings_pending_reschedule.
        await tx.query(
          `WITH ${forgetEvents(`VALUES ('booking:' || $2::text), ('visit:' || $2::text), ('missed:' || $2::text)`)}`,
          [userId, id],
        );
        // «Вы не пришли», «Как всё прошло?», «Давно не виделись»: имя и текст тоже о клиенте.
        await tx.query(
          `UPDATE ai_actions SET details = '{}'::jsonb, updated_at = now(),
                  status = CASE WHEN status = 'waiting_owner' THEN 'expired' ELSE status END
            WHERE user_id = $1 AND origin IN ('command', 'skill') AND details->>'booking' = $2`,
          [userId, id],
        );
        await tx.query(`DELETE FROM agent_bookings WHERE id = $1 AND user_id = $2`, [id, userId]);
        return { ok: true } as const;
      });
    } catch (error) {
      // Нарушение проверки (23514): понятный отказ, а не ошибка 500.
      if ((error as { code?: unknown } | null)?.code === '23514')
        return { ok: false, code: 'conflict' };
      throw error;
    }
  }

  async markSynced(id: string, status: BookingStatus) {
    const rows = await this.sql.query(
      `UPDATE agent_bookings SET calendar_synced = true, updated_at = now()
        WHERE id = $1 AND status = $2 AND NOT calendar_synced RETURNING id`,
      [id, status],
    );
    return rows.length === 1;
  }

  async unsynced(limit: number) {
    const rows = await this.sql.query<
      BookingRow & { moved_to: string | null; moved_by: 'auto' | 'owner' | null }
    >(
      `SELECT b.*, n.id AS moved_to, n.confirmed_by AS moved_by FROM agent_bookings b
         LEFT JOIN LATERAL (
           SELECT m.id, m.confirmed_by FROM agent_bookings m
            WHERE b.status = 'rescheduled' AND m.rescheduled_from = b.id AND m.confirmed_by IS NOT NULL
            ORDER BY m.created_at DESC LIMIT 1) n ON true
        WHERE NOT b.calendar_synced AND b.status IN ('confirmed', 'cancelled', 'rescheduled')
          AND NOT EXISTS (
            SELECT 1 FROM executions x
             WHERE x.user_id = b.user_id AND x.kind = 'booking'
               AND x.id = 'booking:' || b.id || CASE WHEN b.status = 'confirmed' THEN ':create' ELSE ':cancel' END)
        ORDER BY b.updated_at LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      ...toBooking(row),
      movedTo:
        row.moved_to !== null && row.moved_by !== null
          ? { id: row.moved_to, confirmedBy: row.moved_by }
          : null,
    }));
  }

  async dueReminders(now: number, limit: number) {
    const rows = await this.sql.query<BookingRow>(
      `SELECT b.* FROM agent_bookings b
        WHERE b.reminder_status = 'scheduled' AND b.remind_at <= $1::timestamptz
          AND b.pending_change IS NULL
          AND NOT EXISTS (SELECT 1 FROM agent_bookings p
                           WHERE p.rescheduled_from = b.id AND p.pending_change = 'reschedule')
        ORDER BY b.remind_at LIMIT $2`,
      [new Date(now).toISOString(), limit],
    );
    return rows.map(toBooking);
  }

  async rescheduleReminders(solutionId: string, rule: ReminderRule, now: number) {
    const rows = await this.sql.query<{ id: string; starts_at: Date | string }>(
      `SELECT id, starts_at FROM agent_bookings
        WHERE solution_id = $1 AND reminder_status = 'scheduled'`,
      [solutionId],
    );
    if (rows.length === 0) return 0;
    const ids: string[] = [];
    const statuses: ReminderStatus[] = [];
    const at: Array<string | null> = [];
    for (const row of rows) {
      const [status, remindAt] = reminderParams(
        reminderPlan(new Date(row.starts_at).getTime(), rule, now),
      );
      ids.push(row.id);
      statuses.push(status);
      at.push(remindAt);
    }
    // Условие `scheduled` — снова в UPDATE: обход мог закрыть напоминание между запросами.
    const updated = await this.sql.query(
      `UPDATE agent_bookings AS b
          SET reminder_status = v.status, remind_at = v.at::timestamptz, updated_at = now()
         FROM unnest($2::text[], $3::text[], $4::text[]) AS v(id, status, at)
        WHERE b.id = v.id AND b.solution_id = $1 AND b.reminder_status = 'scheduled'
        RETURNING b.id`,
      [solutionId, ids, statuses, at],
    );
    return updated.length;
  }

  async settleReminder(id: string, status: ReminderStatus) {
    const rows = await this.sql.query(
      `UPDATE agent_bookings SET reminder_status = $2, remind_at = NULL, updated_at = now()
        WHERE id = $1 AND reminder_status = 'scheduled' RETURNING id`,
      [id, status],
    );
    return rows.length === 1;
  }

  async bookingCountsBetween(from: string, to: string) {
    // Раз в неделю и по небольшой таблице: отдельный индекс по created_at не нужен.
    const rows = await this.sql.query<{
      user_id: string;
      solution_id: string;
      count: string | number;
    }>(
      `SELECT user_id, solution_id, count(*) AS count FROM agent_bookings
        WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
          AND confirmed_by IS NOT NULL AND rescheduled_from IS NULL
        GROUP BY user_id, solution_id`,
      [from, to],
    );
    return rows.map((row) => ({
      ownerId: row.user_id,
      solutionId: row.solution_id,
      count: Number(row.count),
    }));
  }

  async purgeOlderThan(cutoff: number, limit: number) {
    const rows = await this.sql.query(
      `DELETE FROM agent_bookings AS b
        WHERE b.id IN (
          SELECT o.id FROM agent_bookings o
           WHERE o.ends_at < $1::timestamptz
             AND NOT EXISTS (SELECT 1 FROM agent_bookings p
                              WHERE p.rescheduled_from = o.id AND p.pending_change = 'reschedule')
           ORDER BY o.ends_at LIMIT $2)
        RETURNING b.id`,
      [new Date(cutoff).toISOString(), limit],
    );
    return rows.length;
  }
}
