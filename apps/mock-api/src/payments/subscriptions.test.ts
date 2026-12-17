import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountTiers, accountTiers, type AccountTier } from '../billing/account-tiers.js';
import { DocStore } from '../store/doc-store.js';
import {
  DEFAULT_GRACE_DAYS,
  paymentEventsRetentionDays,
  paymentsGraceDays,
  paymentsMode,
  type PaymentsMode,
} from './config.js';
import { MemoryPaymentStore, type PaymentSubscription, type SubscriptionState } from './store.js';
import {
  bestTier,
  grantsAccess,
  PaymentSubscriptions,
  paymentSubscriptions,
} from './subscriptions.js';

const NOW = new Date('2026-12-17T12:00:00.000Z');
const HOUR = 60 * 60_000;
const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

const sub = (over: Partial<PaymentSubscription> = {}): PaymentSubscription => ({
  id: 'sub_1',
  provider: 'dodo',
  mode: 'live',
  userId: 'u1',
  customerId: 'cus_1',
  tier: 'growth',
  status: 'active',
  currentPeriodEnd: iso(30 * 24 * HOUR),
  graceUntil: null,
  lastEventAt: iso(-HOUR),
  createdAt: iso(-HOUR),
  updatedAt: iso(-HOUR),
  ...over,
});

test('доступ по статусу: active — да; past_due/on_hold — до конца льготного; cancelled — до конца периода', () => {
  const ok = (over: Partial<PaymentSubscription>, mode: PaymentsMode = 'live') =>
    grantsAccess(sub(over), mode, NOW);
  assert.equal(ok({ status: 'active' }), true);
  assert.equal(ok({ status: 'active', currentPeriodEnd: null }), true);
  for (const status of ['past_due', 'on_hold'] as const) {
    assert.equal(ok({ status, graceUntil: iso(HOUR) }), true, status);
    assert.equal(ok({ status, graceUntil: iso(0) }), false, `${status}: срок кончился`);
    assert.equal(ok({ status, graceUntil: null }), false, `${status}: без срока`);
  }
  assert.equal(ok({ status: 'cancelled', currentPeriodEnd: iso(HOUR) }), true);
  assert.equal(ok({ status: 'cancelled', currentPeriodEnd: iso(-1) }), false);
  assert.equal(ok({ status: 'cancelled', currentPeriodEnd: null }), false);
  for (const status of ['pending', 'paused', 'failed', 'expired'] as const) {
    assert.equal(ok({ status, graceUntil: iso(HOUR) }), false, status);
  }
});

test('тестовые подписки — только при PAYMENTS=sandbox; боевые — при любом режиме, даже off', () => {
  for (const mode of ['off', 'sandbox', 'live'] as const) {
    assert.equal(grantsAccess(sub({ mode: 'live' }), mode, NOW), true, `live при ${mode}`);
    assert.equal(
      grantsAccess(sub({ mode: 'test' }), mode, NOW),
      mode === 'sandbox',
      `test при ${mode}`,
    );
  }
});

test('лучший тариф среди подписок с доступом', () => {
  const subs = [
    sub({ id: 'a', tier: 'start' }),
    sub({ id: 'b', tier: 'scale', status: 'expired' }),
    sub({ id: 'c', tier: 'business', status: 'past_due', graceUntil: iso(HOUR) }),
  ];
  assert.equal(bestTier(subs, 'live', NOW), 'business');
  assert.equal(bestTier([], 'live', NOW), null);
  assert.equal(bestTier([sub({ status: 'failed' })], 'live', NOW), null);
});

const state = (over: Partial<SubscriptionState> = {}): SubscriptionState => ({
  userId: 'u1',
  customerId: 'cus_1',
  tier: 'growth',
  status: 'active',
  currentPeriodEnd: iso(30 * 24 * HOUR),
  graceUntil: null,
  ...over,
});

const eventAt = (id: string, ms: number, subscriptionId = 'sub_1') => ({
  id,
  provider: 'dodo' as const,
  mode: 'live' as const,
  type: 'subscription.active',
  occurredAt: iso(ms),
  subscriptionId,
  summary: {},
});

test('подписки в памяти: тариф после фиксации события; сбой базы — тариф не меняется', async () => {
  let now = NOW;
  const store = new MemoryPaymentStore();
  const subs = new PaymentSubscriptions(store, { mode: () => 'off', now: () => now });
  assert.equal(subs.tierOf('u1'), null);

  await subs.applyEvent({ event: eventAt('e1', 0), subscription: state() });
  assert.equal(subs.tierOf('u1'), 'growth');

  store.failAfterEvent = true;
  await assert.rejects(() =>
    subs.applyEvent({ event: eventAt('e2', HOUR), subscription: state({ status: 'expired' }) }),
  );
  assert.equal(subs.tierOf('u1'), 'growth', 'сбой — тариф прежний');
  store.failAfterEvent = false;

  // Неудачный платёж: тариф работает до конца льготного периода, потом снимается без записи.
  await subs.applyEvent({
    event: eventAt('e3', 2 * HOUR),
    subscription: state({ status: 'past_due', graceUntil: iso(7 * 24 * HOUR) }),
  });
  assert.equal(subs.tierOf('u1'), 'growth');
  now = new Date(NOW.getTime() + 7 * 24 * HOUR);
  assert.equal(subs.tierOf('u1'), null);

  // Старт процесса: подписки читаются из хранилища.
  const fresh = new PaymentSubscriptions(new MemoryPaymentStore(), {
    mode: () => 'off',
    now: () => NOW,
  });
  await fresh.attach(store);
  assert.equal(fresh.tierOf('u1'), 'growth');
  assert.equal(fresh.subscriptionsOf('u1').length, 1);
  assert.equal(fresh.all().length, 1);
  assert.equal(fresh.current, store);
  fresh.forget('u1');
  assert.equal(fresh.tierOf('u1'), null);
});

test('тариф от администратора сильнее подписки; без него и после пилота — тариф подписки', async () => {
  const subs = new PaymentSubscriptions(new MemoryPaymentStore(), {
    mode: () => 'live',
    now: () => NOW,
  });
  await subs.applyEvent({ event: eventAt('e1', 0), subscription: state({ tier: 'business' }) });
  const store = new DocStore<AccountTier>('account_tiers_test');
  const tiers = new AccountTiers(store, () => NOW, subs);

  assert.equal(tiers.tierOf('u1'), 'business');
  assert.equal(tiers.tierSource('u1'), 'subscription');
  assert.equal(tiers.adminTierOf('u1'), null);
  assert.equal(tiers.subscriptionTierOf('u1'), 'business');

  await tiers.set('u1', 'start', 'admin');
  assert.equal(tiers.tierOf('u1'), 'start', 'админ перекрывает подписку, даже меньшим тарифом');
  assert.equal(tiers.tierSource('u1'), 'admin');
  assert.equal(tiers.subscriptionTierOf('u1'), 'business', 'подписка при этом видна');

  await tiers.set('u1', 'scale', 'admin', 'пилот', '2026-12-16');
  assert.equal(tiers.adminTierOf('u1'), null, 'пилот кончился');
  assert.equal(tiers.tierOf('u1'), 'business', 'после пилота — подписка');

  await tiers.remove('u1');
  assert.equal(tiers.tierOf('u1'), 'business');
  assert.equal(tiers.tierOf('u2'), null);
  assert.equal(tiers.tierSource('u2'), null);

  // Без источника подписок — как до платежей.
  assert.equal(new AccountTiers(store, () => NOW).tierOf('u1'), null);
});

test('процесс сервера: тарифы аккаунта читают подписки процесса', async () => {
  const userId = 'u-process-subscription';
  assert.equal(accountTiers.tierOf(userId), null);
  await paymentSubscriptions.applyEvent({
    event: { ...eventAt('e-process', 0, 'sub_process'), occurredAt: new Date().toISOString() },
    subscription: state({ userId, tier: 'scale' }),
  });
  try {
    assert.equal(accountTiers.tierOf(userId), 'scale');
  } finally {
    paymentSubscriptions.forget(userId);
  }
  assert.equal(accountTiers.tierOf(userId), null);
});

test('переключатель и сроки: по умолчанию off, 7 дней, журнал не удаляется', () => {
  assert.equal(paymentsMode({}), 'off');
  assert.equal(paymentsMode({ PAYMENTS: ' Sandbox ' }), 'sandbox');
  assert.equal(paymentsMode({ PAYMENTS: 'live' }), 'live');
  assert.equal(paymentsMode({ PAYMENTS: 'on' }), 'off');
  assert.equal(paymentsGraceDays({}), DEFAULT_GRACE_DAYS);
  assert.equal(DEFAULT_GRACE_DAYS, 7);
  assert.equal(paymentsGraceDays({ PAYMENTS_GRACE_DAYS: '3' }), 3);
  for (const value of ['0', '31', '-1', '2.5', 'неделя']) {
    assert.equal(paymentsGraceDays({ PAYMENTS_GRACE_DAYS: value }), 7, value);
  }
  assert.equal(paymentEventsRetentionDays({}), null);
  assert.equal(paymentEventsRetentionDays({ PAYMENT_EVENTS_RETENTION_DAYS: '1825' }), 1825);
  for (const value of ['30', '364', 'пять лет', '-1']) {
    assert.equal(paymentEventsRetentionDays({ PAYMENT_EVENTS_RETENTION_DAYS: value }), null, value);
  }
});
