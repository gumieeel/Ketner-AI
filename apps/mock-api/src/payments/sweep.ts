/**
 * Обход оплаты раз в час (docs/PAYMENTS_CORE.md, разделы 4–6):
 *
 * - **За 2 дня до конца льготного периода** — напоминание владельцу (`grace_ending`).
 * - **Льготный период кончился** — «Тариф отключён» (`grace_ended`), в первые 7 дней после конца:
 *   сервер лежал неделю — задним числом не пишем. Доступ отнимает не обход, а `grantsAccess` —
 *   в момент `grace_until`; обход только сообщает.
 * - **Срок хранения журнала** — события старше `PAYMENT_EVENTS_RETENTION_DAYS` удаляются; не задан —
 *   журнал хранится (срок подтвердит бухгалтер).
 *
 * Письма — с отметкой `pay-mail:<подписка>:<конец льготного периода>:<вид>`: новый льготный период —
 * новые письма, повторный обход и второй процесс — без повтора.
 */

import { paymentEventsRetentionDays, paymentsMode, type PaymentsMode } from './config.js';
import { sendPaymentMail, type PaymentMailDeps } from './emails.js';
import type { PaymentSubscriptions } from './subscriptions.js';

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/** За сколько суток до конца льготного периода напоминать. */
export const GRACE_REMIND_DAYS = 2;
/** Сколько суток после конца ещё сообщать «тариф отключён». */
const ENDED_NOTICE_DAYS = 7;
const GRACE: ReadonlySet<string> = new Set(['past_due', 'on_hold']);

export interface PaymentSweepDeps {
  subscriptions: PaymentSubscriptions;
  /** Письма; null — без писем (только срок журнала). */
  mail: PaymentMailDeps | null;
  retentionDays?: () => number | null;
  mode?: () => PaymentsMode;
  now?: () => number;
  log?: (message: string) => void;
}

export interface PaymentSweepResult {
  reminders: number;
  ended: number;
  failed: number;
  purged: number;
}

export async function sweepPayments(deps: PaymentSweepDeps): Promise<PaymentSweepResult> {
  const now = (deps.now ?? Date.now)();
  const mode = (deps.mode ?? paymentsMode)();
  const log = deps.log ?? ((message: string) => console.warn(message));
  const result: PaymentSweepResult = { reminders: 0, ended: 0, failed: 0, purged: 0 };
  if (deps.mail) {
    for (const sub of deps.subscriptions.all()) {
      if (!GRACE.has(sub.status) || !sub.graceUntil) continue;
      // Тестовые подписки вне песочницы тариф не дают — и писем по ним нет.
      if (sub.mode === 'test' && mode !== 'sandbox') continue;
      const end = Date.parse(sub.graceUntil);
      if (!Number.isFinite(end)) continue;
      const left = end - now;
      let kind: 'grace_ending' | 'grace_ended';
      if (left > 0 && left <= GRACE_REMIND_DAYS * DAY_MS) kind = 'grace_ending';
      else if (left <= 0 && -left < ENDED_NOTICE_DAYS * DAY_MS) kind = 'grace_ended';
      else continue;
      const sent = await sendPaymentMail(deps.mail, {
        ref: `${sub.id}:${sub.graceUntil}`,
        kind,
        sub,
        until: sub.graceUntil,
      });
      if (sent === 'sent') result[kind === 'grace_ending' ? 'reminders' : 'ended'] += 1;
      if (sent === 'failed') result.failed += 1;
    }
  }
  const days = (deps.retentionDays ?? paymentEventsRetentionDays)();
  const store = deps.subscriptions.current;
  if (days !== null && store.durable) {
    result.purged = await store.purgeEventsBefore(new Date(now - days * DAY_MS).toISOString());
  }
  if (result.reminders || result.ended || result.failed || result.purged) {
    log(
      `[payments] обход: напоминаний ${result.reminders}, «отключён» ${result.ended}, не отправлено ${result.failed}, событий журнала удалено ${result.purged}`,
    );
  }
  return result;
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Обход раз в час, первый — через 2 минуты после запуска; второй вызов ничего не делает. */
export function startPaymentSweep(deps: PaymentSweepDeps, intervalMs = HOUR_MS): void {
  if (sweepTimer) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await sweepPayments(deps);
    } catch (error) {
      console.warn(
        `[payments] обход не прошёл: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      running = false;
    }
  };
  sweepTimer = setInterval(() => void tick(), intervalMs);
  sweepTimer.unref();
  setTimeout(() => void tick(), 2 * 60_000).unref();
}
