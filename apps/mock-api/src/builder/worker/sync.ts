/**
 * Копия записей в Google Календаре (docs/AGENT_WORKER_V1.md, раздел 7). Запись в Ketner — источник
 * правды: клиент записан, даже если Google недоступен; событие допишется повтором.
 *
 * Каждое действие с Google — отдельное исполнение журнала `kind = 'booking'`,
 * `trigger_kind = 'booking_event'` (его нет в COUNTED_TRIGGERS — обращением тарифа не считается):
 *
 * - `booking:<id>:create` — `events.insert` с id события = id записи (`booking.create`, `risk_low`);
 * - `booking:<id>:cancel` — `events.patch status=cancelled` (`booking.change`,
 *   `standing_permission:booking.change`): отмена и прежняя запись при переносе.
 *
 * Перенос не двигает старое событие: прежняя запись отменяется, у новой — своё событие с её id. Так
 * id события всегда равен id записи, и сверка неясного исхода — одним `events.get`.
 *
 * Машина состояний и повторы — общий журнал доставки (google/delivery-journal.ts): паузы 1/5/30
 * минут, 4 попытки. Неясный исход (обрыв, таймаут, 5xx) — сверка по id события. Отмену обход
 * начинает только после того, как вставка закончилась, иначе опоздавшая вставка вернула бы событие.
 */

import {
  type DeliveryEffect,
  type DeliveryJournal,
  type DeliveryShape,
  isFinalFailure,
  nextStepKey,
} from '../../google/delivery-journal.js';
import type { IntegrationConnectionStore } from '../../n8n/connection-store.js';
import { DeploymentError, withGoogleToken, type GoogleTokenSource } from '../../n8n/deployments.js';
import { GoogleApiError } from '../../n8n/google-calendar-api.js';
import { grantsOf } from '../../n8n/google-oauth.js';
import { bookingEventStatus, cancelBookingEvent, insertBookingEvent } from './google.js';
import type { WorkerSettings } from './settings.js';
import { BOOKING_ID, type Booking, type BookingStore, type UnsyncedBooking } from './store.js';

export const BOOKING_SYNC: DeliveryShape = {
  action: 'booking.create',
  step: 'calendar_sync',
  executionPrefix: 'booking:',
  idempotencyPrefix: 'booking:',
  actions: ['booking.create', 'booking.change'],
  execution: { kind: 'booking', triggerKind: 'booking_event', refPrefix: 'booking:' },
};

export type SyncOp = 'create' | 'cancel';
export type BookingNotice = 'reconnect_required' | 'calendar_missing';

/** Что нужно сделать в Google для строки сейчас. */
export function syncOpOf(booking: Pick<Booking, 'status'>): SyncOp | null {
  if (booking.status === 'confirmed') return 'create';
  if (booking.status === 'cancelled' || booking.status === 'rescheduled') return 'cancel';
  return null;
}

/**
 * Кто разрешил действие в Google, если вызывающий не сказал (так начинает обход — например, если
 * процесс упал между решением владельца и запуском). Решение берётся из строк, где оно хранится:
 * - запись, подтверждённая владельцем, — `owner_approval:<id>` (6.1); автозапись — `risk_low`;
 * - отмена события перенесённой записи — `owner_approval:<новый id>`, если перенос подтвердил
 *   владелец (`movedTo.confirmedBy`);
 * - иначе отмена — заранее выданное разрешение. Подтверждённая владельцем отмена в строке не
 *   хранится (у отменённой нет поля «кто отменил»), её `owner_approval` ставит только само решение.
 */
export function authorizationOf(
  booking: Pick<Booking, 'id' | 'confirmedBy'> & Partial<Pick<UnsyncedBooking, 'movedTo'>>,
  op: SyncOp,
): string {
  if (op === 'cancel') {
    return booking.movedTo?.confirmedBy === 'owner'
      ? `owner_approval:${booking.movedTo.id}`
      : 'standing_permission:booking.change';
  }
  return booking.confirmedBy === 'owner' ? `owner_approval:${booking.id}` : 'risk_low';
}

export const syncSubject = (bookingId: string, op: SyncOp) => `${bookingId}:${op}`;

function parseSubject(subject: string): { bookingId: string; op: SyncOp } | null {
  const [bookingId, op] = subject.split(':');
  if (!bookingId || !BOOKING_ID.test(bookingId) || (op !== 'create' && op !== 'cancel'))
    return null;
  return { bookingId, op };
}

export interface BookingSyncDeps {
  bookings: () => BookingStore | null;
  journal: () => DeliveryJournal | null;
  /** Подключение Google шаблонов (Календарь): токены и их обновление. */
  connections: IntegrationConnectionStore;
  google: () => GoogleTokenSource | null;
  /** Настройки агента-работника решения (календарь и часовой пояс). */
  settingsOf: (userId: string, solutionId: string) => Promise<WorkerSettings | null>;
  /** Уведомление владельцу о поломке (письмо и Telegram); одно на причину до перезапуска. */
  notify?: (userId: string, notice: BookingNotice) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

/** Копия записи в Google для владельца: записана, идёт (или ждёт повтора), не удалась. */
export type CalendarState = 'synced' | 'pending' | 'failed';

export type ResyncResult =
  'synced' | 'started' | 'retrying' | 'in_progress' | 'limit' | 'unavailable';

/** Временные сбои: повтор по паузам. */
const RETRYABLE: ReadonlySet<string> = new Set(['rate_limit', 'token_unavailable']);

export class BookingSync {
  private readonly pending = new Set<Promise<void>>();
  private readonly noticed = new Set<string>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: BookingSyncDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message) => console.warn(message));
  }

  /**
   * Сразу после записи, переноса или отмены — не дожидаясь обхода; ответ клиенту не ждёт.
   * `authorizedBy` — кто разрешил действие; по умолчанию — по строке (`authorizationOf`).
   */
  kick(booking: Booking, authorizedBy?: string): void {
    const run = this.syncBooking(booking, authorizedBy).catch((error: unknown) => {
      this.log(`[booking] запись ${booking.id} в Google не начата: ${errorCode(error)}`);
    });
    this.pending.add(run);
    void run.finally(() => this.pending.delete(run));
  }

  /** Тесты и остановка сервера: дождаться начатых синхронизаций. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /** Обход раз в минуту: незаписанные строки и шаги, которым пора продолжить. */
  async sweep(limit = 50): Promise<void> {
    const journal = this.deps.journal();
    const bookings = this.deps.bookings();
    if (!journal || !bookings) return;
    for (const booking of await bookings.unsynced(limit)) {
      await this.syncBooking(booking).catch((error: unknown) => {
        this.log(`[booking] запись ${booking.id} в Google не начата: ${errorCode(error)}`);
      });
    }
    for (const effect of await journal.due(this.now(), limit)) {
      await this.continue(journal, effect).catch((error: unknown) => {
        this.log(`[booking] шаг ${effect.executionId} не продолжен: ${errorCode(error)}`);
      });
    }
  }

  /** Состояние копии в Google для списка «Записи» (только записи с действием в Google). */
  async states(
    userId: string,
    bookings: readonly Booking[],
  ): Promise<Record<string, CalendarState>> {
    const journal = this.deps.journal();
    const result: Record<string, CalendarState> = {};
    const open = bookings.flatMap((booking) => {
      const op = syncOpOf(booking);
      if (!op) return [];
      if (booking.calendarSynced) {
        result[booking.id] = 'synced';
        return [];
      }
      return [{ booking, subject: syncSubject(booking.id, op) }];
    });
    const latest =
      journal && open.length > 0
        ? await journal.latestFor(
            userId,
            open.map((item) => item.subject),
          )
        : new Map();
    for (const { booking, subject } of open) {
      const effect: DeliveryEffect | undefined = latest.get(subject);
      result[booking.id] =
        effect?.status === 'failed' && isFinalFailure(effect) ? 'failed' : 'pending';
    }
    return result;
  }

  /**
   * Кнопка владельца «Записать в календарь»: копия не удалась окончательно (Google был отключён,
   * календарь удалён) — новый шаг того же исполнения; ещё не начиналась — начать.
   */
  async resync(booking: Booking): Promise<ResyncResult> {
    const journal = this.deps.journal();
    const op = syncOpOf(booking);
    if (!journal) return 'unavailable';
    if (!op || booking.calendarSynced) return 'synced';
    const latest = await journal.latest(booking.userId, syncSubject(booking.id, op));
    if (!latest) {
      await this.syncBooking(booking);
      return 'started';
    }
    if (latest.status === 'committed') {
      await this.settled(booking.id, booking.solutionId, op);
      return 'synced';
    }
    if (latest.status !== 'failed') return 'in_progress';
    let next: DeliveryEffect | null;
    if (!isFinalFailure(latest)) {
      next = await journal.retry(latest);
    } else {
      const stepKey = nextStepKey(latest.stepKey, BOOKING_SYNC);
      if (!stepKey) return 'limit';
      next = await journal.newStep(latest, stepKey);
    }
    if (!next) return 'in_progress';
    // Новая поломка после исправления — снова повод сказать владельцу.
    this.noticed.delete(`${booking.userId}:reconnect_required`);
    this.noticed.delete(`${booking.userId}:calendar_missing`);
    await this.run(journal, next);
    return 'retrying';
  }

  /** Начать действие для строки, если его ещё нет. */
  private async syncBooking(
    booking: Booking & Partial<Pick<UnsyncedBooking, 'movedTo'>>,
    authorizedBy?: string,
  ): Promise<void> {
    const journal = this.deps.journal();
    const op = syncOpOf(booking);
    if (!journal || !op || booking.calendarSynced) return;
    if (op === 'cancel') {
      // Вставка ещё идёт (или ждёт повтора): отмена — после неё.
      const insert = await journal.latest(booking.userId, syncSubject(booking.id, 'create'));
      if (
        insert &&
        insert.status !== 'committed' &&
        !(insert.status === 'failed' && isFinalFailure(insert))
      ) {
        return;
      }
    }
    const { effect } = await journal.start({
      userId: booking.userId,
      solutionId: booking.solutionId,
      leadId: booking.id,
      subject: syncSubject(booking.id, op),
      action: op === 'create' ? 'booking.create' : 'booking.change',
      authorizedBy: authorizedBy ?? authorizationOf(booking, op),
    });
    if (effect?.status === 'reserved') await this.run(journal, effect);
  }

  /** Шаг из обхода: аренда истекла, исход неизвестен или пора повторить. */
  private async continue(journal: DeliveryJournal, effect: DeliveryEffect): Promise<void> {
    if (effect.status === 'reserved') {
      const renewed = await journal.renewLease(effect);
      if (renewed) await this.run(journal, renewed);
      return;
    }
    if (effect.status === 'dispatched') {
      // Процесс умер во время запроса: исход неизвестен, сверяем.
      const unknown = await journal.markUnknown(effect);
      if (unknown) await this.reconcile(journal, unknown);
      return;
    }
    if (effect.status === 'unknown') {
      await this.reconcile(journal, effect);
      return;
    }
    if (effect.status === 'failed') {
      const again = await journal.retry(effect);
      if (again) await this.run(journal, again);
    }
  }

  private async target(effect: DeliveryEffect): Promise<
    | {
        ok: true;
        booking: Booking | null;
        op: SyncOp;
        calendarId: string;
        timeZone: string;
        connectionId: string;
      }
    | { ok: false; code: 'booking_missing' | 'calendar_missing' | 'reconnect_required' }
  > {
    const subject = parseSubject(effect.leadId);
    const bookings = this.deps.bookings();
    if (!subject || !bookings || !effect.solutionId) return { ok: false, code: 'booking_missing' };
    const booking = await bookings.get(effect.solutionId, subject.bookingId);
    const settings = await this.deps.settingsOf(effect.userId, effect.solutionId);
    if (!settings?.calendar?.id) return { ok: false, code: 'calendar_missing' };
    const connection = this.deps.connections.activeOf(effect.userId, 'google');
    if (!connection || connection.status !== 'connected' || !grantsOf(connection.scopes).calendar) {
      return { ok: false, code: 'reconnect_required' };
    }
    return {
      ok: true,
      booking,
      op: subject.op,
      calendarId: settings.calendar.id,
      timeZone: settings.timeZone,
      connectionId: connection.id,
    };
  }

  /** Шаг `reserved`: проверить, нужен ли он ещё, отправить в Google, записать исход. */
  private async run(journal: DeliveryJournal, effect: DeliveryEffect): Promise<void> {
    const target = await this.target(effect);
    if (!target.ok) {
      await journal.fail(effect, { code: target.code, retry: false });
      if (target.code !== 'booking_missing') await this.notice(effect.userId, target.code);
      return;
    }
    const { booking, op } = target;
    // Вставка для записи, которую уже отменили или удалили, не нужна: событие не создаётся.
    if (op === 'create' && booking?.status !== 'confirmed') {
      await journal.fail(effect, { code: 'superseded', retry: false });
      if (booking) this.kick(booking);
      return;
    }
    const google = this.deps.google();
    if (!google) {
      await journal.fail(effect, { code: 'token_unavailable', retry: true });
      return;
    }
    const dispatched = await journal.dispatch(effect);
    if (!dispatched) return;
    const bookingId = parseSubject(effect.leadId)!.bookingId;
    try {
      const result = await withGoogleToken<string>(
        this.deps,
        google,
        target.connectionId,
        (token) =>
          op === 'create'
            ? insertBookingEvent(
                token,
                target.calendarId,
                booking!,
                target.timeZone,
                this.fetchImpl,
              )
            : cancelBookingEvent(token, target.calendarId, bookingId, this.fetchImpl),
      );
      const committed = await journal.commit(dispatched, bookingId, { http: 200, code: result });
      if (committed) await this.settled(bookingId, effect.solutionId!, op);
    } catch (error) {
      await this.failed(journal, dispatched, error);
    }
  }

  /** Исход Google записан: строка совпадает с календарём (если её статус не сменился). */
  private async settled(bookingId: string, solutionId: string, op: SyncOp): Promise<void> {
    const bookings = this.deps.bookings();
    if (!bookings) return;
    const booking = await bookings.get(solutionId, bookingId);
    if (!booking) return;
    if (syncOpOf(booking) === op) {
      await bookings.markSynced(bookingId, booking.status);
    } else {
      // Запись отменили, пока шла вставка: теперь отмена события.
      this.kick(booking);
    }
  }

  private async failed(
    journal: DeliveryJournal,
    dispatched: DeliveryEffect,
    error: unknown,
  ): Promise<void> {
    if (error instanceof DeploymentError) {
      if (error.code === 'reconnect_required') {
        await journal.fail(dispatched, { code: 'reconnect_required', retry: false });
        await this.notice(dispatched.userId, 'reconnect_required');
        return;
      }
      // Токен не обновился (Google недоступен): запрос не уходил.
      await journal.fail(dispatched, { code: 'token_unavailable', retry: true });
      return;
    }
    const code = error instanceof GoogleApiError ? error.code : 'unavailable';
    if (code === 'unavailable') {
      // Обрыв, таймаут или 5xx: событие могло появиться — сверка по id.
      await journal.markUnknown(dispatched);
      return;
    }
    if (code === 'not_found') {
      await journal.fail(dispatched, { code: 'calendar_missing', retry: false });
      await this.notice(dispatched.userId, 'calendar_missing');
      return;
    }
    if (code === 'insufficient_scope' || code === 'unauthorized') {
      await journal.fail(dispatched, { code: 'reconnect_required', retry: false });
      await this.notice(dispatched.userId, 'reconnect_required');
      return;
    }
    await journal.fail(dispatched, { code, retry: RETRYABLE.has(code) });
  }

  /** Неясный исход: есть ли событие с id записи и в каком оно статусе. */
  private async reconcile(journal: DeliveryJournal, effect: DeliveryEffect): Promise<void> {
    const target = await this.target(effect);
    const google = this.deps.google();
    if (!target.ok || !google) return;
    const bookingId = parseSubject(effect.leadId)!.bookingId;
    let status: 'confirmed' | 'cancelled' | null;
    try {
      status = await withGoogleToken(this.deps, google, target.connectionId, (token) =>
        bookingEventStatus(token, target.calendarId, bookingId, this.fetchImpl),
      );
    } catch {
      return; // Сверка не удалась — следующий обход попробует снова.
    }
    const done = target.op === 'create' ? status !== null : status !== 'confirmed';
    if (done) {
      const committed = await journal.commit(
        effect,
        bookingId,
        { http: 200, code: 'reconciled' },
        'reconcile',
      );
      if (committed) await this.settled(bookingId, effect.solutionId!, target.op);
      return;
    }
    const failed = await journal.fail(effect, { code: 'no_status', retry: true }, 'reconcile');
    const again = failed ? await journal.retry(failed) : null;
    if (again) await this.run(journal, again);
  }

  private async notice(userId: string, notice: BookingNotice): Promise<void> {
    const key = `${userId}:${notice}`;
    if (this.noticed.has(key)) return;
    this.noticed.add(key);
    this.log(`[booking] поломка у аккаунта ${userId}: ${notice}`);
    await this.deps.notify?.(userId, notice).catch((error: unknown) => {
      this.log(`[booking] уведомление владельцу ${userId} не отправлено: ${errorCode(error)}`);
    });
  }
}

/** Ошибка для лога: только имя и код, без текста (в нём могли бы быть данные). */
function errorCode(error: unknown): string {
  if (error instanceof GoogleApiError || error instanceof DeploymentError) return error.code;
  return error instanceof Error ? error.name : 'error';
}
