/**
 * Поддельный Dodo для тестов (решение владельца 17.12.2026: аккаунта Dodo пока нет). `fetch`,
 * который отвечает как API Dodo (ссылки на оплату, кабинет клиента, отмена подписки), и вебхуки, подписанные
 * тестовым секретом так же, как подписывает Dodo. В сеть не ходит.
 */

import { signWebhook } from './signature.js';

export const FAKE_DODO_SECRET = `whsec_${Buffer.from('ketner-fake-dodo-secret-32-bytes!').toString('base64')}`;
export const FAKE_DODO_BASE = 'https://fake-dodo.test';

export interface FakeDodoCall {
  method: string;
  path: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

export interface FakeDodo {
  fetch: typeof fetch;
  calls: FakeDodoCall[];
  /** Следующий ответ API — ошибка с этим кодом. */
  failNext: (status: number) => void;
  /** Тело и заголовки вебхука, подписанные секретом. */
  webhook: (
    eventId: string,
    type: string,
    data: Record<string, unknown>,
    options?: { timestamp?: Date; signedAt?: Date; secret?: string },
  ) => { rawBody: Buffer; headers: Record<string, string> };
}

export function createFakeDodo(secret: string = FAKE_DODO_SECRET): FakeDodo {
  const calls: FakeDodoCall[] = [];
  let fail: number | null = null;
  let sessions = 0;
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.origin !== FAKE_DODO_BASE)
      throw new Error(`поддельный Dodo: чужой адрес ${url.origin}`);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      authorization: headers.get('authorization'),
      body,
    });
    if (fail !== null) {
      const status = fail;
      fail = null;
      return reply(status, { message: 'ошибка (тест)' });
    }
    if (init?.method === 'POST' && url.pathname === '/checkouts') {
      sessions += 1;
      const sessionId = `cks_fake${sessions}`;
      return reply(200, {
        session_id: sessionId,
        checkout_url: `https://test.checkout.dodopayments.com/session/${sessionId}`,
      });
    }
    const portal = /^\/customers\/([^/]+)\/customer-portal\/session$/.exec(url.pathname);
    if (init?.method === 'POST' && portal) {
      return reply(200, { link: `https://test.customer.dodopayments.com/portal/${portal[1]}` });
    }
    const subscription = /^\/subscriptions\/([^/]+)$/.exec(url.pathname);
    if (init?.method === 'PATCH' && subscription) {
      return reply(200, { subscription_id: subscription[1], status: body.status ?? 'active' });
    }
    return reply(404, { message: 'not found' });
  }) as typeof fetch;

  return {
    fetch: fakeFetch,
    calls,
    failNext: (status) => {
      fail = status;
    },
    webhook: (eventId, type, data, options = {}) => {
      const timestamp = options.timestamp ?? new Date();
      const signedAt = Math.floor((options.signedAt ?? new Date()).getTime() / 1000);
      const rawBody = Buffer.from(
        JSON.stringify({
          business_id: 'bus_fake',
          type,
          timestamp: timestamp.toISOString(),
          data,
        }),
      );
      return {
        rawBody,
        headers: {
          'content-type': 'application/json',
          'webhook-id': eventId,
          'webhook-timestamp': String(signedAt),
          'webhook-signature': signWebhook(options.secret ?? secret, eventId, signedAt, rawBody),
        },
      };
    },
  };
}

/** Данные подписки в событии Dodo (как в документации), с почтой и именем — их сервер не берёт. */
export function fakeSubscriptionData(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    subscription_id: 'sub_fake1',
    status: 'active',
    product_id: 'pdt_growth',
    customer: { customer_id: 'cus_fake1', email: 'buyer@example.com', name: 'Покупатель' },
    next_billing_date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    metadata: { ketner_user_id: 'u-buyer', ketner_tier: 'growth' },
    ...over,
  };
}
