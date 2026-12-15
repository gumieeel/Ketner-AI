import assert from 'node:assert/strict';
import test from 'node:test';
import type { SqlRunner } from '../code/postgres-driver.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import {
  AccountErasure,
  eraseAccount,
  previewAccountErasure,
} from '../platform/account-erasure.js';
import { UNREGISTERED_ACCOUNT_DATA } from '../platform/account-erasure-setup.js';
import { runEraseAccount } from '../scripts/erase-account.js';
import { openTestSql } from '../testing/sql.js';
import {
  IMPLEMENTATION_REQUEST_ERASURE_STEP,
  registerImplementationRequestErasure,
} from './erasure.js';

/**
 * Заявки на внедрение удаляются с аккаунтом (решение владельца 15.12.2026): строки
 * `implementation_requests` и журнал о них; чужие заявки и журнал версий цен не тронуты.
 */

const OWNER = 'u-erase-req';
const OTHER = 'u-keep-req';

async function seedRequest(q: SqlRunner['query'], id: string, user: string) {
  await q(
    `INSERT INTO implementation_requests
       (id, user_id, analysis_id, estimate_id, scope, status, pricing_version, data)
     VALUES ($1, $2, NULL, 'est-1', 'combined', 'new', 1,
       '{"contact":{"name":"Анна","phone":"+7 700 000 00 00"}}'::jsonb)`,
    [id, user],
  );
  for (const action of ['created', 'customer_cancel']) {
    await q(
      `INSERT INTO pricing_audit_log (id, entity_type, entity_id, actor_id, action, next)
       VALUES ($1, 'request', $2, $3, $4, '{"status":"new"}'::jsonb)`,
      [`log-${id}-${action}`, id, user, action],
    );
  }
}

test('удаление аккаунта: заявок на внедрение и журнала о них не осталось, чужие целы', async (t) => {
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
  const q: SqlRunner['query'] = (text, params) => sql.runner.query(text, params ?? []);
  await q(
    `INSERT INTO pricing_versions (version, config, catalog, created_by) VALUES (1, '{}', '{}', 'admin')`,
  );
  await q(
    `INSERT INTO pricing_audit_log (id, entity_type, entity_id, actor_id, action)
     VALUES ('log-v1', 'pricing_version', '1', 'admin', 'created')`,
  );
  await seedRequest(q, 'req-a', OWNER);
  await seedRequest(q, 'req-b', OWNER);
  await seedRequest(q, 'req-z', OTHER);

  const count = async (text: string, params: unknown[] = []) =>
    Number((await q<{ n: number }>(text, params))[0]!.n);
  const requestsOf = (user: string) =>
    count(`SELECT count(*)::int AS n FROM implementation_requests WHERE user_id = $1`, [user]);
  const auditOf = (id: string) =>
    count(`SELECT count(*)::int AS n FROM pricing_audit_log WHERE entity_id = $1`, [id]);

  const offline: typeof fetch = () => Promise.reject(new Error('сеть в тесте не нужна'));
  const deps = { sql: sql.runner, secret: 'erase-req-secret', fetchImpl: offline, log: () => {} };

  const dry = await runEraseAccount({ userId: OWNER, confirm: false }, deps);
  assert.match(dry.text, /- implementation_requests\n/);
  assert.match(dry.text, /заявки на внедрение \(implementation_requests\): 2/);
  assert.match(dry.text, /журнал заявок \(pricing_audit_log\): 4/);
  assert.doesNotMatch(dry.text, /- Анализ задачи[^\n]*implementation_requests/);
  assert.equal(await requestsOf(OWNER), 2, 'проверка ничего не удаляет');

  const done = await runEraseAccount({ userId: OWNER, confirm: true }, deps);
  assert.equal(done.report.complete, true, done.text);
  const step = done.report.steps.find((s) => s.name === IMPLEMENTATION_REQUEST_ERASURE_STEP)!;
  assert.deepEqual(
    step.items.map((item) => item.count),
    [2, 4],
  );

  assert.equal(await requestsOf(OWNER), 0);
  assert.equal(await auditOf('req-a'), 0);
  assert.equal(await auditOf('req-b'), 0);
  assert.equal(await requestsOf(OTHER), 1);
  assert.equal(await auditOf('req-z'), 2);
  assert.equal(await auditOf('1'), 1, 'журнал версий цен не тронут');

  const again = await runEraseAccount({ userId: OWNER, confirm: true }, deps);
  assert.equal(again.report.complete, true);
  assert.match(again.text, /заявки на внедрение \(implementation_requests\): 0/);
});

test('без базы шаг заявок падает с понятной ошибкой', async () => {
  const registry = new AccountErasure();
  registerImplementationRequestErasure(registry, { sql: () => null });
  assert.match(
    (await previewAccountErasure('u1', registry)).steps[0]!.error ?? '',
    /заявки на внедрение не удалены/,
  );
  const report = await eraseAccount('u1', registry);
  assert.equal(report.complete, false);
});

test('процесс сервера: шаг заявок зарегистрирован, в ручном списке заявок нет', async () => {
  const { accountErasure } = await import('../platform/account-erasure.js');
  await import('../store/index.js');
  assert.ok(accountErasure.registered().includes(IMPLEMENTATION_REQUEST_ERASURE_STEP));
  const where = UNREGISTERED_ACCOUNT_DATA.map((item) => item.where).join('\n');
  assert.doesNotMatch(where, /implementation_requests/);
});
