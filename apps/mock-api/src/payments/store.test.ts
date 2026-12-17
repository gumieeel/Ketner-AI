import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import type { TierId } from '../services/tiers.js';
import { openTestSql } from '../testing/sql.js';
import {
  MemoryPaymentStore,
  PostgresPaymentStore,
  type ApplyEventInput,
  type PaymentEventRecord,
  type PaymentStore,
  type SubscriptionState,
} from './store.js';

/**
 * Один набор проверок для обоих хранилищ (docs/PAYMENTS_CORE.md, раздел 5): повтор события — один
 * эффект; события не по порядку; аккаунт подписки не меняется; в журнале только разрешённые поля;
 * сбой посреди транзакции — ничего не записано, повтор применяется.
 */

const T0 = Date.parse('2026-12-17T10:00:00.000Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

const event = (id: string, minutes: number, over: Partial<PaymentEventRecord> = {}) =>
  ({
    id,
    provider: 'dodo',
    mode: 'test',
    type: 'subscription.active',
    occurredAt: at(minutes),
    subscriptionId: 'sub_1',
    summary: { status: 'active' },
    ...over,
  }) satisfies PaymentEventRecord;

const state = (over: Partial<SubscriptionState> = {}): SubscriptionState => ({
  userId: 'u1',
  customerId: 'cus_1',
  tier: 'growth',
  status: 'active',
  currentPeriodEnd: at(60 * 24 * 30),
  graceUntil: null,
  ...over,
});

const apply = (store: PaymentStore, input: ApplyEventInput) => store.applyEvent(input);

async function contract(store: PaymentStore, fail: (on: boolean) => void): Promise<void> {
  // Первое событие создаёт подписку.
  const first = await apply(store, { event: event('evt_1', 0), subscription: state() });
  assert.equal(first.kind, 'recorded');
  assert.equal(first.kind === 'recorded' && first.outcome, 'applied');
  assert.equal(first.kind === 'recorded' && first.subscription?.tier, 'growth');

  // Повтор того же события (Dodo повторяет вебхук) — без эффекта, даже с другим содержимым.
  const again = await apply(store, {
    event: event('evt_1', 5),
    subscription: state({ tier: 'scale' }),
  });
  assert.deepEqual(again, { kind: 'duplicate' });
  assert.equal((await store.subscriptionsOf('u1'))[0]?.tier, 'growth');

  // Более новое событие применяется; старое, пришедшее позже, — `stale`, состояние не меняется.
  const newer = await apply(store, {
    event: event('evt_3', 20, { type: 'subscription.past_due' }),
    subscription: state({ status: 'past_due', graceUntil: at(20 + 60 * 24 * 7) }),
  });
  assert.equal(newer.kind === 'recorded' && newer.outcome, 'applied');
  const older = await apply(store, {
    event: event('evt_2', 10),
    subscription: state({ status: 'active' }),
  });
  assert.equal(older.kind === 'recorded' && older.outcome, 'stale');
  assert.equal(older.kind === 'recorded' && older.subscription?.status, 'past_due');
  let [sub] = await store.subscriptionsOf('u1');
  assert.equal(sub?.status, 'past_due');
  assert.equal(sub?.graceUntil, at(20 + 60 * 24 * 7));
  assert.equal(sub?.lastEventAt, at(20));

  // Аккаунт, режим и провайдер подписки событием не меняются.
  await apply(store, {
    event: event('evt_4', 30, { mode: 'live' }),
    subscription: state({ userId: 'u-other', status: 'active', graceUntil: null }),
  });
  [sub] = await store.subscriptionsOf('u1');
  assert.equal(sub?.status, 'active');
  assert.equal(sub?.mode, 'test');
  assert.deepEqual(await store.subscriptionsOf('u-other'), []);

  // Событие без состояния подписки: `ignored` / `unmatched`, подписка не меняется.
  const ignored = await apply(store, {
    event: event('evt_5', 40, { type: 'payment.succeeded' }),
    subscription: null,
  });
  assert.equal(ignored.kind === 'recorded' && ignored.outcome, 'ignored');
  assert.equal(ignored.kind === 'recorded' && ignored.subscription?.status, 'active');
  const unmatched = await apply(store, {
    event: event('evt_6', 40, { subscriptionId: 'sub_unknown' }),
    subscription: null,
    outcome: 'unmatched',
  });
  assert.equal(unmatched.kind === 'recorded' && unmatched.outcome, 'unmatched');
  assert.equal(unmatched.kind === 'recorded' && unmatched.subscription, null);

  // Сбой посреди транзакции: ни события, ни подписки; повтор того же события применяется.
  fail(true);
  await assert.rejects(() =>
    apply(store, {
      event: event('evt_7', 50, { subscriptionId: 'sub_2' }),
      subscription: state({ tier: 'business' }),
    }),
  );
  fail(false);
  assert.equal((await store.subscriptionsOf('u1')).length, 1);
  const retried = await apply(store, {
    event: event('evt_7', 50, { subscriptionId: 'sub_2' }),
    subscription: state({ tier: 'business' }),
  });
  assert.equal(retried.kind === 'recorded' && retried.outcome, 'applied');
  assert.deepEqual((await store.subscriptionsOf('u1')).map((s) => s.tier).sort(), [
    'business',
    'growth',
  ]);
  assert.equal((await store.allSubscriptions()).length, 2);

  // Неверный вызов: состояние без id подписки.
  await assert.rejects(() =>
    apply(store, { event: event('evt_8', 60, { subscriptionId: null }), subscription: state() }),
  );

  // Ссылки на оплату: запись, поиск, счёт для предела частоты.
  await store.addCheckout({
    sessionId: 'cks_1',
    provider: 'dodo',
    mode: 'test',
    userId: 'u1',
    tier: 'start',
  });
  await assert.rejects(() =>
    store.addCheckout({
      sessionId: 'cks_1',
      provider: 'dodo',
      mode: 'test',
      userId: 'u1',
      tier: 'start',
    }),
  );
  assert.equal((await store.checkout('cks_1'))?.userId, 'u1');
  assert.equal(await store.checkout('cks_none'), null);
  assert.equal(await store.checkoutsSince('u1', new Date(Date.now() - 60_000).toISOString()), 1);
  assert.equal(await store.checkoutsSince('u1', new Date(Date.now() + 60_000).toISOString()), 0);
  assert.equal(await store.checkoutsSince('u2', new Date(0).toISOString()), 0);

  // Удаление аккаунта: подписки и ссылки — удалены, у событий стёрт аккаунт, чужое цело.
  await apply(store, {
    event: event('evt_9', 70, { subscriptionId: 'sub_9' }),
    subscription: state({ userId: 'u2', tier: 'start' }),
  });
  assert.deepEqual(await store.countForUser('u1'), { subscriptions: 2, checkouts: 1, events: 6 });
  assert.deepEqual(await store.eraseUser('u1'), { subscriptions: 2, checkouts: 1, events: 6 });
  assert.deepEqual(await store.countForUser('u1'), { subscriptions: 0, checkouts: 0, events: 0 });
  assert.deepEqual(await store.countForUser('u2'), { subscriptions: 1, checkouts: 0, events: 1 });

  // Срок хранения журнала: старше границы — удаляется.
  assert.equal(await store.purgeEventsBefore(new Date(0).toISOString()), 0);
  assert.equal(await store.purgeEventsBefore(new Date(Date.now() + 60_000).toISOString()), 8);
}

test('память: контракт хранилища', async () => {
  const store = new MemoryPaymentStore();
  await contract(store, (on) => {
    store.failAfterEvent = on;
  });
});

test('Postgres: контракт хранилища, повтор и гонки событий', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  let failing = false;
  // Сбой посреди транзакции — настоящий: CHECK подписки отвергает тариф после записи события.
  const store = new PostgresPaymentStore(sql.runner, (run) =>
    sql.db.transaction((tx) =>
      run({
        query: (text, params) =>
          tx.query(
            text,
            failing && text.includes('INSERT INTO payment_subscriptions')
              ? params!.map((value, index) => (index === 5 ? ('gold' as TierId) : value))
              : params,
          ),
      }),
    ),
  );
  await contract(store, (on) => {
    failing = on;
  });

  // В журнале — только разрешённые поля: почта, имя, карта не попадают, даже если переданы.
  await store.applyEvent({
    event: event('evt_pii', 100, {
      subscriptionId: 'sub_pii',
      summary: {
        status: 'active',
        email: 'anna@example.com',
        name: 'Анна',
        card: '4242',
      } as never,
    }),
    subscription: state({ userId: 'u3' }),
  });
  const [row] = await sql.runner.query<{ summary: unknown }>(
    `SELECT summary FROM payment_events WHERE id = 'evt_pii'`,
  );
  assert.deepEqual(row?.summary, { status: 'active' });

  // Два одинаковых вебхука одновременно: один эффект.
  const same = await Promise.all(
    [0, 1].map(() =>
      store.applyEvent({
        event: event('evt_race', 200, { subscriptionId: 'sub_race' }),
        subscription: state({ userId: 'u4' }),
      }),
    ),
  );
  assert.deepEqual(same.map((r) => r.kind).sort(), ['duplicate', 'recorded']);

  // Два разных события новой подписки одновременно: остаётся состояние более нового.
  await Promise.all([
    store.applyEvent({
      event: event('evt_new', 310, { subscriptionId: 'sub_pair' }),
      subscription: state({ userId: 'u5', status: 'on_hold', graceUntil: at(400) }),
    }),
    store.applyEvent({
      event: event('evt_old', 300, { subscriptionId: 'sub_pair' }),
      subscription: state({ userId: 'u5', status: 'active' }),
    }),
  ]);
  const [pair] = await store.subscriptionsOf('u5');
  assert.equal(pair?.status, 'on_hold');
  assert.equal(pair?.lastEventAt, at(310));
  const outcomes = await sql.runner.query<{ id: string; outcome: string }>(
    `SELECT id, outcome FROM payment_events WHERE subscription_id = 'sub_pair' ORDER BY id`,
  );
  assert.equal(outcomes.find((o) => o.id === 'evt_new')?.outcome, 'applied');
  assert.ok(['applied', 'stale'].includes(outcomes.find((o) => o.id === 'evt_old')!.outcome));
});

test('память: в журнале только разрешённые поля', async () => {
  const store = new MemoryPaymentStore();
  await store.applyEvent({
    event: event('evt_pii', 0, {
      summary: { status: 'active', email: 'anna@example.com', tier: 'x'.repeat(100) } as never,
    }),
    subscription: state(),
  });
  assert.deepEqual(store.events.get('evt_pii')?.summary, {
    status: 'active',
    tier: 'x'.repeat(64),
  });
});
