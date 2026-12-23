/**
 * Напоминание клиенту накануне визита (docs/AGENT_WORKER_V1.md, раздел 8).
 *
 * - **Когда.** `remind_at` считается, когда запись становится подтверждённой (сама, решением
 *   владельца, перенос): накануне визита в `reminders.hour` по времени бизнеса. Момент уже прошёл —
 *   `skipped_late`; напоминания выключены — `none`. Перенос — новая строка со своим сроком, отмена
 *   снимает напоминание (store.ts).
 * - **Кто отправляет.** Минутный обход: строки `scheduled` с наступившим `remind_at`. Каждая отправка
 *   — исполнение журнала `booking:<id>:remind` (`booking.reminder`,
 *   `standing_permission:booking.reminder`): второй процесс то же исполнение не начнёт.
 * - **Не больше одного раза.** Сообщение в мессенджер нельзя проверить и нельзя забрать, поэтому
 *   повторов нет: обрыв или падение процесса во время отправки — `failed` (исход неизвестен), а не
 *   вторая попытка.
 * - **Канал.** Telegram — отправка (заблокировал бота — `failed`); WhatsApp — только в окне 24 часа
 *   (`skipped_window`) и если клиент не написал «стоп»; личный Telegram владельца — сам агент только
 *   в режиме «Сам» и в окне 24 часа, иначе готовый текст получает владелец (`owner_sends` →
 *   `skipped_window`; docs/PRODUCT_V2.md, 1.5); сайт и удалённый разговор —
 *   `skipped_no_channel`. Отправленное напоминание остаётся строкой в разговоре: ответ клиента
 *   («перенесите») модель понимает в контексте.
 * - **Перед отправкой проверяется заново:** запись подтверждена, до начала больше часа, напоминания
 *   включены (выключил владелец — `none`), пилот.
 */

import {
  type DeliveryEffect,
  type DeliveryJournal,
  type DeliveryShape,
} from '../../google/delivery-journal.js';
import type { Language } from '../../types.js';
import { reminderText } from './notices.js';
import type { WorkerSettings } from './settings.js';
import type { Booking, BookingStore } from './store.js';
import { addDays, fromWallTime, wallTime } from './time.js';

const HOUR = 3_600_000;

export const REMINDER_ACTION = 'booking.reminder';
export const REMINDER_AUTHORIZATION = 'standing_permission:booking.reminder';

/** Журнал напоминаний: свой экземпляр, видит только шаги `booking.reminder`; сверки нет. */
export const BOOKING_REMIND: DeliveryShape = {
  action: REMINDER_ACTION,
  step: 'reminder_send',
  executionPrefix: 'booking:',
  idempotencyPrefix: 'booking:',
  noReconcile: [REMINDER_ACTION],
  execution: { kind: 'booking', triggerKind: 'booking_event', refPrefix: 'booking:' },
};

export const remindSubject = (bookingId: string) => `${bookingId}:remind`;

export type ReminderStatus =
  | 'none'
  | 'scheduled'
  | 'sent'
  | 'skipped_late'
  | 'skipped_no_channel'
  | 'skipped_window'
  | 'failed';

/** Настройка напоминаний решения: включены ли, час накануне и пояс бизнеса. */
export interface ReminderRule {
  enabled: boolean;
  hour: number;
  timeZone: string;
}

export const reminderRuleOf = (
  settings: Pick<WorkerSettings, 'reminders' | 'timeZone'> | null,
): ReminderRule | null =>
  settings ? { ...settings.reminders, timeZone: settings.timeZone } : null;

/** Позже этого (до начала меньше часа) напоминание уже не отправляется. */
export const REMINDER_CUTOFF_MS = HOUR;

export type ReminderPlan =
  { status: 'scheduled'; at: number } | { status: 'none' } | { status: 'skipped_late' };

/**
 * Срок напоминания для записи, подтверждённой сейчас: накануне визита в `hour` по времени бизнеса.
 * Момент уже прошёл или до визита меньше часа — `skipped_late`.
 */
export function reminderPlan(
  startsAt: number,
  rule: ReminderRule | null,
  now: number,
): ReminderPlan {
  if (!rule?.enabled) return { status: 'none' };
  const day = addDays(wallTime(startsAt, rule.timeZone), -1);
  // Час 9–20: перевод стрелок (ночью) его не задевает; несуществующее время — без напоминания.
  const at = fromWallTime({ ...day, hour: rule.hour, minute: 0 }, rule.timeZone);
  if (at === null || at <= now || startsAt - now <= REMINDER_CUTOFF_MS) {
    return { status: 'skipped_late' };
  }
  return { status: 'scheduled', at };
}

/**
 * Итог отправки клиенту → статус напоминания. `web` и `no_conversation` — каналов нет; `stopped` —
 * клиент написал «стоп» (писать ему нельзя); `owner_sends` — личный чат, готовый текст у владельца;
 * `ignored` — личный чат исключён; `blocked` и сбои — `failed`.
 */
export function reminderStatusOf(delivery: string): ReminderStatus {
  if (delivery === 'sent') return 'sent';
  if (delivery === 'outside_window' || delivery === 'owner_sends') return 'skipped_window';
  if (delivery === 'late') return 'skipped_late';
  if (delivery === 'not_needed') return 'none';
  if (['web', 'no_channel', 'no_conversation', 'stopped', 'ignored'].includes(delivery)) {
    return 'skipped_no_channel';
  }
  return 'failed';
}

export interface ReminderDeps {
  bookings: () => BookingStore | null;
  journal: () => DeliveryJournal | null;
  /** Настройки агента-работника и язык бота; null — решения или настроек нет. */
  contextOf: (booking: Booking) => Promise<{ settings: WorkerSettings; language: Language } | null>;
  /** Пилот агента-работника для аккаунта. */
  enabledFor: (userId: string) => boolean;
  /**
   * Отправить клиенту в мессенджер; при `sent` — строка в разговоре. Сайт — `web`, разговор удалён —
   * `no_conversation`. Исключение — исход неизвестен.
   */
  send: (booking: Booking, text: string) => Promise<string>;
  now: () => number;
  log: (message: string) => void;
}

export class BookingReminders {
  constructor(private readonly deps: ReminderDeps) {}

  /** Обход раз в минуту: прерванные отправки и напоминания, срок которых наступил. */
  async sweep(limit = 50): Promise<void> {
    const journal = this.deps.journal();
    const bookings = this.deps.bookings();
    if (!journal || !bookings) return;
    for (const effect of await journal.due(this.deps.now(), limit)) {
      await this.resume(journal, effect).catch((error: unknown) => {
        this.deps.log(`[booking] напоминание ${effect.executionId} не продолжено: ${code(error)}`);
      });
    }
    for (const booking of await bookings.dueReminders(this.deps.now(), limit)) {
      await this.remind(journal, booking).catch((error: unknown) => {
        this.deps.log(`[booking] напоминание по ${booking.id} не отправлено: ${code(error)}`);
      });
    }
  }

  /** Прерванный шаг: до отправки — ещё раз; во время отправки — исход неизвестен, без повтора. */
  private async resume(journal: DeliveryJournal, effect: DeliveryEffect): Promise<void> {
    const bookingId = bookingIdOf(effect);
    if (!bookingId || !effect.solutionId) return;
    if (effect.status === 'reserved') {
      const renewed = await journal.renewLease(effect);
      if (renewed) await this.run(journal, renewed, effect.solutionId, bookingId);
      return;
    }
    if (effect.status === 'dispatched') {
      const unknown = await journal.markUnknown(effect);
      if (unknown) await this.settle(bookingId, 'failed', 'исход неизвестен');
    }
  }

  private async remind(journal: DeliveryJournal, booking: Booking): Promise<void> {
    const skip = await this.precheck(booking);
    if (skip) {
      await this.settle(booking.id, reminderStatusOf(skip), skip);
      return;
    }
    const { created, effect } = await journal.start({
      userId: booking.userId,
      solutionId: booking.solutionId,
      leadId: booking.id,
      subject: remindSubject(booking.id),
      action: REMINDER_ACTION,
      authorizedBy: REMINDER_AUTHORIZATION,
    });
    if (!effect) return;
    if (created && effect.status === 'reserved') {
      await this.run(journal, effect, booking.solutionId, booking.id);
      return;
    }
    // Исполнение уже было (процесс упал до отметки в строке): итог — по журналу.
    if (effect.status === 'committed') await this.settle(booking.id, 'sent', 'sent');
    else if (effect.status === 'unknown') await this.settle(booking.id, 'failed', 'unknown');
    else if (effect.status === 'failed') {
      const reason = effect.resultMeta.code ?? 'failed';
      await this.settle(booking.id, reminderStatusOf(reason), reason);
    }
  }

  /** Почему напоминание не нужно или некуда отправить; null — отправлять. */
  private async precheck(booking: Booking): Promise<string | null> {
    if (booking.status !== 'confirmed') return 'not_needed';
    if (!this.deps.enabledFor(booking.userId)) return 'not_needed';
    if (Date.parse(booking.startsAt) - this.deps.now() <= REMINDER_CUTOFF_MS) return 'late';
    const context = await this.deps.contextOf(booking);
    if (!context?.settings.reminders.enabled) return 'not_needed';
    if (!booking.conversationId) return 'no_conversation';
    if (booking.channel === 'web') return 'web';
    return null;
  }

  /** Шаг `reserved`: проверить ещё раз, отправить, записать исход. Повторов нет. */
  private async run(
    journal: DeliveryJournal,
    effect: DeliveryEffect,
    solutionId: string,
    bookingId: string,
  ): Promise<void> {
    const booking = (await this.deps.bookings()?.get(solutionId, bookingId)) ?? null;
    const skip = booking ? await this.precheck(booking) : 'not_needed';
    if (!booking || skip) {
      const reason = skip ?? 'not_needed';
      await journal.fail(effect, { code: reason, retry: false });
      await this.settle(bookingId, reminderStatusOf(reason), reason);
      return;
    }
    const context = await this.deps.contextOf(booking);
    if (!context) {
      await journal.fail(effect, { code: 'not_needed', retry: false });
      await this.settle(booking.id, 'none', 'not_needed');
      return;
    }
    const dispatched = await journal.dispatch(effect);
    if (!dispatched) return;
    let delivery: string;
    try {
      const result = await this.deps.send(
        booking,
        reminderText(booking, context.settings.timeZone, context.language, this.deps.now()),
      );
      // В журнал и лог — только код вида `outside_window`, не текст ошибки канала.
      delivery = /^[a-z_]{1,40}$/.test(result) ? result : 'error';
    } catch (error) {
      await journal.markUnknown(dispatched);
      await this.settle(booking.id, 'failed', code(error));
      return;
    }
    if (delivery === 'sent') {
      await journal.commit(dispatched, booking.id, { code: 'sent' });
    } else {
      await journal.fail(dispatched, { code: delivery, retry: false });
    }
    await this.settle(booking.id, reminderStatusOf(delivery), delivery);
  }

  private async settle(bookingId: string, status: ReminderStatus, reason: string): Promise<void> {
    const changed = await this.deps.bookings()?.settleReminder(bookingId, status);
    if (changed) this.deps.log(`[booking] напоминание по ${bookingId}: ${status} (${reason})`);
  }
}

function bookingIdOf(effect: DeliveryEffect): string | null {
  const match = /^(bk[0-9a-v]{24}):remind$/.exec(effect.leadId);
  return match ? match[1] : null;
}

function code(error: unknown): string {
  const value = (error as { code?: unknown } | null)?.code;
  return typeof value === 'string' && /^[a-z_]{1,40}$/.test(value) ? value : 'error';
}
