/**
 * Адаптер Dodo Payments (docs/PAYMENTS_CORE.md, раздел 3). Свой код на `fetch` и `node:crypto`,
 * без SDK: два HTTP-вызова и проверка подписи.
 *
 * - Ссылка на оплату: `POST /checkouts` → `session_id`, `checkout_url`.
 * - Кабинет клиента: `POST /customers/{id}/customer-portal/session` → `link` (как
 *   `customers.customerPortal.create` в SDK; путь — проверить в песочнице, раздел 11).
 * - Отмена подписки (удаление аккаунта): `PATCH /subscriptions/{id}` с `{status: 'cancelled'}` —
 *   сразу, не в конце периода (как `subscriptions.update` в SDK; проверить в песочнице, раздел 11).
 * - Вебхук: тело `{type, timestamp, data}`; у подписки в `data` — `subscription_id`, `status`,
 *   `product_id`, `customer.customer_id`, `next_billing_date`, `metadata`; у платежа —
 *   `subscription_id`, `customer`, `metadata`. Почта и имя покупателя из события не берутся.
 *
 * Ключ — только в заголовке `Authorization`; в ошибки и журнал не попадает.
 */

import { isSubscriptionStatus } from './store.js';
import { verifyWebhook } from './signature.js';
import {
  ProviderError,
  type CheckoutInput,
  type PaymentProvider,
  type ProviderEvent,
  type WebhookParse,
} from './provider.js';

export interface DodoProviderOptions {
  baseUrl: string;
  apiKey: string;
  webhookSecret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const METADATA_KEY = /^ketner_[a-z_]{1,32}$/;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
const id = (value: unknown): string | null =>
  typeof value === 'string' && ID.test(value) ? value : null;
const date = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/** Только наши ключи `ketner_*` со строковыми значениями до 128 символов. */
function metadataOf(value: unknown): Record<string, string> {
  const source = obj(value) ?? {};
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(source)) {
    if (METADATA_KEY.test(key) && typeof item === 'string' && item.length <= 128) {
      result[key] = item;
    }
  }
  return result;
}

/** Разбор тела вебхука Dodo в событие; null — не похоже на событие. */
export function parseDodoEvent(
  eventId: string,
  timestampSec: number,
  body: unknown,
): ProviderEvent | null {
  const root = obj(body);
  if (!root || typeof root.type !== 'string' || !/^[a-z_.]{1,64}$/.test(root.type)) return null;
  const data = obj(root.data) ?? {};
  const customer = obj(data.customer);
  const status = data.status;
  const isSubscription = root.type.startsWith('subscription.');
  return {
    eventId,
    type: root.type,
    occurredAt: date(root.timestamp) ?? new Date(timestampSec * 1000).toISOString(),
    subscriptionId: id(data.subscription_id),
    // Статус платежа (`succeeded`, `failed`) — не статус подписки.
    status: isSubscription && isSubscriptionStatus(status) ? status : null,
    customerId: id(customer?.customer_id) ?? id(data.customer_id),
    productId: id(data.product_id),
    nextBillingAt: date(data.next_billing_date),
    metadata: metadataOf(data.metadata),
  };
}

export class DodoProvider implements PaymentProvider {
  readonly name = 'dodo' as const;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: DodoProviderOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async post(
    path: string,
    body: unknown,
    method: 'POST' | 'PATCH' = 'POST',
  ): Promise<Json> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.options.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch {
      throw new ProviderError('Dodo не ответил', null);
    }
    if (!response.ok) throw new ProviderError(`Dodo ответил ${response.status}`, response.status);
    const json = obj(await response.json().catch(() => null));
    if (!json) throw new ProviderError('Dodo вернул не JSON', response.status);
    return json;
  }

  async createCheckout(input: CheckoutInput): Promise<{ sessionId: string; url: string }> {
    const json = await this.post('/checkouts', {
      product_cart: [{ product_id: input.productId, quantity: 1 }],
      customer: { email: input.email },
      return_url: input.returnUrl,
      billing_currency: 'USD',
      metadata: { ketner_user_id: input.userId, ketner_tier: input.tier },
    });
    const sessionId = id(json.session_id);
    const url = typeof json.checkout_url === 'string' ? json.checkout_url : '';
    if (!sessionId || !url.startsWith('https://')) {
      throw new ProviderError('Dodo вернул ссылку не того вида', null);
    }
    return { sessionId, url };
  }

  async portalLink(customerId: string): Promise<string> {
    if (!ID.test(customerId)) throw new ProviderError('неверный id клиента', null);
    const json = await this.post(`/customers/${customerId}/customer-portal/session`, {});
    const link = typeof json.link === 'string' ? json.link : '';
    if (!link.startsWith('https://'))
      throw new ProviderError('Dodo вернул ссылку не того вида', null);
    return link;
  }

  async cancelSubscription(subscriptionId: string): Promise<void> {
    if (!ID.test(subscriptionId)) throw new ProviderError('неверный id подписки', null);
    await this.post(`/subscriptions/${subscriptionId}`, { status: 'cancelled' }, 'PATCH');
  }

  parseWebhook(
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
    nowMs: number = Date.now(),
  ): WebhookParse {
    const signed = verifyWebhook(this.options.webhookSecret, rawBody, headers, nowMs);
    if (!signed) return { kind: 'invalid_signature' };
    let body: unknown;
    try {
      body = JSON.parse(rawBody!.toString('utf8'));
    } catch {
      return { kind: 'malformed' };
    }
    const event = parseDodoEvent(signed.id, signed.timestamp, body);
    return event ? { kind: 'event', event } : { kind: 'malformed' };
  }
}
