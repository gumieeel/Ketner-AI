import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import type { MailMessage } from '../services/mailer.js';
import { paymentsSetup } from './config.js';
import { DodoProvider } from './dodo.js';
import { paymentLetter, paymentMailKind, sendPaymentMail, type PaymentMailDeps } from './emails.js';
import {
  createFakeDodo,
  FAKE_DODO_BASE,
  FAKE_DODO_SECRET,
  fakeSubscriptionData,
} from './fake-dodo.js';
import { PaymentService } from './service.js';
import { MemoryPaymentStore, type PaymentSubscription } from './store.js';
import { PaymentSubscriptions } from './subscriptions.js';

/**
 * Письма владельцу об оплате (docs/PAYMENTS_CORE.md, раздел 6): вид — по переходу состояния, одно
 * на событие, продление — без письма, сбой — отметка снята, текст экранирован, без сумм.
 */

const DAY = 86_400_000;
const SITE = 'https://ketner.test';

const sub = (over: Partial<PaymentSubscription> = {}): PaymentSubscription => ({
  id: 'sub_1',
  provider: 'dodo',
  mode: 'test',
  userId: 'u1',
  customerId: 'cus_1',
  tier: 'growth',
  status: 'active',
  currentPeriodEnd: '2027-01-20T10:00:00.000Z',
  graceUntil: null,
  lastEventAt: '2026-12-17T10:00:00.000Z',
  createdAt: '2026-12-17T10:00:00.000Z',
  updatedAt: '2026-12-17T10:00:00.000Z',
  ...over,
});

function mailHarness(owner: { email: string; name?: string } | null = { email: 'o@example.com' }) {
  const sent: MailMessage[] = [];
  const counters = new MemoryCounterStore();
  let fail = false;
  const deps: PaymentMailDeps = {
    mailer: {
      kind: 'smtp',
      send: async (message) => {
        if (fail) throw Object.assign(new Error('smtp down'), { code: 'ECONNREFUSED' });
        sent.push(message);
      },
    },
    claims: () => counters,
    owner: () => owner,
    siteUrl: () => SITE,
    log: () => {},
  };
  return {
    deps,
    sent,
    counters,
    failNext: (value: boolean) => {
      fail = value;
    },
  };
}

test('вид письма по переходу состояния; продление и повтор — без письма', () => {
  const grace = '2026-12-24T10:00:00.000Z';
  assert.equal(paymentMailKind(null, sub()), 'activated');
  assert.equal(paymentMailKind(sub({ status: 'pending' }), sub()), 'activated');
  assert.equal(paymentMailKind(sub(), sub({ currentPeriodEnd: '2027-02-20T10:00:00.000Z' })), null);
  assert.equal(
    paymentMailKind(sub(), sub({ status: 'on_hold', graceUntil: grace })),
    'payment_failed',
  );
  // `payment.failed` при статусе `active` — тоже начало льготного периода.
  assert.equal(paymentMailKind(sub(), sub({ graceUntil: grace })), 'payment_failed');
  assert.equal(
    paymentMailKind(
      sub({ status: 'past_due', graceUntil: grace }),
      sub({ status: 'on_hold', graceUntil: grace }),
    ),
    null,
    'льготный период уже идёт — второго письма нет',
  );
  assert.equal(paymentMailKind(sub({ status: 'on_hold', graceUntil: grace }), sub()), 'recovered');
  assert.equal(paymentMailKind(sub({ graceUntil: grace }), sub()), 'recovered');
  assert.equal(paymentMailKind(sub(), sub({ status: 'cancelled' })), 'cancelled');
  assert.equal(paymentMailKind(sub({ status: 'cancelled' }), sub({ status: 'cancelled' })), null);
  assert.equal(paymentMailKind(sub({ status: 'cancelled' }), sub({ status: 'expired' })), null);
});

test('текст письма: тариф, дата, ссылка только на наш сайт, без сумм; имя экранировано', () => {
  const failed = paymentLetter({
    kind: 'payment_failed',
    tier: 'growth',
    until: '2026-12-24T10:00:00.000Z',
    userName: '<b>Ира</b> <a href="https://evil.test">x</a>',
    site: SITE,
  });
  assert.equal(failed.subject, 'Оплата не прошла');
  assert.match(failed.text, /Тариф продолжит работать до 24\.12\.2026/);
  assert.match(failed.text, /Обновить карту: https:\/\/ketner\.test\/settings\/billing/);
  assert.ok(!failed.html.includes('<b>Ира'), 'имя экранировано');
  assert.ok(!failed.html.includes('href="https://evil.test"'));
  assert.match(failed.html, /&#60;b&#62;Ира&#60;\/b&#62;/);
  assert.match(
    failed.html,
    /<a href="https:\/\/ketner\.test\/settings\/billing">https:\/\/ketner\.test\/settings\/billing<\/a>/,
  );
  for (const kind of [
    'activated',
    'payment_failed',
    'grace_ending',
    'grace_ended',
    'cancelled',
    'recovered',
  ] as const) {
    const letter = paymentLetter({
      kind,
      tier: 'business',
      until: '2027-01-05T00:00:00Z',
      site: SITE,
    });
    assert.ok(letter.subject.length > 0 && letter.text.length > 0, kind);
    assert.doesNotMatch(letter.text, /\$|USD|руб|₽/, `${kind}: без сумм`);
    for (const url of letter.text.match(/https?:\/\/\S+/g) ?? []) {
      assert.ok(url.startsWith(`${SITE}/`), `${kind}: ссылка на наш сайт (${url})`);
    }
  }
  assert.match(
    paymentLetter({ kind: 'cancelled', tier: 'start', until: '2027-01-05T00:00:00Z', site: SITE })
      .text,
    /тариф Start отменена\. Тариф работает до 05\.01\.2027/,
  );
});

test('письмо — одно на отметку; сбой отправки снимает отметку; без почты и без хранилищ — нет', async () => {
  const h = mailHarness();
  const input = { ref: 'evt_1', kind: 'activated' as const, sub: sub(), until: null };
  assert.equal(await sendPaymentMail(h.deps, input), 'sent');
  assert.equal(await sendPaymentMail(h.deps, input), 'skipped');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.to, 'o@example.com');
  assert.equal(h.sent[0]!.subject, 'Тариф Growth подключён');

  h.failNext(true);
  const other = { ...input, ref: 'evt_2' };
  assert.equal(await sendPaymentMail(h.deps, other), 'failed');
  h.failNext(false);
  assert.equal(await sendPaymentMail(h.deps, other), 'sent', 'отметка снята — повтор уходит');

  const telegramOnly = mailHarness({ email: '123@telegram.invalid' });
  assert.equal(await sendPaymentMail(telegramOnly.deps, input), 'skipped');
  assert.equal(await sendPaymentMail(mailHarness(null).deps, input), 'skipped');
  const noStores = mailHarness();
  noStores.deps.claims = () => null;
  assert.equal(await sendPaymentMail(noStores.deps, input), 'skipped');
  const noMailer = mailHarness();
  noMailer.deps.mailer = { kind: 'none', send: async () => assert.fail('не отправлять') };
  assert.equal(await sendPaymentMail(noMailer.deps, input), 'skipped');
});

test('вебхуки → письма: подключён, не прошла, прошла, отменена — по одному; повтор события — без письма', async () => {
  const fake = createFakeDodo();
  const setup = paymentsSetup({
    PAYMENTS: 'sandbox',
    DODO_API_KEY: 'dodo_test_key',
    DODO_WEBHOOK_SECRET: FAKE_DODO_SECRET,
    DODO_PRODUCTS: 'start=pdt_start,growth=pdt_growth,business=pdt_business,scale=pdt_scale',
  });
  const subscriptions = new PaymentSubscriptions(
    new MemoryPaymentStore(undefined, { durable: true }),
    {
      mode: () => 'sandbox',
    },
  );
  const h = mailHarness({ email: 'buyer@ketner.test', name: 'Ира' });
  const users = new Set(['u-buyer']);
  const service = new PaymentService({
    setup: () => setup,
    provider: () =>
      new DodoProvider({
        baseUrl: FAKE_DODO_BASE,
        apiKey: setup.apiKey,
        webhookSecret: setup.webhookSecret,
        fetchImpl: fake.fetch,
      }),
    subscriptions,
    ownerEmail: () => 'buyer@ketner.test',
    userExists: (id) => users.has(id),
    returnUrl: () => `${SITE}/billing/return`,
    mail: h.deps,
    log: () => {},
  });
  let clock = Date.now() - 10 * 60_000;
  const send = async (id: string, type: string, over: Record<string, unknown> = {}) => {
    clock += 60_000;
    const hook = fake.webhook(id, type, fakeSubscriptionData(over), { timestamp: new Date(clock) });
    const result = await service.handleWebhook(hook.rawBody, hook.headers);
    await service.idle();
    return result;
  };
  const subjects = () => h.sent.map((message) => message.subject);

  assert.equal((await send('evt_1', 'subscription.active')).status, 200);
  assert.deepEqual(subjects(), ['Тариф Growth подключён']);
  await send('evt_1', 'subscription.active');
  await send('evt_2', 'subscription.renewed');
  assert.deepEqual(subjects(), ['Тариф Growth подключён'], 'повтор и продление — без письма');

  await send('evt_3', 'subscription.on_hold', { status: 'on_hold' });
  assert.equal(subjects()[1], 'Оплата не прошла');
  assert.match(h.sent[1]!.text, /Здравствуйте, Ира!/);
  assert.match(h.sent[1]!.text, /Тариф продолжит работать до \d\d\.\d\d\.\d{4}/);
  await send('evt_4', 'subscription.on_hold', { status: 'on_hold' });
  assert.equal(h.sent.length, 2, 'второе «на удержании» — без письма');

  await send('evt_5', 'subscription.active');
  assert.equal(subjects()[2], 'Оплата прошла, тариф Growth работает');

  await send('evt_6', 'subscription.cancelled', { status: 'cancelled' });
  assert.equal(subjects()[3], 'Подписка отменена');
  assert.equal(h.sent.length, 4);

  // Подписка удалённого аккаунта (Dodo прислал событие после отмены при удалении) — не создаётся.
  users.clear();
  const gone = await send('evt_7', 'subscription.active', {
    subscription_id: 'sub_gone',
    customer: { customer_id: 'cus_gone' },
    metadata: { ketner_user_id: 'u-deleted', ketner_tier: 'growth' },
  });
  assert.deepEqual(gone, { status: 200, outcome: 'ignored' });
  assert.equal(subscriptions.get('sub_gone'), null);
  assert.equal(h.sent.length, 4);
});

test('сбой и медленная почта не мешают вебхуку: ответ 200 сразу, письмо — после', async () => {
  const fake = createFakeDodo();
  const setup = paymentsSetup({
    PAYMENTS: 'sandbox',
    DODO_API_KEY: 'dodo_test_key',
    DODO_WEBHOOK_SECRET: FAKE_DODO_SECRET,
    DODO_PRODUCTS: 'start=pdt_start,growth=pdt_growth,business=pdt_business,scale=pdt_scale',
  });
  const subscriptions = new PaymentSubscriptions(
    new MemoryPaymentStore(undefined, { durable: true }),
    {
      mode: () => 'sandbox',
    },
  );
  const h = mailHarness();
  h.failNext(true);
  const service = new PaymentService({
    setup: () => setup,
    provider: () =>
      new DodoProvider({
        baseUrl: FAKE_DODO_BASE,
        apiKey: setup.apiKey,
        webhookSecret: setup.webhookSecret,
        fetchImpl: fake.fetch,
      }),
    subscriptions,
    ownerEmail: () => 'o@example.com',
    returnUrl: () => `${SITE}/billing/return`,
    mail: h.deps,
    log: () => {},
  });
  const hook = fake.webhook('evt_m1', 'subscription.active', fakeSubscriptionData(), {
    timestamp: new Date(Date.now() - DAY / 24),
  });
  assert.deepEqual(await service.handleWebhook(hook.rawBody, hook.headers), {
    status: 200,
    outcome: 'applied',
  });
  assert.equal(subscriptions.tierOf('u-buyer'), 'growth');
  await service.idle();
  assert.equal(h.sent.length, 0);

  // Медленная почта: вебхук отвечает, не дожидаясь отправки; письмо уходит потом.
  h.failNext(false);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const slow = h.deps.mailer.send;
  h.deps.mailer = {
    kind: 'smtp',
    send: async (message) => {
      await gate;
      await slow(message);
    },
  };
  const cancel = fake.webhook(
    'evt_m2',
    'subscription.cancelled',
    fakeSubscriptionData({ status: 'cancelled' }),
    { timestamp: new Date(Date.now() - DAY / 48) },
  );
  assert.deepEqual(await service.handleWebhook(cancel.rawBody, cancel.headers), {
    status: 200,
    outcome: 'applied',
  });
  assert.equal(h.sent.length, 0, 'ответ — до отправки письма');
  release();
  await service.idle();
  assert.deepEqual(
    h.sent.map((message) => message.subject),
    ['Подписка отменена'],
  );
});
