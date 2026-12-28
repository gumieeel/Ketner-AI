import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0029 (docs/core-v3/0029_scenarios.proposal.sql, docs/CORE_V3.md, раздел 9.1) одобрена 24.12.2026
// (#276). Тест: запись в списке дословно совпадает с предложением; в Postgres — ограничения,
// каскады, чужой владелец, журнал исполнений, доступ; откат и повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/core-v3/${name}`, import.meta.url), 'utf8');
const proposal = doc('0029_scenarios.proposal.sql');
const rollback = doc('0029_scenarios.rollback.sql');
const MARKER = '-- 1. Сценарий:';
const TABLES = ['scenarios', 'scenario_versions', 'scenario_runs', 'ai_actions', 'inbound_hooks'];

const id = (prefix: string, letter: string) => `${prefix}${letter.repeat(24)}`;
const SC = id('sc', 'a');
const SR = id('sr', 'a');
const AC = id('ac', 'a');

test('0029: после 0028, перед 0030, текст дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0029_scenarios');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0028_email_triage');
  assert.equal(MIGRATIONS[index + 1]?.id, '0030_business_facts');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).trimEnd();
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).trimEnd(), reviewed);
  // Обратные косые черты регулярных выражений не потерялись в шаблонной строке.
  assert.ok(entry.sql.includes(String.raw`'^[a-z]+\.[a-z_]+$'`));
});

test('0029 в Postgres: сценарии, запуски, журнал, адреса форм; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key|invalid input/, label);

  for (const [agent, user] of [
    ['sol-a', 'u-a'],
    ['sol-b', 'u-b'],
  ]) {
    await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
             VALUES ('${agent}', '${user}', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`);
  }
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-a', 'sol-a', 'u-a', 'tg:1')`);

  // 1. Сценарии.
  const scenario = (key: string, user = 'u-a', agent = 'sol-a') =>
    `INSERT INTO scenarios (id, user_id, agent_id, name, status, source, current_version)
     VALUES ('${key}', '${user}', '${agent}', 'Заявки с сайта', 'draft', 'described', 1)`;
  await q(scenario(SC));
  await rejects('чужой агент', scenario(id('sc', 'b'), 'u-a', 'sol-b'));
  await rejects('неверный id', scenario('sc-short'));
  const set = (change: string) => `UPDATE scenarios SET ${change} WHERE id = '${SC}'`;
  await rejects('включён без версии', set(`status = 'active'`));
  await rejects('версия без события', set(`active_version = 1`));
  await rejects('пауза без причины', set(`status = 'paused'`));
  await rejects('причина без паузы', set(`paused_reason = 'owner'`));
  await rejects('запуск по времени у выключенного', set(`next_fire_at = now()`));
  await rejects('событие не из словаря по форме', set(`active_version = 1, active_event = 'x'`));
  await q(set(`status = 'active', active_version = 1, active_event = 'form.submitted'`));

  // 2. Версии.
  const version = (number: number, spec: string) =>
    `INSERT INTO scenario_versions (scenario_id, number, spec, created_by)
     VALUES ('${SC}', ${number}, '${spec}', 'ai')`;
  await q(version(1, '{"schemaVersion":1}'));
  await rejects('та же версия второй раз', version(1, '{}'));
  await rejects('сценарий не объектом', version(2, '[]'));
  await rejects('слишком большой', version(2, JSON.stringify({ a: 'x'.repeat(33_000) })));
  await rejects('токен внутри', version(2, JSON.stringify({ a: `sk-${'a1B2'.repeat(10)}` })));

  // 3. Запуски: повтор события — не второй запуск; проба с боевым запуском не путается.
  const run = (key: string, mode = 'live', event = 'form:1', user = 'u-a', number = 1) =>
    `INSERT INTO scenario_runs (id, user_id, scenario_id, scenario_version, mode, event_key,
       conversation_id, status)
     VALUES ('${key}', '${user}', '${SC}', ${number}, '${mode}', '${event}', 'conv-a', 'queued')`;
  await q(run(SR));
  await rejects('повтор события', run(id('sr', 'b')));
  await q(run(id('sr', 'b'), 'trial'));
  await rejects('чужой владелец', run(id('sr', 'c'), 'live', 'form:2', 'u-b'));
  await rejects('несуществующая версия', run(id('sr', 'c'), 'live', 'form:2', 'u-a', 9));
  const setRun = (change: string) => `UPDATE scenario_runs SET ${change} WHERE id = '${SR}'`;
  await rejects('выполняется без аренды', setRun(`status = 'running'`));
  await rejects('ждёт время без срока', setRun(`status = 'waiting_time'`));
  await rejects('завершён без времени', setRun(`status = 'done'`));
  await rejects('11 попыток', setRun(`attempts = 11`));
  await q(setRun(`status = 'running', lease_until = now() + interval '1 minute'`));
  // Аренда достаётся одному: второй обработчик строк не находит.
  const lease = () =>
    q(`UPDATE scenario_runs SET status = 'running', lease_until = now() + interval '1 minute'
       WHERE id = '${id('sr', 'b')}' AND status = 'queued' RETURNING id`);
  assert.equal((await lease()).length, 1);
  assert.equal((await lease()).length, 0);

  // 4. Журнал: один шаг запуска — одно действие.
  const action = (key: string, step: string, extra = `'done', NULL`) =>
    `INSERT INTO ai_actions (id, user_id, agent_id, scenario_id, run_id, conversation_id, origin,
       step_key, action, status, decision_until)
     VALUES ('${key}', 'u-a', 'sol-a', '${SC}', '${SR}', 'conv-a', 'scenario', '${step}',
       'sheet.append_row', ${extra})`;
  await q(action(AC, 'row'));
  await rejects('второе действие того же шага', action(id('ac', 'b'), 'row'));
  await q(action(id('ac', 'b'), 'ask:1'));
  await q(action(id('ac', 'c'), 'ask:2'));
  await rejects('ждёт решения без срока', action(id('ac', 'd'), 'hello', `'waiting_owner', NULL`));
  const setAction = (change: string) => `UPDATE ai_actions SET ${change} WHERE id = '${AC}'`;
  await rejects('отменено без времени', setAction(`status = 'undone'`));
  await rejects('отмена без срока', setAction(`undo = 'full'`));
  await rejects('проба засчитана в тариф', setAction(`trial = true, counted = true`));
  await rejects('ссылка не https', setAction(`target_url = 'http://example.com'`));
  await q(setAction(`undo = 'full', undo_until = now() + interval '30 days', counted = true`));

  // 5. Адреса форм: в базе — отпечаток секрета.
  const hook = (key: string, hash: string, user = 'u-a') =>
    `INSERT INTO inbound_hooks (id, user_id, agent_id, kind, secret_hash, status)
     VALUES ('${key}', '${user}', 'sol-a', 'tilda', '${hash}', 'waiting')`;
  await q(hook(id('wh', 'a'), 'a'.repeat(64)));
  await rejects('секрет вместо отпечатка', hook(id('wh', 'b'), 'my-secret'));
  await rejects('чужой агент', hook(id('wh', 'b'), 'b'.repeat(64), 'u-b'));
  await rejects('подключён без заявки', `UPDATE inbound_hooks SET status = 'connected'`);

  // 6–7. Технический журнал: форма исполнения сценария и кто разрешил действие.
  const execution = (key: string, kind: string, trigger: string, ref: string) =>
    `INSERT INTO executions (id, user_id, solution_id, kind, trigger_kind, trigger_ref, status,
       trace_id, idempotency_key)
     VALUES ('${key}', 'u-b', 'sol-b', '${kind}', '${trigger}', '${ref}', 'running',
       '${key.padEnd(32, '0')}', '${key}')`;
  await q(execution('ex1', 'scenario', 'scenario_event', `action:${AC}`));
  await rejects(
    'сценарий с чужим поводом',
    execution('ex2', 'scenario', 'webhook', `action:${AC}`),
  );
  await rejects('ссылка не на действие', execution('ex2', 'scenario', 'scenario_event', 'lead:1'));
  await q(execution('ex3', 'delivery', 'lead_created', 'lead:1'));

  // Удалён разговор — удалены его запуски (в них данные клиента); строка журнала остаётся.
  await q(`DELETE FROM bot_conversations WHERE id = 'conv-a'`);
  assert.equal((await q(`SELECT 1 FROM scenario_runs`)).length, 0);
  const [kept] = await q(`SELECT run_id, conversation_id, scenario_id FROM ai_actions
                          WHERE id = '${AC}'`);
  assert.deepEqual({ ...kept }, { run_id: null, conversation_id: null, scenario_id: SC });
  // Удалён агент — нет сценариев, версий и адресов; строки журнала остаются для счёта тарифа.
  await q(`DELETE FROM solutions WHERE id = 'sol-a'`);
  for (const table of ['scenarios', 'scenario_versions', 'inbound_hooks']) {
    assert.equal((await q(`SELECT 1 FROM ${table}`)).length, 0, table);
  }
  assert.equal((await q(`SELECT 1 FROM ai_actions WHERE agent_id IS NULL`)).length, 3);

  // Доступ только серверу.
  const rls = await q<{ relrowsecurity: boolean }>(
    `SELECT relrowsecurity FROM pg_class WHERE relnamespace = current_schema()::regnamespace
     AND relname IN (${TABLES.map((name) => `'${name}'`).join(', ')})`,
  );
  assert.equal(rls.length, TABLES.length);
  assert.ok(rls.every((row) => row.relrowsecurity));

  // Откат при живых строках технического журнала и повторное применение.
  await q(rollback);
  const tables = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema()
     AND table_name IN (${TABLES.map((name) => `'${name}'`).join(', ')})`,
  );
  assert.equal(tables.length, 0);
  assert.deepEqual(
    (await q<{ id: string }>(`SELECT id FROM executions`)).map((row) => row.id),
    ['ex3'],
  );
  await assert.rejects(
    () => q(execution('ex4', 'scenario', 'scenario_event', `action:${AC}`)),
    /executions_(kind|trigger_kind)_check/,
  );
  await q(proposal);
  await q(execution('ex4', 'scenario', 'scenario_event', `action:${AC}`));
});
