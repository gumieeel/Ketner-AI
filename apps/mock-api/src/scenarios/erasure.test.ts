import assert from 'node:assert/strict';
import test from 'node:test';
import type { SqlRunner } from '../code/postgres-driver.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { AccountErasure, eraseAccount } from '../platform/account-erasure.js';
import { runEraseAccount } from '../scripts/erase-account.js';
import { openTestSql } from '../testing/sql.js';
import { registerScenarioErasure } from './erasure.js';

/** Удаление аккаунта: пяти таблиц сценариев у него не остаётся, чужие строки целы. */

const TABLES = ['scenarios', 'scenario_versions', 'scenario_runs', 'ai_actions', 'inbound_hooks'];
const id = (prefix: string, letter: string) => `${prefix}${letter.repeat(24)}`;

async function seed(q: SqlRunner['query'], user: string, letter: string) {
  const agent = `sol-${letter}`;
  const scenario = id('sc', letter);
  await q(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ($1, $2, 'customer_bot', 'draft', 'Салон', 1, 'support_bot')`,
    [agent, user],
  );
  await q(
    `INSERT INTO scenarios (id, user_id, agent_id, name, status, source, current_version)
     VALUES ($1, $2, $3, 'Заявки', 'draft', 'described', 1)`,
    [scenario, user, agent],
  );
  await q(
    `INSERT INTO scenario_versions (scenario_id, number, spec, request, created_by)
     VALUES ($1, 1, '{}', 'заявки — в таблицу', 'ai')`,
    [scenario],
  );
  await q(
    `INSERT INTO scenario_runs (id, user_id, scenario_id, scenario_version, mode, event_key, status, data)
     VALUES ($1, $2, $3, 1, 'live', 'form:1', 'queued', '{"event.name":"Клиент"}')`,
    [id('sr', letter), user, scenario],
  );
  await q(
    `INSERT INTO ai_actions (id, user_id, agent_id, scenario_id, run_id, origin, action, status, details)
     VALUES ($1, $2, $3, $4, $5, 'scenario', 'owner.notify', 'done', '{"name":"Клиент"}')`,
    [id('ac', letter), user, agent, scenario, id('sr', letter)],
  );
  await q(
    `INSERT INTO inbound_hooks (id, user_id, agent_id, kind, secret_hash, status)
     VALUES ($1, $2, $3, 'tilda', $4, 'waiting')`,
    [id('wh', letter), user, agent, letter.repeat(64)],
  );
  // Действие без агента и сценария (команда владельца): каскадом его не достать.
  await q(
    `INSERT INTO ai_actions (id, user_id, origin, action, status, details)
     VALUES ($1, $2, 'command', 'message.send', 'done', '{"name":"Клиент"}')`,
    [id('ac', letter === 'a' ? 'c' : 'd'), user],
  );
}

test('удаление аккаунта стирает все пять таблиц сценариев и не трогает чужие', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = sql.runner.query;
  await q(`CREATE TABLE IF NOT EXISTS ketner_docs (
    namespace text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (namespace, id))`);
  await seed(q, 'u-a', 'a');
  await seed(q, 'u-b', 'b');
  const left = async () => {
    const counts: Record<string, number> = {};
    for (const table of TABLES) {
      counts[table] = (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n;
    }
    return counts;
  };
  const both = await left();
  assert.deepEqual(Object.values(both), [2, 2, 2, 4, 2]);

  // Как на деле: скрипт поддержки, сначала сводка без удаления.
  const deps = { sql: sql.runner, secret: 'erase-scenarios-test-secret', log: () => {} };
  const dry = await runEraseAccount({ userId: 'u-a', confirm: false }, deps);
  assert.match(dry.text, /журнал действий ИИ \(ai_actions\): 2/);
  assert.match(dry.text, /адреса для заявок с форм \(inbound_hooks\): 1/);
  assert.doesNotMatch(dry.text, /Клиент/);
  assert.deepEqual(await left(), both);

  const done = await runEraseAccount({ userId: 'u-a', confirm: true }, deps);
  assert.equal(done.report.complete, true, done.text);
  const step = done.report.steps.find((item) => item.name === 'scenarios');
  assert.deepEqual(
    step?.items.map((item) => item.count),
    [1, 1, 1, 2, 1],
  );
  assert.deepEqual(Object.values(await left()), [1, 1, 1, 2, 1]);
  for (const table of ['scenarios', 'scenario_runs', 'ai_actions', 'inbound_hooks']) {
    const rows = await q(`SELECT 1 FROM ${table} WHERE user_id = 'u-a'`);
    assert.equal(rows.length, 0, table);
  }
});

test('стирание без других шагов: решения ещё на месте, строк сценариев уже нет', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const registry = new AccountErasure();
  registerScenarioErasure(registry, { sql: () => sql.runner });
  // До миграции 0029 удалять нечего, и это не ошибка.
  assert.equal((await eraseAccount('u-a', registry)).complete, true);

  await runMigrations(sql.db, MIGRATIONS);
  await seed(sql.runner.query, 'u-a', 'a');
  assert.equal((await eraseAccount('u-a', registry)).complete, true);
  for (const table of TABLES) {
    assert.equal((await sql.runner.query(`SELECT 1 FROM ${table}`)).length, 0, table);
  }
  assert.equal((await sql.runner.query(`SELECT 1 FROM solutions`)).length, 1);
});

test('базы нет — отчёт неполный, а не «удалено»', async () => {
  const registry = new AccountErasure();
  registerScenarioErasure(registry, { sql: () => null });
  assert.equal((await eraseAccount('u-a', registry)).complete, false);
});
