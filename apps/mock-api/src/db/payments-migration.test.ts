import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0025 (docs/payments-core/0025_payments.proposal.sql, docs/PAYMENTS_CORE.md, раздел 4) одобрена
// владельцем 17.12.2026 как предложено. Тест: запись в списке дословно совпадает с предложением;
// в Postgres — ограничения, индексы, доступ только серверу, откат и повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/payments-core/${name}`, import.meta.url), 'utf8');
const proposal = doc('0025_payments.proposal.sql');
const rollback = doc('0025_payments.rollback.sql');
const MARKER = 'CREATE TABLE payment_subscriptions (';
const TABLES = ['payment_checkouts', 'payment_events', 'payment_subscriptions'];

test('0025: после 0024, перед 0026, текст дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0025_payments');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0024_bot_reply_drafts');
  assert.equal(MIGRATIONS[index + 1]?.id, '0026_telegram_business');
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
  // Только новые таблицы: существующие не меняются.
  assert.doesNotMatch(entry.sql, /ALTER TABLE (?!payment_)|DROP |UPDATE |DELETE /);
});

test('0025 в Postgres: CHECK, первичные ключи, индексы, доступ только серверу; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = (text: string) => sql.runner.query(text, []);
  const rejects = async (label: string, text: string, constraint: string) => {
    await assert.rejects(
      () => q(text),
      (error: Error) => error.message.includes(constraint),
      label,
    );
  };
  const subscription = (
    id: string,
    { mode = 'test', tier = 'growth', status = 'active', provider = 'dodo' } = {},
  ) =>
    `INSERT INTO payment_subscriptions
       (id, provider, mode, user_id, customer_id, tier, status, last_event_at)
     VALUES ('${id}', '${provider}', '${mode}', 'u1', 'cus_1', '${tier}', '${status}', now())`;
  const event = (id: string, { outcome = 'applied', mode = 'test' } = {}) =>
    `INSERT INTO payment_events (id, provider, mode, type, occurred_at, subscription_id, user_id, outcome)
     VALUES ('${id}', 'dodo', '${mode}', 'subscription.active', now(), 'sub_1', 'u1', '${outcome}')`;
  const checkout = (id: string, tier = 'start') =>
    `INSERT INTO payment_checkouts (session_id, provider, mode, user_id, tier)
     VALUES ('${id}', 'dodo', 'test', 'u1', '${tier}')`;

  await q(subscription('sub_1'));
  await rejects('та же подписка дважды', subscription('sub_1'), 'payment_subscriptions_pkey');
  await rejects('чужой провайдер', subscription('sub_2', { provider: 'stripe' }), 'provider_check');
  await rejects('неизвестный режим', subscription('sub_2', { mode: 'prod' }), 'mode_check');
  await rejects('неизвестный тариф', subscription('sub_2', { tier: 'gold' }), 'tier_check');
  await rejects('неизвестный статус', subscription('sub_2', { status: 'trial' }), 'status_check');
  await rejects('пустой id', subscription(''), 'id_check');
  for (const status of [
    'pending',
    'past_due',
    'on_hold',
    'paused',
    'cancelled',
    'failed',
    'expired',
  ]) {
    await q(subscription(`sub_${status}`, { status }));
  }

  await q(event('evt_1'));
  await rejects('повтор события', event('evt_1'), 'payment_events_pkey');
  await rejects('неизвестный исход', event('evt_2', { outcome: 'done' }), 'outcome_check');
  for (const outcome of ['stale', 'ignored', 'unmatched']) {
    await q(event(`evt_${outcome}`, { outcome }));
  }
  const [summary] = await q(`SELECT summary FROM payment_events WHERE id = 'evt_1'`);
  assert.deepEqual(summary?.summary, {});

  await q(checkout('cks_1'));
  await rejects('та же ссылка дважды', checkout('cks_1'), 'payment_checkouts_pkey');
  await rejects('неизвестный тариф ссылки', checkout('cks_2', 'gold'), 'tier_check');

  // Доступ только серверу: роли API Supabase (если есть) прав не получают; RLS включён.
  const grants = await q(
    `SELECT grantee FROM information_schema.role_table_grants
      WHERE table_schema = current_schema() AND table_name LIKE 'payment_%'
        AND grantee IN ('anon', 'authenticated')`,
  );
  assert.equal(grants.length, 0);
  const rls = await q(
    `SELECT relname, relrowsecurity FROM pg_class
      WHERE relname LIKE 'payment_%' AND relkind = 'r'
        AND relnamespace = current_schema()::regnamespace ORDER BY relname`,
  );
  assert.deepEqual(
    rls.map((row) => [row.relname, row.relrowsecurity]),
    TABLES.map((name) => [name, true]),
  );

  // Откат дважды подряд и повторное применение.
  await q(rollback);
  await q(rollback);
  const tables = await q(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name LIKE 'payment_%'`,
  );
  assert.equal(tables.length, 0);
  await q(proposal);
  const indexes = await q(
    `SELECT indexname FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename LIKE 'payment_%' ORDER BY indexname`,
  );
  assert.deepEqual(
    indexes.map((row) => row.indexname),
    [
      'payment_checkouts_pkey',
      'payment_checkouts_user',
      'payment_events_pkey',
      'payment_events_subscription',
      'payment_events_unmatched',
      'payment_subscriptions_grace',
      'payment_subscriptions_pkey',
      'payment_subscriptions_user',
    ],
  );
});
