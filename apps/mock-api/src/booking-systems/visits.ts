/**
 * Запись, перенос и отмена в Altegio (docs/ONLINE_BOOKING.md, 3). Порядок один для всех: след в базе →
 * запрос → итог в базе. Агент говорит «записала» только по итогу `ok`.
 *
 * Чем может кончиться:
 * - `ok` — система ответила, строка обновлена;
 * - `refused` — система точно ничего не сделала; `code` говорит почему;
 * - `unclear` — запрос ушёл, ответа нет. Запись не повторяется; решает человек. Перенос и отмену код
 *   выясняет сам: читает запись — сразу и потом обходом.
 */

import type { ReminderRule } from '../builder/worker/reminders.js';
import type { Booking, NewBooking } from '../builder/worker/store.js';
import {
  AltegioError,
  type AltegioAccess,
  type AltegioClient,
  type AltegioErrorCode,
  type AltegioRecordView,
} from './altegio.js';
import type { BookingConnectionStore } from './store.js';
import type { BeginRefusal, Visit, VisitRules, VisitStaff, VisitStore } from './visit-store.js';

/** Запрос старше этого считается оборванным: сам он ждёт очереди и ответа не дольше 20 секунд. */
export const UNFINISHED_AFTER_MS = 3 * 60_000;
const SWEEP_LIMIT = 20;
/** Пределы строки `agent_bookings`: в Altegio название и визит бывают длиннее. */
const NAME_MAX = 120;
const LENGTH_MAX_MS = 8 * 3_600_000;

export type VisitRefusal =
  | BeginRefusal
  | AltegioErrorCode
  /** Подключения нет, ключ не принимается, или запись сделана через другую форму. */
  | 'disconnected'
  /** Записи с этим id нет, она не действует или уже меняется. */
  | 'not_changeable'
  /** В системе этой записи больше нет: её убрал администратор. */
  | 'gone'
  /** Бизнес не разрешает клиентам переносить или отменять самим. */
  | 'not_allowed';

export type VisitResult =
  | { status: 'ok'; booking: Booking }
  | { status: 'refused'; code: VisitRefusal; customerMessage: string | null }
  | { status: 'unclear'; booking: Booking };

/** Чем кончилось оборванное: обход сообщает это владельцу. */
export interface SettledVisit {
  kind: 'create_unknown' | 'moved' | 'cancelled' | 'unchanged';
  booking: Booking;
}

export interface VisitsDeps {
  client: AltegioClient;
  connections: Pick<BookingConnectionStore, 'accessOf' | 'noted'>;
  store: VisitStore;
  now?: () => number;
}

const refused = (code: VisitRefusal, customerMessage: string | null = null): VisitResult => ({
  status: 'refused',
  code,
  customerMessage,
});

export function createVisits({ client, connections, store, now = Date.now }: VisitsDeps) {
  /** Запрос к Altegio с отметкой, принимает ли он ключ. Чужие ошибки — как есть. */
  const ask = async <T>(
    link: NonNullable<Awaited<ReturnType<BookingConnectionStore['accessOf']>>>,
    run: (access: AltegioAccess) => Promise<T>,
  ): Promise<T | AltegioError> => {
    try {
      return await run(link.access);
    } catch (error) {
      if (!(error instanceof AltegioError)) throw error;
      await connections.noted(link.connection, link.access.key, error.code);
      return error;
    }
  };
  /** Подключение, через которое запись сделана: другим ключом её не найти. */
  const linkOf = async ({ booking, connectionId }: Visit) => {
    const link = await connections.accessOf(booking.userId, booking.solutionId);
    return link?.connection.id === connectionId ? link : null;
  };

  /**
   * Начатый перенос или отмена без ответа: прочитать запись и узнать, чем кончилось. Сразу после
   * обрыва (`later` = false) «ничего не изменилось» ещё не ответ: запрос мог не успеть выполниться.
   */
  const settle = async (
    visit: Visit,
    reminders: ReminderRule | null,
    later: boolean,
  ): Promise<{ kind: SettledVisit['kind']; booking: Booking } | null> => {
    const link = await linkOf(visit);
    if (!link || !visit.record) {
      await store.postponed(visit.booking.id, 'disconnected');
      return null;
    }
    const record = visit.record;
    const seen = await ask(link, (access) => client.record(access, record));
    if (seen instanceof AltegioError && seen.code !== 'not_found') {
      await store.postponed(visit.booking.id, seen.code);
      return null;
    }
    // Перед запросом запись этим же ключом читалась, поэтому «не найдено» здесь значит «её больше нет».
    if (seen instanceof AltegioError || seen.deleted) {
      const booking = await store.cancelled(visit.booking.id);
      return booking && { kind: 'cancelled', booking };
    }
    const startsAt = Date.parse(seen.datetime);
    if (startsAt !== Date.parse(visit.booking.startsAt)) {
      const booking = await store.moved(visit, startsAt, { reminders, now: now() });
      return booking && { kind: 'moved', booking };
    }
    if (!later) {
      await store.postponed(visit.booking.id, 'unclear');
      return null;
    }
    await store.stopped(visit.booking.id, 'unclear');
    return { kind: 'unchanged', booking: visit.booking };
  };

  /** Общее начало переноса и отмены: своя действующая запись, которую видно в системе. */
  const prepare = async (
    solutionId: string,
    bookingId: string,
    allowed: (view: AltegioRecordView) => boolean,
  ) => {
    const visit = await store.get(solutionId, bookingId);
    if (visit?.state !== 'created' || visit.pendingOp) return refused('not_changeable');
    const link = await linkOf(visit);
    const record = visit.record;
    if (!link || !record) return refused('disconnected');
    const view = await ask(link, (access) => client.record(access, record));
    if (view instanceof AltegioError) {
      return refused(view.code === 'not_found' ? 'gone' : view.code);
    }
    if (view.deleted) return refused('gone');
    if (!allowed(view)) return refused('not_allowed');
    return { visit, link, record, view };
  };

  return {
    /**
     * Записать клиента. `datetime` — из свободного времени Altegio; `staff` — `null`, если подойдёт
     * любой. Время проверяется прямо перед записью.
     */
    async book(
      input: Omit<NewBooking, 'startsAt' | 'endsAt' | 'serviceKey' | 'customerContact'>,
      visit: {
        serviceId: number;
        staff: VisitStaff | null;
        datetime: string;
        seconds: number;
        phone: string;
      },
      rules: VisitRules & { reminders: ReminderRule | null },
    ): Promise<VisitResult> {
      const link = await connections.accessOf(input.userId, input.solutionId);
      if (!link) return refused('disconnected');
      const wanted = {
        serviceIds: [visit.serviceId],
        staffId: visit.staff?.id ?? 0,
        datetime: visit.datetime,
      };
      const checked = await ask(link, (access) => client.check(access, wanted));
      if (checked instanceof AltegioError) return refused(checked.code, checked.customerMessage);

      const startsAt = Date.parse(visit.datetime);
      const begun = await store.begin(
        {
          ...input,
          serviceName: input.serviceName.slice(0, NAME_MAX),
          serviceKey: String(visit.serviceId),
          startsAt,
          endsAt: startsAt + Math.min(visit.seconds * 1_000, LENGTH_MAX_MS),
          customerContact: visit.phone,
        },
        link.connection.id,
        rules,
      );
      if (!begun.ok) return refused(begun.code);
      const record = await ask(link, (access) =>
        client.create(access, { visit: wanted, name: input.customerName, phone: visit.phone }),
      );
      if (record instanceof AltegioError) {
        if (record.code === 'unclear') {
          await store.unclear(begun.booking.id, record.code);
          return { status: 'unclear', booking: begun.booking };
        }
        await store.refused(begun.booking.id);
        return refused(record.code, record.customerMessage);
      }
      const booking = await store.created(begun.booking, record, visit.staff, {
        reminders: rules.reminders,
        now: now(),
      });
      return booking ? { status: 'ok', booking } : { status: 'unclear', booking: begun.booking };
    },

    /** Перенести свою запись на свободное время. */
    async move(
      solutionId: string,
      bookingId: string,
      datetime: string,
      reminders: ReminderRule | null,
    ): Promise<VisitResult> {
      const ready = await prepare(solutionId, bookingId, (view) => view.canMove);
      if ('status' in ready) return ready;
      const { visit, link, record } = ready;
      if (!(await store.start(bookingId, 'move'))) return refused('not_changeable');
      const error = await ask(link, (access) => client.move(access, record, datetime));
      if (error instanceof AltegioError) {
        if (error.code !== 'unclear') {
          await store.stopped(bookingId, error.code);
          return refused(error.code, error.customerMessage);
        }
        const settled = await settle(visit, reminders, false);
        // Время в журнале то, о котором просил клиент, а не то, куда запись передвинул администратор.
        if (
          settled?.kind === 'moved' &&
          Date.parse(settled.booking.startsAt) === Date.parse(datetime)
        ) {
          return { status: 'ok', booking: settled.booking };
        }
        return { status: 'unclear', booking: visit.booking };
      }
      const booking = await store.moved(visit, Date.parse(datetime), { reminders, now: now() });
      return booking ? { status: 'ok', booking } : { status: 'unclear', booking: visit.booking };
    },

    /** Отменить свою запись. */
    async cancel(solutionId: string, bookingId: string): Promise<VisitResult> {
      const ready = await prepare(solutionId, bookingId, (view) => view.canCancel);
      if ('status' in ready) return ready;
      const { visit, link, record } = ready;
      if (!(await store.start(bookingId, 'cancel'))) return refused('not_changeable');
      const error = await ask(link, (access) => client.cancel(access, record));
      // Только что запись была видна этим ключом: «не найдено» — её успели отменить.
      if (error instanceof AltegioError && error.code !== 'not_found') {
        if (error.code !== 'unclear') {
          await store.stopped(bookingId, error.code);
          return refused(error.code, error.customerMessage);
        }
        const settled = await settle(visit, null, false);
        if (settled?.kind === 'cancelled') return { status: 'ok', booking: settled.booking };
        return { status: 'unclear', booking: visit.booking };
      }
      const booking = await store.cancelled(bookingId);
      return booking ? { status: 'ok', booking } : { status: 'unclear', booking: visit.booking };
    },

    /** Запись этого владельца, если она сделана в системе бизнеса. */
    ofOwner: (userId: string, bookingId: string) => store.ofOwner(userId, bookingId),

    /**
     * Отменяет владелец. Если записи в системе уже нет, он убрал её сам: остаётся закрыть строку.
     * `by_hand` — изменить запись там Ketner не может (её номера или подключения нет).
     */
    async cancelByOwner(booking: Booking): Promise<VisitResult | { status: 'by_hand' }> {
      const visit = await store.get(booking.solutionId, booking.id);
      if (visit?.pendingOp) return refused('not_changeable');
      if (!visit?.record || !(await linkOf(visit))) return { status: 'by_hand' };
      const result = await this.cancel(booking.solutionId, booking.id);
      if (result.status !== 'refused' || result.code !== 'gone') return result;
      const closed = await store.cancelled(booking.id);
      return closed ? { status: 'ok', booking: closed } : result;
    },

    /**
     * Обход: то, что оборвалось вместе с процессом. Запись не повторяется — становится «неясно»;
     * перенос и отмена выясняются чтением. Возвращает, о чём сказать владельцу.
     */
    async sweep(
      remindersOf: (booking: Booking) => Promise<ReminderRule | null>,
    ): Promise<SettledVisit[]> {
      const settled: SettledVisit[] = [];
      for (const visit of await store.unfinished(now() - UNFINISHED_AFTER_MS, SWEEP_LIMIT)) {
        if (visit.state === 'creating') {
          await store.unclear(visit.booking.id, 'interrupted');
          settled.push({ kind: 'create_unknown', booking: visit.booking });
          continue;
        }
        // Визит прошёл, а узнать так и не удалось: дальше спрашивать незачем.
        if (Date.parse(visit.booking.endsAt) < now()) {
          await store.stopped(visit.booking.id, 'unclear');
          continue;
        }
        const result = await settle(visit, await remindersOf(visit.booking), true);
        if (result) settled.push(result);
      }
      return settled;
    },
  };
}

export type Visits = ReturnType<typeof createVisits>;
