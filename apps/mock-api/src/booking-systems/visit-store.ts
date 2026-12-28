/**
 * Записи агента, сделанные в системе бизнеса: строка `agent_bookings` и её пара `booking_external`
 * (docs/ONLINE_BOOKING.md, 4; миграция 0032). Здесь только база; запросы к системе и их порядок —
 * в visits.ts.
 *
 * - Обе строки появляются до запроса, одной транзакцией: `creating`, а в «Записях» — «ждёт вас».
 *   Обрыв в любой момент оставляет след, и клиента не запишут второй раз.
 * - `calendar_synced = true` у всех этих строк: события в Google Календаре у них нет, обход копий их
 *   не берёт.
 * - Пересечения по времени не проверяются: у бизнеса несколько сотрудников, свободно ли время, решает
 *   его система.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { SqlTransaction } from '../google/delivery-journal.js';
import {
  BUSY_SQL,
  LOCK_SQL,
  newBookingId,
  reminderParams,
  toBooking as toRowBooking,
  type Booking,
  type BookingRow,
  type NewBooking,
} from '../builder/worker/store.js';
import { reminderPlan, type ReminderRule } from '../builder/worker/reminders.js';
import { openToken, sealToken } from '../platform/token-crypto.js';
import type { AltegioRecord } from './altegio.js';

export type VisitState = 'creating' | 'created' | 'unknown' | 'cancelled' | 'moved';
export type VisitOp = 'move' | 'cancel';

export interface Visit {
  booking: Booking;
  connectionId: string;
  state: VisitState;
  pendingOp: VisitOp | null;
  /** Номер и код записи; `null` — их нет или код не расшифрован. */
  record: AltegioRecord | null;
  staffId: number | null;
  staffName: string | null;
}

export interface VisitRules {
  now: number;
  /** Начало сегодняшних суток бизнеса. */
  dayStart: number;
  perCustomerActive: number;
  autoPerDay: number;
}

/** `unresolved` — прежняя запись этого клиента не выяснена: новую не делаем, решает человек. */
export type BeginRefusal = 'unresolved' | 'customer_limit' | 'daily_cap';

export interface VisitStaff {
  id: number;
  name: string | null;
}

type VisitRow = BookingRow & {
  x_connection_id: string;
  x_state: VisitState;
  x_pending_op: VisitOp | null;
  x_record_id: string | number | null;
  x_code_enc: string | null;
  x_staff_id: string | number | null;
  x_staff_name: string | null;
};

const SELECT = `SELECT b.*, x.connection_id AS x_connection_id, x.state AS x_state,
    x.pending_op AS x_pending_op, x.record_id AS x_record_id, x.record_code_enc AS x_code_enc,
    x.staff_id AS x_staff_id, x.staff_name AS x_staff_name
  FROM booking_external x JOIN agent_bookings b ON b.id = x.booking_id`;

/** Все записи здесь — в системе бизнеса. */
const toBooking = (row: BookingRow): Booking => ({ ...toRowBooking(row), external: true });
const at = (ms: number) => new Date(ms).toISOString();

export class VisitStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly transaction: SqlTransaction,
    private readonly secret: string,
  ) {}

  private toVisit = (row: VisitRow): Visit => {
    const code = row.x_code_enc && openToken(row.x_code_enc, this.secret, 'booking-record');
    return {
      booking: toBooking(row),
      connectionId: row.x_connection_id,
      state: row.x_state,
      pendingOp: row.x_pending_op,
      record: row.x_record_id && code ? { recordId: Number(row.x_record_id), code } : null,
      staffId: row.x_staff_id === null ? null : Number(row.x_staff_id),
      staffName: row.x_staff_name,
    };
  };

  /** Перед запросом на запись: проверить пределы и оставить след. */
  async begin(
    input: NewBooking,
    connectionId: string,
    rules: VisitRules,
  ): Promise<{ ok: true; booking: Booking } | { ok: false; code: BeginRefusal }> {
    return this.transaction(async (tx) => {
      await tx.query(LOCK_SQL, [input.solutionId]);
      const [counts] = await tx.query<{ active: number; unresolved: number; today: number }>(
        `SELECT
           (SELECT count(*)::int FROM agent_bookings b
              JOIN bot_conversations c ON c.id = b.conversation_id
             WHERE b.solution_id = $1 AND c.solution_id = $1 AND c.visitor_id = $2
               AND ${BUSY_SQL('$3::timestamptz')} AND b.ends_at > $3::timestamptz) AS active,
           (SELECT count(*)::int FROM booking_external x
              JOIN agent_bookings b ON b.id = x.booking_id
              JOIN bot_conversations c ON c.id = b.conversation_id
             WHERE x.solution_id = $1 AND c.visitor_id = $2 AND b.status = 'awaiting_owner'
               AND x.state IN ('creating', 'unknown') AND b.ends_at > $3::timestamptz) AS unresolved,
           (SELECT count(*)::int FROM agent_bookings
             WHERE solution_id = $1 AND confirmed_by = 'auto' AND rescheduled_from IS NULL
               AND created_at >= $4::timestamptz) AS today`,
        [input.solutionId, input.visitorId, at(rules.now), at(rules.dayStart)],
      );
      if (counts!.unresolved > 0) return { ok: false as const, code: 'unresolved' as const };
      if (counts!.active >= rules.perCustomerActive) {
        return { ok: false as const, code: 'customer_limit' as const };
      }
      if (counts!.today >= rules.autoPerDay) {
        return { ok: false as const, code: 'daily_cap' as const };
      }
      // Срок решения — начало визита: до него владелец может ответить, есть ли запись в журнале.
      const [row] = await tx.query<BookingRow>(
        `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key,
           service_name, starts_at, ends_at, customer_name, customer_contact, status,
           pending_change, decision_until, calendar_synced)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $10, $11,
           'awaiting_owner', 'create', $8::timestamptz, true)
         RETURNING *`,
        [
          newBookingId(),
          input.userId,
          input.solutionId,
          input.conversationId,
          input.channel,
          input.serviceKey,
          input.serviceName,
          at(input.startsAt),
          at(input.endsAt),
          input.customerName,
          input.customerContact,
        ],
      );
      await tx.query(
        `INSERT INTO booking_external (booking_id, user_id, solution_id, connection_id, state)
         VALUES ($1, $2, $3, $4, 'creating')`,
        [row!.id, input.userId, input.solutionId, connectionId],
      );
      return { ok: true as const, booking: toBooking(row!) };
    });
  }

  /** Система подтвердила запись. `null` — строки уже нет (агента удалили). */
  async created(
    booking: Booking,
    record: AltegioRecord,
    staff: VisitStaff | null,
    { reminders, now }: { reminders: ReminderRule | null; now: number },
  ): Promise<Booking | null> {
    const code = sealToken(record.code, this.secret, 'booking-record');
    return this.transaction(async (tx) => {
      const stored = await tx.query(
        `UPDATE booking_external
            SET state = 'created', record_id = $2, record_code_enc = $3, staff_id = $4,
                staff_name = $5, last_error_code = NULL, updated_at = now()
          WHERE booking_id = $1 AND state IN ('creating', 'unknown') RETURNING booking_id`,
        [booking.id, record.recordId, code, staff?.id ?? null, staff?.name || null],
      );
      if (stored.length === 0) return null;
      const [row] = await tx.query<BookingRow>(
        `UPDATE agent_bookings
            SET status = 'confirmed', confirmed_by = 'auto', pending_change = NULL,
                decision_until = NULL, reminder_status = $2, remind_at = $3::timestamptz,
                updated_at = now()
          WHERE id = $1 RETURNING *`,
        [booking.id, ...reminderParams(reminderPlan(Date.parse(booking.startsAt), reminders, now))],
      );
      return row ? toBooking(row) : null;
    });
  }

  /** Система точно отказала: записи не было, следа не остаётся. */
  async refused(bookingId: string): Promise<void> {
    await this.sql.query(
      `DELETE FROM agent_bookings b USING booking_external x
        WHERE b.id = $1 AND x.booking_id = b.id AND x.state = 'creating'`,
      [bookingId],
    );
  }

  /** Чем кончился запрос на запись, неизвестно: в «Записях» остаётся «ждёт вас». */
  async unclear(bookingId: string, code: string): Promise<void> {
    await this.sql.query(
      `UPDATE booking_external SET state = 'unknown', last_error_code = $2, updated_at = now()
        WHERE booking_id = $1 AND state = 'creating'`,
      [bookingId, code],
    );
  }

  async get(solutionId: string, bookingId: string): Promise<Visit | null> {
    const [row] = await this.sql.query<VisitRow>(
      `${SELECT} WHERE x.booking_id = $1 AND x.solution_id = $2`,
      [bookingId, solutionId],
    );
    return row ? this.toVisit(row) : null;
  }

  /** Запись владельца по id (кнопки в Telegram не знают агента). */
  async ofOwner(userId: string, bookingId: string): Promise<Visit | null> {
    const [row] = await this.sql.query<VisitRow>(
      `${SELECT} WHERE x.booking_id = $1 AND x.user_id = $2`,
      [bookingId, userId],
    );
    return row ? this.toVisit(row) : null;
  }

  /** Перед переносом или отменой. `false` — запись уже меняется, не действует или ждёт решения. */
  async start(bookingId: string, op: VisitOp): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE booking_external x SET pending_op = $2, last_error_code = NULL, updated_at = now()
         FROM agent_bookings b
        WHERE x.booking_id = $1 AND x.state = 'created' AND x.pending_op IS NULL
          AND b.id = x.booking_id AND b.status = 'confirmed' AND b.pending_change IS NULL
        RETURNING x.booking_id`,
      [bookingId, op],
    );
    return rows.length > 0;
  }

  /** Перенос или отмена не состоялись: запись как была. */
  async stopped(bookingId: string, code: string | null): Promise<void> {
    await this.sql.query(
      `UPDATE booking_external SET pending_op = NULL, last_error_code = $2, updated_at = now()
        WHERE booking_id = $1 AND pending_op IS NOT NULL`,
      [bookingId, code],
    );
  }

  /** Выяснить сейчас не вышло: следующая попытка — в свою очередь. */
  async postponed(bookingId: string, code: string): Promise<void> {
    await this.sql.query(
      `UPDATE booking_external SET last_error_code = $2, updated_at = now() WHERE booking_id = $1`,
      [bookingId, code],
    );
  }

  /** Запись перенесена: новая строка с тем же номером в системе, прежняя — `rescheduled`. */
  async moved(
    visit: Visit,
    startsAt: number,
    { reminders, now }: { reminders: ReminderRule | null; now: number },
  ): Promise<Booking | null> {
    const { booking, record } = visit;
    if (!record) return null;
    const length = Date.parse(booking.endsAt) - Date.parse(booking.startsAt);
    const code = sealToken(record.code, this.secret, 'booking-record');
    return this.transaction(async (tx) => {
      const closed = await tx.query(
        `UPDATE booking_external
            SET state = 'moved', record_code_enc = NULL, pending_op = NULL, last_error_code = NULL,
                updated_at = now()
          WHERE booking_id = $1 AND state = 'created' RETURNING booking_id`,
        [booking.id],
      );
      if (closed.length === 0) return null;
      const [row] = await tx.query<BookingRow>(
        `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key,
           service_name, starts_at, ends_at, customer_name, customer_contact, status, confirmed_by,
           rescheduled_from, calendar_synced, reminder_status, remind_at)
         SELECT $2, user_id, solution_id, conversation_id, channel, service_key, service_name,
                $3::timestamptz, $4::timestamptz, customer_name, customer_contact, 'confirmed',
                'auto', id, true, $5, $6::timestamptz
           FROM agent_bookings WHERE id = $1
         RETURNING *`,
        [
          booking.id,
          newBookingId(),
          at(startsAt),
          at(startsAt + length),
          ...reminderParams(reminderPlan(startsAt, reminders, now)),
        ],
      );
      await tx.query(
        `INSERT INTO booking_external (booking_id, user_id, solution_id, connection_id, state,
           record_id, record_code_enc, staff_id, staff_name)
         SELECT $2, user_id, solution_id, connection_id, 'created', record_id, $3, staff_id,
                staff_name
           FROM booking_external WHERE booking_id = $1`,
        [booking.id, row!.id, code],
      );
      await tx.query(
        `UPDATE agent_bookings SET status = 'rescheduled', reminder_status = 'none',
                remind_at = NULL, updated_at = now() WHERE id = $1`,
        [booking.id],
      );
      return toBooking(row!);
    });
  }

  async cancelled(bookingId: string): Promise<Booking | null> {
    return this.transaction(async (tx) => {
      const closed = await tx.query(
        `UPDATE booking_external
            SET state = 'cancelled', record_code_enc = NULL, pending_op = NULL,
                last_error_code = NULL, updated_at = now()
          WHERE booking_id = $1 AND state = 'created' RETURNING booking_id`,
        [bookingId],
      );
      if (closed.length === 0) return null;
      const [row] = await tx.query<BookingRow>(
        `UPDATE agent_bookings SET status = 'cancelled', reminder_status = 'none', remind_at = NULL,
                pending_change = NULL, decision_until = NULL, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [bookingId],
      );
      return row ? toBooking(row) : null;
    });
  }

  /** Оборванное: запрос начат до `before`, а ответа в базе нет. */
  async unfinished(before: number, limit: number): Promise<Visit[]> {
    const rows = await this.sql.query<VisitRow>(
      `${SELECT} WHERE (x.state = 'creating' OR x.pending_op IS NOT NULL)
          AND x.updated_at < $1::timestamptz
        ORDER BY x.updated_at LIMIT $2`,
      [at(before), limit],
    );
    return rows.map(this.toVisit);
  }
}
