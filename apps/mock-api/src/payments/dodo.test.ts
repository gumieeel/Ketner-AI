import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentsSetup, providerModeOf } from './config.js';
import { DodoProvider, parseDodoEvent } from './dodo.js';
import {
  createFakeDodo,
  FAKE_DODO_BASE,
  FAKE_DODO_SECRET,
  fakeSubscriptionData,
} from './fake-dodo.js';
import { signWebhook, verifyWebhook } from './signature.js';

// Подпись Standard Webhooks, разбор событий Dodo и вызовы API — против поддельного Dodo, без сети.

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const sec = (ms: number) => Math.floor(ms / 1000);
const body = Buffer.from('{"type":"subscription.active"}');

test('подпись: верная, неверная, несколько v1, окно 5 минут, секрет с whsec_ и без', () => {
  const sig = signWebhook(FAKE_DODO_SECRET, 'evt_1', sec(NOW), body);
  const headers = (signature: string, stamp = sec(NOW), id = 'evt_1') => ({
    'webhook-id': id,
    'webhook-timestamp': String(stamp),
    'webhook-signature': signature,
  });
  assert.deepEqual(verifyWebhook(FAKE_DODO_SECRET, body, headers(sig), NOW), {
    id: 'evt_1',
    timestamp: sec(NOW),
  });
  // Секрет без префикса — тот же ключ.
  assert.ok(verifyWebhook(FAKE_DODO_SECRET.slice(6), body, headers(sig), NOW));
  // Несколько записей: подходит любая v1; v2 и мусор пропускаются.
  assert.ok(verifyWebhook(FAKE_DODO_SECRET, body, headers(`v2,abc v1,AAAA ${sig}`), NOW));
  // Неверно: другое тело, другой id, другой секрет, пусто, только чужие версии.
  assert.equal(verifyWebhook(FAKE_DODO_SECRET, Buffer.from('{}'), headers(sig), NOW), null);
  assert.equal(verifyWebhook(FAKE_DODO_SECRET, body, headers(sig, sec(NOW), 'evt_2'), NOW), null);
  const other = `whsec_${Buffer.from('другой секрет другой секрет 32 б').toString('base64')}`;
  assert.equal(verifyWebhook(other, body, headers(sig), NOW), null);
  assert.equal(verifyWebhook(FAKE_DODO_SECRET, body, headers(''), NOW), null);
  assert.equal(verifyWebhook(FAKE_DODO_SECRET, body, headers(`v2,${sig.slice(3)}`), NOW), null);
  assert.equal(verifyWebhook(FAKE_DODO_SECRET, undefined, headers(sig), NOW), null);
  // Окно: 5 минут в обе стороны.
  for (const shift of [-300, 300]) {
    const stamp = sec(NOW) + shift;
    const signed = signWebhook(FAKE_DODO_SECRET, 'evt_1', stamp, body);
    assert.ok(verifyWebhook(FAKE_DODO_SECRET, body, headers(signed, stamp), NOW), String(shift));
  }
  for (const shift of [-301, 301]) {
    const stamp = sec(NOW) + shift;
    const signed = signWebhook(FAKE_DODO_SECRET, 'evt_1', stamp, body);
    assert.equal(verifyWebhook(FAKE_DODO_SECRET, body, headers(signed, stamp), NOW), null);
  }
});

test('известный вектор Standard Webhooks', () => {
  // Пример из спецификации Standard Webhooks (секрет, id, время, тело и подпись оттуда).
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const id = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const stamp = 1614265330;
  const payload = '{"test": 2432232314}';
  assert.equal(
    signWebhook(secret, id, stamp, payload),
    'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
  );
});

test('разбор события: только нужные поля, без почты и имени; статус платежа — не статус подписки', () => {
  const event = parseDodoEvent('evt_1', sec(NOW), {
    type: 'subscription.active',
    timestamp: '2026-12-17T11:59:00Z',
    data: fakeSubscriptionData({ metadata: { ketner_user_id: 'u1', other: 'x', ketner_n: 5 } }),
  })!;
  assert.equal(event.subscriptionId, 'sub_fake1');
  assert.equal(event.status, 'active');
  assert.equal(event.customerId, 'cus_fake1');
  assert.equal(event.productId, 'pdt_growth');
  assert.equal(event.occurredAt, '2026-12-17T11:59:00.000Z');
  assert.deepEqual(event.metadata, { ketner_user_id: 'u1' });
  assert.doesNotMatch(JSON.stringify(event), /buyer@example\.com|Покупатель/);

  const payment = parseDodoEvent('evt_2', sec(NOW), {
    type: 'payment.failed',
    data: { payment_id: 'pay_1', subscription_id: 'sub_fake1', status: 'failed' },
  })!;
  assert.equal(payment.status, null, 'failed у платежа — не статус подписки');
  assert.equal(
    payment.occurredAt,
    new Date(sec(NOW) * 1000).toISOString(),
    'без timestamp — из заголовка',
  );

  assert.equal(parseDodoEvent('e', 0, { type: 'Bad Type!' }), null);
  assert.equal(parseDodoEvent('e', 0, []), null);
  const odd = parseDodoEvent('e', 0, {
    type: 'subscription.updated',
    data: { subscription_id: 'sub/../x', status: 'trialing' },
  })!;
  assert.equal(odd.subscriptionId, null);
  assert.equal(odd.status, null);
});

test('API: ссылка на оплату и кабинет; ключ — только в Authorization; ошибки — без ключа', async () => {
  const fake = createFakeDodo();
  const dodo = new DodoProvider({
    baseUrl: FAKE_DODO_BASE,
    apiKey: 'dodo_test_secretkey',
    webhookSecret: FAKE_DODO_SECRET,
    fetchImpl: fake.fetch,
  });
  const session = await dodo.createCheckout({
    userId: 'u1',
    email: 'owner@example.com',
    tier: 'growth',
    productId: 'pdt_growth',
    returnUrl: 'https://ketner.test/billing/return',
  });
  assert.equal(session.sessionId, 'cks_fake1');
  assert.match(session.url, /^https:\/\//);
  assert.equal(fake.calls[0]!.authorization, 'Bearer dodo_test_secretkey');
  assert.deepEqual(fake.calls[0]!.body, {
    product_cart: [{ product_id: 'pdt_growth', quantity: 1 }],
    customer: { email: 'owner@example.com' },
    return_url: 'https://ketner.test/billing/return',
    billing_currency: 'USD',
    metadata: { ketner_user_id: 'u1', ketner_tier: 'growth' },
  });
  assert.match(await dodo.portalLink('cus_1'), /portal\/cus_1$/);
  await assert.rejects(() => dodo.portalLink('cus/../x'));
  fake.failNext(401);
  await assert.rejects(
    () => dodo.portalLink('cus_1'),
    (error: Error) => /401/.test(error.message) && !error.message.includes('secretkey'),
  );

  // Отмена подписки (удаление аккаунта): PATCH со статусом `cancelled`, id проверяется.
  await dodo.cancelSubscription('sub_1');
  const cancel = fake.calls[fake.calls.length - 1]!;
  assert.deepEqual(
    { method: cancel.method, path: cancel.path, body: cancel.body },
    { method: 'PATCH', path: '/subscriptions/sub_1', body: { status: 'cancelled' } },
  );
  assert.equal(cancel.authorization, 'Bearer dodo_test_secretkey');
  await assert.rejects(() => dodo.cancelSubscription('sub/../x'));
  fake.failNext(503);
  await assert.rejects(() => dodo.cancelSubscription('sub_1'), /503/);

  // Вебхук через адаптер: подпись и разбор вместе.
  const hook = fake.webhook('evt_9', 'subscription.renewed', fakeSubscriptionData());
  const parsed = dodo.parseWebhook(hook.rawBody, hook.headers);
  assert.equal(parsed.kind, 'event');
  const forged = fake.webhook('evt_9', 'subscription.renewed', fakeSubscriptionData(), {
    secret: `whsec_${Buffer.from('чужой секрет чужой секрет 32 бай').toString('base64')}`,
  });
  assert.equal(dodo.parseWebhook(forged.rawBody, forged.headers).kind, 'invalid_signature');
  const notJson = Buffer.from('not json');
  const stamp = sec(Date.now());
  assert.equal(
    dodo.parseWebhook(notJson, {
      'webhook-id': 'evt_x',
      'webhook-timestamp': String(stamp),
      'webhook-signature': signWebhook(FAKE_DODO_SECRET, 'evt_x', stamp, notJson),
    }).kind,
    'malformed',
  );
});

test('настройки: off по умолчанию; без ключей или с ключом не того режима — не включается', () => {
  const full = {
    DODO_API_KEY: 'dodo_test_key',
    DODO_WEBHOOK_SECRET: FAKE_DODO_SECRET,
    DODO_PRODUCTS: 'start=pdt_s, growth=pdt_g,business=pdt_b,scale=pdt_x',
    PAYMENTS_SANDBOX_USERS: 'u1, u2',
  };
  assert.equal(paymentsSetup({}).enabled, false);
  assert.deepEqual(paymentsSetup({}).problems, []);
  const sandbox = paymentsSetup({ ...full, PAYMENTS: 'sandbox' });
  assert.equal(sandbox.enabled, true, sandbox.problems.join('; '));
  assert.equal(sandbox.products.get('pdt_g'), 'growth');
  assert.equal(sandbox.productOf.scale, 'pdt_x');
  assert.deepEqual([...sandbox.sandboxUsers], ['u1', 'u2']);
  assert.equal(providerModeOf('sandbox'), 'test');
  assert.equal(providerModeOf('live'), 'live');

  const live = paymentsSetup({ ...full, PAYMENTS: 'live' });
  assert.equal(live.enabled, false);
  assert.match(live.problems.join(';'), /песочницы при PAYMENTS=live/);
  const wrongKey = paymentsSetup({ ...full, PAYMENTS: 'sandbox', DODO_API_KEY: 'dodo_live_key' });
  assert.match(wrongKey.problems.join(';'), /не песочницы/);
  const missing = paymentsSetup({ PAYMENTS: 'sandbox', DODO_PRODUCTS: 'start=pdt_s,gold=pdt_z' });
  assert.equal(missing.enabled, false);
  const text = missing.problems.join(';');
  for (const fragment of [
    'DODO_API_KEY',
    'DODO_WEBHOOK_SECRET',
    'неверная запись',
    'нет продукта для growth',
  ]) {
    assert.ok(text.includes(fragment), fragment);
  }
  // Значения ключей в причинах не печатаются.
  assert.doesNotMatch(JSON.stringify(wrongKey.problems), /dodo_live_key/);
});
