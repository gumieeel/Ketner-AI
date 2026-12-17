/**
 * Провайдер оплаты (docs/PAYMENTS_CORE.md, раздел 3). Остальной сервер знает только этот
 * интерфейс; Dodo — payments/dodo.ts, подделка для тестов — payments/fake-dodo.ts.
 */

import type { TierId } from '../services/tiers.js';
import type { SubscriptionStatus } from './store.js';

/** Событие вебхука после проверки подписи; только нужные поля, без почты и имени покупателя. */
export interface ProviderEvent {
  /** `webhook-id` — ключ идемпотентности. */
  eventId: string;
  type: string;
  /** Время события у провайдера (ISO) — порядок применения. */
  occurredAt: string;
  /** null — событие не про подписку. */
  subscriptionId: string | null;
  /** Статус подписки из события; null — в событии его нет (например, `payment.failed`). */
  status: SubscriptionStatus | null;
  customerId: string | null;
  productId: string | null;
  /** До какого момента оплачено (ISO). */
  nextBillingAt: string | null;
  /** Метаданные, которые сервер передал в ссылку на оплату (`ketner_user_id`, `ketner_tier`). */
  metadata: Record<string, string>;
}

export type WebhookParse =
  | { kind: 'event'; event: ProviderEvent }
  /** Подписи нет, она неверна или событие вне окна 5 минут. */
  | { kind: 'invalid_signature' }
  /** Подпись верна, а тело не разобрать. */
  | { kind: 'malformed' };

export interface CheckoutInput {
  userId: string;
  email: string;
  tier: TierId;
  productId: string;
  returnUrl: string;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

export interface PaymentProvider {
  readonly name: 'dodo';
  /** Ссылка на оплату подписки. */
  createCheckout(input: CheckoutInput): Promise<{ sessionId: string; url: string }>;
  /** Подпись и разбор вебхука. */
  parseWebhook(
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
    nowMs?: number,
  ): WebhookParse;
  /** Ссылка в кабинет клиента провайдера: карта, отмена. */
  portalLink(customerId: string): Promise<string>;
  /** Отменить подписку сразу (удаление аккаунта): дальше списаний нет. */
  cancelSubscription(subscriptionId: string): Promise<void>;
}
