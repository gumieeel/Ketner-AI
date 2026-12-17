/**
 * Переключатель оплаты и сроки (docs/PAYMENTS_CORE.md, раздел 2). Читается из окружения при каждом
 * вызове: так тесты и «Состояние» видят то же, что сервер. Неизвестное значение — `off`.
 *
 * Шаг 1 (миграция 0025) читает только режим, льготный период и срок хранения журнала. Ключи Dodo,
 * продукты и список песочницы — шаг 2 (адаптер).
 */

export const PAYMENTS_MODES = ['off', 'sandbox', 'live'] as const;
export type PaymentsMode = (typeof PAYMENTS_MODES)[number];

/** Режим подписки у провайдера: из песочницы или боевой. */
export type ProviderMode = 'test' | 'live';

type Env = Record<string, string | undefined>;

export function paymentsMode(env: Env = process.env): PaymentsMode {
  const value = (env.PAYMENTS ?? '').trim().toLowerCase();
  return (PAYMENTS_MODES as readonly string[]).includes(value) ? (value as PaymentsMode) : 'off';
}

export const DEFAULT_GRACE_DAYS = 7;

/** Льготный период после неудачного платежа, дни (решение владельца 17.12.2026: 7). */
export function paymentsGraceDays(env: Env = process.env): number {
  const raw = (env.PAYMENTS_GRACE_DAYS ?? '').trim();
  if (!/^\d{1,2}$/.test(raw)) return DEFAULT_GRACE_DAYS;
  const days = Number(raw);
  return days >= 1 && days <= 30 ? days : DEFAULT_GRACE_DAYS;
}

/**
 * Сколько дней хранить журнал вебхуков (`payment_events`). Срок подтвердит бухгалтер после
 * регистрации бизнеса (решение владельца 17.12.2026), поэтому по умолчанию — `null`: не удалять.
 * Меньше года не принимаем: это журнал денег, случайный «30» не должен его стереть.
 */
export function paymentEventsRetentionDays(env: Env = process.env): number | null {
  const raw = (env.PAYMENT_EVENTS_RETENTION_DAYS ?? '').trim();
  if (!/^\d{1,5}$/.test(raw)) return null;
  const days = Number(raw);
  return days >= 365 ? days : null;
}
