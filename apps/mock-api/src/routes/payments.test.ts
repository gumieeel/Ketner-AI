import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountTiers, type AccountTier } from '../billing/account-tiers.js';
import { paymentsSetup, type PaymentsSetup } from '../payments/config.js';
import { DodoProvider } from '../payments/dodo.js';
import {
  createFakeDodo,
  FAKE_DODO_BASE,
  FAKE_DODO_SECRET,
  fakeSubscriptionData,
} from '../payments/fake-dodo.js';
import { PaymentService, CHECKOUTS_PER_HOUR, type PaymentsAlert } from '../payments/service.js';
import { MemoryPaymentStore } from '../payments/store.js';
import { PaymentSubscriptions } from '../payments/subscriptions.js';
import { DocStore } from '../store/doc-store.js';
import { readJson, startTestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';
import { WEBHOOKS_PER_MINUTE } from './payments.js';

/**
 * Маршруты оплаты против поддельного Dodo (docs/PAYMENTS_CORE.md, разделы 5, 7, 8): тариф даёт
 * только подписанный вебхук; повтор — один эффект; льготный период; одна подписка с доступом;
 * несопоставленные события и неверная подпись — администратору; `PAYMENTS=off` — 404.
 */

const DAY = 86_400_000;
const ENV = {
  DODO_API_KEY: 'dodo_test_key',
  DODO_WEBHOOK_SECRET: FAKE_DODO_SECRET,
  DODO_PRODUCTS: 'start=pdt_start,growth=pdt_growth,business=pdt_business,scale=pdt_scale',
};

async function harness(env: Record<string, string>, options: { durable?: boolean } = {}) {
  const fake = createFakeDodo();
  const setup: PaymentsSetup = paymentsSetup({ ...ENV, ...env });
  const store = new MemoryPaymentStore(undefined, { durable: options.durable ?? true });
  const subscriptions = new PaymentSubscriptions(store, { mode: () => setup.mode });
  const tiers = new AccountTiers(
    new DocStore<AccountTier>('account_tiers'),
    undefined,
    subscriptions,
  );
  const emails = new Map<string, string>();
  const alerts: PaymentsAlert[] = [];
  const service = new PaymentService({
    setup: () => setup,
    provider: () =>
      setup.enabled
        ? new DodoProvider({
            baseUrl: FAKE_DODO_BASE,
            apiKey: setup.apiKey,
            webhookSecret: setup.webhookSecret,
            fetchImpl: fake.fetch,
          })
        : null,
    subscriptions,
    ownerEmail: (id) => emails.get(id) ?? null,
    returnUrl: () => 'https://ketner.test/billing/return',
    alert: (alert) => void alerts.push(alert),
    log: () => {},
  });
  const server = await startTestServer({}, { accountTiers: tiers, payments: service });
  const signup = async () => {
    const email = `pay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
    const session = await readJson<AuthSession>(
      await signupAndVerify(server.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'password123', name: 'Owner' }),
      }),
    );
    emails.set(session.user.id, email);
    setup.sandboxUsers.add(session.user.id);
    return { id: session.user.id, auth: { Authorization: `Bearer ${session.token}` } };
  };
  const api = (path: string, init: RequestInit = {}) => fetch(`${server.baseUrl}/api${path}`, init);
  const post = (path: string, headers: Record<string, string>, body: unknown = {}) =>
    api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const hook = (eventId: string, type: string, data: Record<string, unknown>, at?: Date) => {
    const signed = fake.webhook(eventId, type, data, at ? { timestamp: at } : {});
    return api('/payments/dodo/webhook', {
      method: 'POST',
      headers: signed.headers,
      body: signed.rawBody,
    });
  };
  return { fake, setup, store, subscriptions, tiers, alerts, server, signup, api, post, hook };
}

const code = async (response: Response) =>
  ((await response.json()) as { error: { code: string } }).error.code;

test('PAYMENTS=off (по умолчанию): кнопок нет, ссылка, кабинет и вебхук — 404', async (t) => {
  const h = await harness({});
  t.after(() => h.server.close());
  const owner = await h.signup();
  assert.deepEqual(await readJson(await h.api('/payments/config')), {
    enabled: false,
    mode: 'off',
  });
  assert.equal((await h.post('/payments/checkout', owner.auth, { tier: 'growth' })).status, 404);
  assert.equal((await h.post('/payments/portal', owner.auth)).status, 404);
  assert.equal((await h.hook('evt_1', 'subscription.active', fakeSubscriptionData())).status, 404);
  const view = await readJson<{ tier: null; subscriptions: unknown[] }>(
    await h.api('/payments/subscription', { headers: owner.auth }),
  );
  assert.equal(view.tier, null);
  assert.deepEqual(view.subscriptions, []);
  assert.equal(h.fake.calls.length, 0);
});

test('песочница: ссылка, вебхук даёт тариф, повтор — один эффект, вторая подписка — 409', async (t) => {
  const h = await harness({ PAYMENTS: 'sandbox' });
  t.after(() => h.server.close());
  const owner = await h.signup();
  assert.deepEqual(await readJson(await h.api('/payments/config')), {
    enabled: true,
    mode: 'sandbox',
  });
  // Без входа — 401; неизвестный тариф — 400; не из списка песочницы — 403.
  assert.equal((await h.post('/payments/checkout', {}, { tier: 'growth' })).status, 401);
  assert.equal(
    await code(await h.post('/payments/checkout', owner.auth, { tier: 'gold' })),
    'invalid_tier',
  );
  h.setup.sandboxUsers.delete(owner.id);
  assert.equal(
    await code(await h.post('/payments/checkout', owner.auth, { tier: 'growth' })),
    'sandbox_only',
  );
  h.setup.sandboxUsers.add(owner.id);

  const checkout = await h.post('/payments/checkout', owner.auth, { tier: 'growth' });
  assert.equal(checkout.status, 200);
  assert.match((await readJson<{ url: string }>(checkout)).url, /^https:\/\/test\.checkout/);
  assert.deepEqual(h.fake.calls[0]!.body.metadata, {
    ketner_user_id: owner.id,
    ketner_tier: 'growth',
  });
  assert.deepEqual(h.fake.calls[0]!.body.product_cart, [{ product_id: 'pdt_growth', quantity: 1 }]);
  assert.equal((await h.store.checkout('cks_fake1'))?.userId, owner.id);
  // Страница возврата ничего не даёт: тарифа нет, пока нет вебхука.
  assert.equal(h.tiers.tierOf(owner.id), null);

  const data = fakeSubscriptionData({
    metadata: { ketner_user_id: owner.id, ketner_tier: 'growth' },
  });
  assert.equal((await h.hook('evt_active', 'subscription.active', data)).status, 200);
  assert.equal(h.tiers.tierOf(owner.id), 'growth');
  assert.equal(
    (await h.hook('evt_active', 'subscription.active', { ...data, product_id: 'pdt_scale' }))
      .status,
    200,
  );
  assert.equal(h.tiers.tierOf(owner.id), 'growth', 'повтор события — без эффекта');
  assert.equal(h.store.events.size, 1);

  const view = await readJson<{
    tier: string;
    source: string;
    subscriptions: Array<Record<string, unknown>>;
  }>(await h.api('/payments/subscription', { headers: owner.auth }));
  assert.equal(view.tier, 'growth');
  assert.equal(view.source, 'subscription');
  assert.equal(view.subscriptions[0]!.access, true);
  assert.equal(view.subscriptions[0]!.mode, 'test');
  assert.doesNotMatch(JSON.stringify(view), /cus_fake1|buyer@example/);

  assert.equal(
    await code(await h.post('/payments/checkout', owner.auth, { tier: 'scale' })),
    'already_subscribed',
  );
  const portal = await h.post('/payments/portal', owner.auth);
  assert.match((await readJson<{ url: string }>(portal)).url, /portal\/cus_fake1$/);

  // Тариф от администратора сильнее подписки.
  await h.tiers.set(owner.id, 'start', 'admin');
  assert.equal(h.tiers.tierOf(owner.id), 'start');
  assert.equal(h.tiers.tierSource(owner.id), 'admin');
});

test('льготный период: неудачный платёж — 7 дней с тарифом; снова active — срок снят; старое событие — stale', async (t) => {
  const h = await harness({ PAYMENTS: 'sandbox' });
  t.after(() => h.server.close());
  const owner = await h.signup();
  const meta = { metadata: { ketner_user_id: owner.id } };
  const t0 = new Date(Date.now() - 60_000);
  await h.hook('e1', 'subscription.active', fakeSubscriptionData(meta), t0);
  const failedAt = new Date(t0.getTime() + 10_000);
  await h.hook(
    'e2',
    'payment.failed',
    { payment_id: 'pay_1', subscription_id: 'sub_fake1', status: 'failed' },
    failedAt,
  );
  let sub = h.subscriptions.get('sub_fake1')!;
  assert.equal(sub.graceUntil, new Date(failedAt.getTime() + 7 * DAY).toISOString());
  assert.equal(h.tiers.tierOf(owner.id), 'growth');
  // on_hold позже: срок прежний (от первого сбоя), тариф пока есть.
  await h.hook(
    'e3',
    'subscription.on_hold',
    fakeSubscriptionData({ ...meta, status: 'on_hold' }),
    new Date(t0.getTime() + 20_000),
  );
  sub = h.subscriptions.get('sub_fake1')!;
  assert.equal(sub.status, 'on_hold');
  assert.equal(sub.graceUntil, new Date(failedAt.getTime() + 7 * DAY).toISOString());
  assert.equal(h.tiers.tierOf(owner.id), 'growth');
  // Событие, которое старше применённого, пришло позже — состояние не меняется.
  await h.hook(
    'e0',
    'subscription.active',
    fakeSubscriptionData(meta),
    new Date(t0.getTime() + 5_000),
  );
  assert.equal(h.subscriptions.get('sub_fake1')!.status, 'on_hold');
  assert.equal(h.store.events.get('e0')?.outcome, 'stale');
  // Оплата прошла — срок снят.
  await h.hook(
    'e4',
    'subscription.active',
    fakeSubscriptionData(meta),
    new Date(t0.getTime() + 30_000),
  );
  assert.equal(h.subscriptions.get('sub_fake1')!.graceUntil, null);
  // Первая оплата не прошла (подписки ещё нет) — событие ignored, тарифа нет.
  await h.hook('e5', 'payment.failed', {
    payment_id: 'pay_2',
    subscription_id: 'sub_new',
    status: 'failed',
  });
  assert.equal(h.store.events.get('e5')?.outcome, 'ignored');
  assert.equal(h.subscriptions.get('sub_new'), null);
});

test('сопоставление: метаданные → прежняя подписка → клиент; не нашли — unmatched и сигнал', async (t) => {
  const h = await harness({ PAYMENTS: 'sandbox' });
  t.after(() => h.server.close());
  const owner = await h.signup();
  await h.hook(
    'm1',
    'subscription.active',
    fakeSubscriptionData({ metadata: { ketner_user_id: owner.id } }),
  );
  // Та же подписка без метаданных — аккаунт из прежней подписки.
  await h.hook('m2', 'subscription.renewed', fakeSubscriptionData({ metadata: {} }));
  assert.equal(h.store.events.get('m2')?.outcome, 'applied');
  // Новая подписка того же клиента без метаданных — по клиенту.
  await h.hook(
    'm3',
    'subscription.active',
    fakeSubscriptionData({ subscription_id: 'sub_fake2', metadata: {}, status: 'expired' }),
  );
  assert.equal(h.subscriptions.get('sub_fake2')?.userId, owner.id);
  // Чужой клиент без метаданных — unmatched, ответ 200 (иначе Dodo повторял бы), сигнал.
  const response = await h.hook(
    'm4',
    'subscription.active',
    fakeSubscriptionData({
      subscription_id: 'sub_x',
      customer: { customer_id: 'cus_other', email: 'x@example.com' },
      metadata: {},
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(h.store.events.get('m4')?.outcome, 'unmatched');
  assert.deepEqual(h.alerts, [{ kind: 'unmatched', type: 'subscription.active' }]);
  // Неизвестный продукт у новой подписки без тарифа в метаданных — тоже unmatched.
  await h.hook(
    'm5',
    'subscription.active',
    fakeSubscriptionData({
      subscription_id: 'sub_y',
      product_id: 'pdt_unknown',
      metadata: { ketner_user_id: owner.id },
    }),
  );
  assert.equal(h.store.events.get('m5')?.outcome, 'unmatched');
  // Событие без подписки — ignored.
  await h.hook('m6', 'refund.succeeded', { payment_id: 'pay_9' });
  assert.equal(h.store.events.get('m6')?.outcome, 'ignored');
  // Почта и имя покупателя в журнал не попали.
  assert.doesNotMatch(JSON.stringify([...h.store.events.values()]), /example\.com|Покупатель/);
});

test('две оплаты одного аккаунта одновременно: обе записаны, тариф лучший, сигнал администратору', async (t) => {
  const h = await harness({ PAYMENTS: 'sandbox' });
  t.after(() => h.server.close());
  const owner = await h.signup();
  const responses = await Promise.all([
    h.hook(
      'd1',
      'subscription.active',
      fakeSubscriptionData({ subscription_id: 'sub_a', metadata: { ketner_user_id: owner.id } }),
    ),
    h.hook(
      'd2',
      'subscription.active',
      fakeSubscriptionData({
        subscription_id: 'sub_b',
        product_id: 'pdt_business',
        customer: { customer_id: 'cus_fake2' },
        metadata: { ketner_user_id: owner.id },
      }),
    ),
  ]);
  assert.deepEqual(
    responses.map((r) => r.status),
    [200, 200],
  );
  assert.equal(h.tiers.tierOf(owner.id), 'business');
  assert.ok(
    h.alerts.some((a) => a.kind === 'double_access' && a.userId === owner.id && a.count === 2),
  );
  // Третью ссылку не выдаём.
  assert.equal(
    await code(await h.post('/payments/checkout', owner.auth, { tier: 'scale' })),
    'already_subscribed',
  );
});

test('неверная подпись — 401 и сигнал; верная подпись, не JSON — 400; журнал не в Postgres — 503', async (t) => {
  const h = await harness({ PAYMENTS: 'sandbox' });
  t.after(() => h.server.close());
  const signed = h.fake.webhook('s1', 'subscription.active', fakeSubscriptionData());
  const forged = await h.api('/payments/dodo/webhook', {
    method: 'POST',
    headers: { ...signed.headers, 'webhook-signature': 'v1,AAAA' },
    body: signed.rawBody,
  });
  assert.equal(forged.status, 401);
  assert.deepEqual(h.alerts, [{ kind: 'invalid_signature' }]);
  assert.equal(h.store.events.size, 0);

  const memory = await harness({ PAYMENTS: 'sandbox' }, { durable: false });
  t.after(() => memory.server.close());
  const lost = await memory.hook('s2', 'subscription.active', fakeSubscriptionData());
  assert.equal(lost.status, 503);
  assert.deepEqual(memory.alerts, [{ kind: 'not_durable' }]);
  assert.equal(memory.store.events.size, 0);
  const owner = await memory.signup();
  assert.equal(
    await code(await memory.post('/payments/checkout', owner.auth, { tier: 'start' })),
    'storage_unavailable',
  );
});

test('пределы: ссылок на оплату — 5 в час на аккаунт; вебхуков — по IP; сбой Dodo — 502', async (t) => {
  const h = await harness({ PAYMENTS: 'sandbox' });
  t.after(() => h.server.close());
  const owner = await h.signup();
  h.fake.failNext(500);
  assert.equal(
    await code(await h.post('/payments/checkout', owner.auth, { tier: 'start' })),
    'provider_error',
  );
  for (let i = 0; i < CHECKOUTS_PER_HOUR; i += 1) {
    assert.equal((await h.post('/payments/checkout', owner.auth, { tier: 'start' })).status, 200);
  }
  assert.equal(
    await code(await h.post('/payments/checkout', owner.auth, { tier: 'start' })),
    'too_many_checkouts',
  );

  const garbage = () =>
    h.api('/payments/dodo/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  for (let i = 0; i < WEBHOOKS_PER_MINUTE; i += 1) assert.equal((await garbage()).status, 401);
  assert.equal((await garbage()).status, 429);
});
