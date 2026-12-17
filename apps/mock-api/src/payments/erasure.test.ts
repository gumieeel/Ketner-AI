import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import {
  AccountErasure,
  eraseAccount,
  previewAccountErasure,
} from '../platform/account-erasure.js';
import { runEraseAccount } from '../scripts/erase-account.js';
import { openTestSql } from '../testing/sql.js';
import { PAYMENT_ERASURE_STEP, registerPaymentErasure } from './erasure.js';
import { PostgresPaymentStore, type SubscriptionState } from './store.js';
import { PaymentSubscriptions } from './subscriptions.js';

/**
 * Удаление аккаунта с подпиской (решение владельца 17.12.2026): подписки и ссылки на оплату
 * удаляются, у событий оплаты стирается только аккаунт; чужое цело; подписка со списаниями
 * отменяется у Dodo до удаления строк, отменить нечем — заметка «отменить вручную», Dodo не ответил —
 * шаг падает, строки целы.
 */

const OWNER = 'u-erase-pay';
const OTHER = 'u-keep-pay';

const state = (userId: string, over: Partial<SubscriptionState> = {}): SubscriptionState => ({
  userId,
  customerId: `cus_${userId}`,
  tier: 'growth',
  status: 'active',
  currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  graceUntil: null,
  ...over,
});

const event = (id: string, subscriptionId: string) => ({
  id,
  provider: 'dodo' as const,
  mode: 'live' as const,
  type: 'subscription.active',
  occurredAt: new Date().toISOString(),
  subscriptionId,
  summary: { status: 'active' },
});

test('удаление аккаунта: подписки и ссылки удалены, события без аккаунта, чужое цело', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(`CREATE TABLE IF NOT EXISTS ketner_docs (
    namespace text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (namespace, id))`);
  const store = new PostgresPaymentStore(sql.runner, (run) => sql.db.transaction(run));
  const subs = new PaymentSubscriptions(store, { mode: () => 'off' });
  await subs.applyEvent({ event: event('evt_a', 'sub_a'), subscription: state(OWNER) });
  await subs.applyEvent({
    event: event('evt_b', 'sub_b'),
    subscription: state(OWNER, { status: 'expired', tier: 'start' }),
  });
  await subs.applyEvent({ event: event('evt_z', 'sub_z'), subscription: state(OTHER) });
  await store.addCheckout({
    sessionId: 'cks_a',
    provider: 'dodo',
    mode: 'live',
    userId: OWNER,
    tier: 'growth',
  });
  assert.equal(subs.tierOf(OWNER), 'growth');

  // Сервер: шаг с подписками процесса — тариф пропадает сразу.
  const registry = new AccountErasure();
  registerPaymentErasure(registry, { sql: () => sql.runner, subscriptions: subs });
  const preview = await previewAccountErasure(OWNER, registry);
  assert.deepEqual(
    preview.steps[0]!.items.map((item) => item.count),
    [2, 1, 2],
  );
  assert.equal(subs.tierOf(OWNER), 'growth', 'сводка ничего не меняет');

  const report = await eraseAccount(OWNER, registry);
  assert.equal(report.complete, true);
  assert.deepEqual(
    report.steps[0]!.items.map((item) => item.count),
    [2, 1, 2],
  );
  assert.match(
    report.steps[0]!.notes.join('\n'),
    /подписок со списаниями: 1 \(sub_a\) — отменить у провайдера оплаты вручную/,
  );
  assert.equal(subs.tierOf(OWNER), null);
  assert.equal(subs.tierOf(OTHER), 'growth');

  const rows = await sql.runner.query<{ id: string; user_id: string | null }>(
    'SELECT id, user_id FROM payment_events ORDER BY id',
  );
  assert.deepEqual(
    [...rows].map((row) => ({ ...row })),
    [
      { id: 'evt_a', user_id: null },
      { id: 'evt_b', user_id: null },
      { id: 'evt_z', user_id: OTHER },
    ],
  );
  assert.deepEqual(await store.countForUser(OWNER), { subscriptions: 0, checkouts: 0, events: 0 });
  assert.equal((await store.subscriptionsOf(OTHER)).length, 1);

  // Скрипт поддержки: тот же шаг; повтор — нули, без заметки.
  await subs.applyEvent({ event: event('evt_c', 'sub_c'), subscription: state(OWNER) });
  const offline: typeof fetch = () => Promise.reject(new Error('сеть в тесте не нужна'));
  const deps = { sql: sql.runner, secret: 'erase-pay-secret', fetchImpl: offline, log: () => {} };
  const dry = await runEraseAccount({ userId: OWNER, confirm: false }, deps);
  assert.match(dry.text, /- payments\n/);
  assert.match(dry.text, /подписки на тариф \(payment_subscriptions\): 1/);
  const done = await runEraseAccount({ userId: OWNER, confirm: true }, deps);
  assert.equal(done.report.complete, true, done.text);
  const step = done.report.steps.find((s) => s.name === PAYMENT_ERASURE_STEP)!;
  assert.deepEqual(
    step.items.map((item) => item.count),
    [1, 0, 1],
  );
  const again = await runEraseAccount({ userId: OWNER, confirm: true }, deps);
  const repeat = again.report.steps.find((s) => s.name === PAYMENT_ERASURE_STEP)!;
  assert.deepEqual(
    repeat.items.map((item) => item.count),
    [0, 0, 0],
  );
  assert.deepEqual(repeat.notes, []);
});

test('удаление аккаунта: подписки со списаниями отменяются у Dodo до удаления строк', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new PostgresPaymentStore(sql.runner, (run) => sql.db.transaction(run));
  const subs = new PaymentSubscriptions(store, { mode: () => 'sandbox' });
  const user = 'u-cancel-pay';
  await subs.applyEvent({ event: event('evt_c1', 'sub_c1'), subscription: state(user) });
  await subs.applyEvent({
    event: event('evt_c2', 'sub_c2'),
    subscription: state(user, { status: 'on_hold', graceUntil: new Date().toISOString() }),
  });
  await subs.applyEvent({
    event: event('evt_c3', 'sub_c3'),
    subscription: state(user, { status: 'cancelled' }),
  });
  await subs.applyEvent({
    event: { ...event('evt_c4', 'sub_c4'), mode: 'test' as const },
    subscription: state(user),
  });

  // Dodo не ответил — шаг падает до удаления: строки целы, отчёт неполный.
  const failing = new AccountErasure();
  registerPaymentErasure(failing, {
    sql: () => sql.runner,
    subscriptions: subs,
    cancelAtProvider: async () => {
      throw new Error('Dodo ответил 503');
    },
  });
  const failed = await eraseAccount(user, failing);
  assert.equal(failed.complete, false);
  assert.match(
    failed.steps[0]!.error ?? '',
    /Dodo не отменил подписку sub_c1 — подписки не удалены/,
  );
  assert.equal((await store.countForUser(user)).subscriptions, 4);
  assert.equal(subs.tierOf(user), 'growth');

  // Провайдер боевой: живые подписки отменены, тестовую им не отменить — заметка; отменённую не
  // трогаем (списаний по ней больше нет).
  const cancelled: string[] = [];
  const registry = new AccountErasure();
  registerPaymentErasure(registry, {
    sql: () => sql.runner,
    subscriptions: subs,
    cancelAtProvider: async (sub) => {
      if (sub.mode !== 'live') return false;
      cancelled.push(sub.id);
      return true;
    },
  });
  const report = await eraseAccount(user, registry);
  assert.equal(report.complete, true);
  assert.deepEqual(cancelled, ['sub_c1', 'sub_c2']);
  assert.deepEqual(report.steps[0]!.notes, [
    'подписок отменено у провайдера оплаты (Dodo): 2',
    'подписок со списаниями: 1 (sub_c4) — отменить у провайдера оплаты вручную (кабинет Dodo)',
  ]);
  assert.deepEqual(await store.countForUser(user), { subscriptions: 0, checkouts: 0, events: 0 });
  assert.equal(subs.tierOf(user), null);
});

test('до миграции 0025 удалять нечего; без базы — понятная ошибка', async (t) => {
  const registry = new AccountErasure();
  registerPaymentErasure(registry, { sql: () => null });
  assert.match(
    (await previewAccountErasure('u1', registry)).steps[0]!.error ?? '',
    /подписки не удалены/,
  );
  assert.equal((await eraseAccount('u1', registry)).complete, false);

  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const empty = new AccountErasure();
  registerPaymentErasure(empty, { sql: () => sql.runner });
  const report = await eraseAccount('u1', empty);
  assert.equal(report.complete, true);
  assert.deepEqual(
    report.steps[0]!.items.map((item) => item.count),
    [0, 0, 0],
  );
});

test('процесс сервера: шаг подписок зарегистрирован до шага решений', async () => {
  const { accountErasure } = await import('../platform/account-erasure.js');
  await import('../store/index.js');
  const names = accountErasure.registered();
  assert.ok(names.includes(PAYMENT_ERASURE_STEP));
  assert.ok(names.indexOf(PAYMENT_ERASURE_STEP) < names.indexOf('solutions'));
  // Оплата выключена (в тестах `PAYMENTS` не задан) — отменить нечем: заметка «вручную».
  const { cancelAtServerProvider } = await import('./runtime.js');
  assert.equal(await cancelAtServerProvider({ id: 'sub_1', mode: 'live' }), false);
});
