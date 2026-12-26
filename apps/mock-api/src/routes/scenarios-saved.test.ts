import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { PostgresBuilderStore } from '../builder/store.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import type { ConnectionId } from '../scenarios/catalog.js';
import type { ScenarioSpec } from '../scenarios/format.js';
import { activeScenarioLimit, freeScenarioEnabled } from '../scenarios/limits.js';
import { createScenarioRuntime } from '../scenarios/runtime.js';
import { starterScenario } from '../scenarios/starters.js';
import { ScenarioStore } from '../scenarios/store.js';
import { createFakeScenarioSheets } from '../testing/fake-scenario-sheets.js';
import { openTestSql } from '../testing/sql.js';
import { createScenariosRouter } from './scenarios.js';
import { TRIALS_PER_DAY } from './scenarios-saved.js';

/** Путь владельца по HTTP: сохранить → проба → включить → журнал → отмена. База настоящая. */

const spec = (more: Partial<ScenarioSpec> = {}): ScenarioSpec => ({
  schemaVersion: 1,
  name: 'Заявки с сайта',
  event: { type: 'form.submitted' },
  steps: [
    {
      key: 'row',
      do: 'sheet.append_row',
      values: [{ column: 'Имя', value: '{event.name}' }],
      approval: 'auto',
    },
    { key: 'tell', do: 'owner.notify', include: ['event.name'] },
  ],
  ...more,
});

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const letter of ['a', 'b']) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
      [`sol-${letter}`, `u-${letter}`],
    );
  }
  const store = new ScenarioStore(sql.runner);
  const google = createFakeScenarioSheets();
  const sent: string[] = [];
  const state = { limit: 1, sheet: true, form: true, store: true, enabled: true, crmOpen: false };
  const runtime = createScenarioRuntime({
    store: () => (state.store ? store : null),
    enabled: () => state.enabled,
    siteUrl: () => 'https://example.com',
    sheets: {
      withSheet: async (_userId, run) => ({
        ok: true,
        value: await run({ accessToken: 'token', spreadsheetId: 'sheet-1' }),
      }),
    },
    notice: {
      ownerEmail: () => null,
      telegram: {
        canNotify: () => true,
        notifyOwner: async (_userId, html) => sent.push(html),
      },
      log: () => undefined,
    },
    fetchImpl: google.fetchImpl,
    crm: { access: async () => 'disconnected' },
  });
  const connected: Partial<Record<ConnectionId, (userId: string) => boolean>> = {
    google_sheet: () => state.sheet,
    owner_notice: () => true,
    site_form: () => state.form,
    crm: () => false,
  };
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createScenariosRouter({
      enabledFor: () => state.enabled,
      gateway: () => ({ stream: async () => assert.fail('модель не нужна') }),
      solutions: () => null,
      callerOf: () => null,
      saved: {
        runtime,
        agentExists: async (userId, agentId) => agentId === `sol-${userId.slice(2)}`,
        connected,
        openTo: (_userId, connection) => connection !== 'crm' || state.crmOpen,
        limitOf: () => state.limit,
        trialWaitMs: 1_000,
      },
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}/scenarios`;
  const call = async (method: string, path: string, body?: unknown, user = 'u-a') => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-user': user },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    // Форма ответа проверяется в самих тестах.
    const json = (text ? JSON.parse(text) : null) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: json, code: json?.error?.code as string | undefined };
  };
  const save = async (of: ScenarioSpec = spec()) => {
    const saved = await call('POST', '', { agentId: 'sol-a', spec: of });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    return saved.body;
  };
  const example = { name: 'Айгерим', contact: '+7 700 000 00 00' };
  const trial = (id: string, number = 1, user = 'u-a') =>
    call('POST', `/${id}/trial`, { number, example }, user);
  return { sql, store, state, sent, google, connected, runtime, call, save, trial };
}

test('путь целиком: сохранить, проба, включить, журнал, убрать строку', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { call, save, trial } = env;
  const { scenario, current } = await save();
  assert.equal(scenario.status, 'draft');
  assert.equal(scenario.userId, undefined);
  assert.deepEqual(current.blockers, {
    unsupportedSteps: [],
    unsupportedConnections: [],
    connect: [],
  });
  const enable = () =>
    call('POST', `/${scenario.id}/enable`, { version: scenario.version, number: 1 });
  assert.equal((await enable()).code, 'trial_required');

  const tried = await trial(scenario.id);
  assert.equal(tried.status, 200);
  assert.deepEqual([tried.body.passed, tried.body.status], [true, 'done']);
  assert.equal(tried.body.actions.length, 2);
  assert.match(env.sent[0]!, /^<b>Проба: /);

  const on = await enable();
  assert.equal(on.body.scenario.status, 'active');
  assert.equal((await enable()).code, 'scenario_changed');
  assert.deepEqual((await call('GET', '')).body.active, { count: 1, limit: 1 });

  const journal = (await call('GET', '/actions')).body;
  assert.equal(journal.next, null);
  const row = journal.actions.find((item: { stepKey: string }) => item.stepKey === 'row');
  assert.ok(row.undo && row.trial && row.targetUrl);
  assert.equal(row.targetRef, undefined);
  assert.equal((await call('POST', `/actions/${row.id}/undo`, {}, 'u-b')).code, 'undo_unavailable');
  assert.equal((await call('POST', `/actions/${row.id}/undo`)).body.action.status, 'undone');
  assert.equal((await call('POST', `/actions/${row.id}/undo`)).code, 'undo_unavailable');

  assert.equal((await call('POST', `/${scenario.id}/pause`)).body.scenario.pausedReason, 'owner');
  assert.equal((await call('DELETE', `/${scenario.id}`)).status, 204);
  assert.equal((await call('GET', `/${scenario.id}`)).status, 404);
});

test('чужое: ни прочитать, ни изменить, ни сохранить к чужому агенту', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { call, save, trial } = env;
  const { scenario } = await save();
  const path = `/${scenario.id}`;
  assert.equal((await call('POST', '', { agentId: 'sol-b', spec: spec() })).status, 404);
  assert.equal((await call('GET', path, undefined, 'u-b')).status, 404);
  assert.equal((await call('PUT', path, { version: 1, spec: spec() }, 'u-b')).status, 404);
  assert.equal((await trial(scenario.id, 1, 'u-b')).status, 404);
  assert.equal(
    (await call('POST', `${path}/enable`, { version: 1, number: 1 }, 'u-b')).status,
    404,
  );
  assert.equal((await call('POST', `${path}/pause`, {}, 'u-b')).status, 404);
  assert.equal((await call('DELETE', path, undefined, 'u-b')).status, 404);
  assert.deepEqual((await call('GET', '', undefined, 'u-b')).body.scenarios, []);
  assert.deepEqual((await call('GET', '/actions', undefined, 'u-b')).body.actions, []);
});

test('«писать клиенту самому» из запроса не принимается ни при сохранении, ни при правке', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { call, save } = env;
  const auto = spec({
    steps: [{ key: 'hello', do: 'message.send', write: 'Поздоровайся', approval: 'auto' }],
  });
  const { scenario, current } = await save(auto);
  assert.ok(current.eventFields.length > 0, 'есть что вписать в пример для пробы');
  assert.ok(current.eventFields.every((field: { label: string }) => field.label !== ''));
  assert.equal(current.spec.steps[0].approval, 'owner');
  const edited = await call('PUT', `/${scenario.id}`, { version: scenario.version, spec: auto });
  assert.equal(edited.body.current.spec.steps[0].approval, 'owner');
  assert.equal(edited.body.current.number, 2);
  const late = await call('PUT', `/${scenario.id}`, { version: scenario.version, spec: auto });
  assert.equal(late.code, 'scenario_changed');
  assert.equal((await call('PUT', `/${scenario.id}`, { version: 2, spec: {} })).status, 400);
});

test('включение: причины отказа названы, лимит тарифа считается без самого сценария', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { call, save, trial, state, connected } = env;
  const site = (await save(starterScenario('site_leads'))).scenario;
  const refused = await trial(site.id);
  assert.equal(refused.code, 'not_supported_yet');
  assert.deepEqual(refused.body.error.details.unsupportedSteps, ['hello']);
  assert.equal(env.google.state.writes, 0);

  const { scenario } = await save();
  await trial(scenario.id);
  const enable = (id: string, version: number) =>
    call('POST', `/${id}/enable`, { version, number: 1 });
  state.sheet = false;
  const connect = await enable(scenario.id, 1);
  assert.deepEqual(
    [connect.code, connect.body.error.details],
    ['connection_required', { connect: ['google_sheet'] }],
  );
  state.sheet = true;
  const { site_form: form } = connected;
  delete connected.site_form;
  assert.equal((await enable(scenario.id, 1)).code, 'not_supported_yet', 'приёма форм ещё нет');
  connected.site_form = form!;

  state.limit = 0;
  assert.equal((await enable(scenario.id, 1)).status, 402);
  state.limit = 1;
  assert.equal((await enable(scenario.id, 1)).status, 200);
  const second = (await save()).scenario;
  await trial(second.id);
  assert.equal((await enable(second.id, 1)).code, 'scenario_limit');
  // Новая версия уже работающего сценария второго места не занимает.
  await call('PUT', `/${scenario.id}`, { version: 2, spec: spec({ name: 'Иначе' }) });
  await trial(scenario.id, 2);
  const again = await call('POST', `/${scenario.id}/enable`, { version: 3, number: 2 });
  assert.equal(again.body.scenario?.activeVersion, 2, JSON.stringify(again.body));
});

test('пробы: одновременно одна; сервис медлит — ответ не ждёт, проба доделается сама', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { call, save, trial, google, store } = env;
  const { scenario } = await save();
  google.state.writeDelayMs = 1_500;
  const both = await Promise.all([trial(scenario.id), trial(scenario.id)]);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 409]);
  const shown = both.find((answer) => answer.status === 200)!.body;
  assert.equal(shown.status, 'running');
  assert.equal(shown.passed, false);
  for (let tries = 0; tries < 100; tries += 1) {
    if ((await store.versionOf('u-a', scenario.id, 1))?.trialPassedAt) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  google.state.writeDelayMs = 0;
  assert.equal((await call('GET', '/actions')).body.actions.length, 2);
  assert.equal(await store.trialsToday('u-a'), 1);
  assert.equal((await trial(scenario.id)).status, 200);
});

test('проб в сутки — не больше предела; журнал листается', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { call, save, trial } = env;
  const { scenario } = await save();
  for (let n = 0; n < TRIALS_PER_DAY; n += 1) assert.equal((await trial(scenario.id)).status, 200);
  assert.equal((await trial(scenario.id)).status, 429);
  assert.equal(env.sent.length, TRIALS_PER_DAY);
  assert.equal((await call('GET', '/actions')).body.actions.length, TRIALS_PER_DAY * 2);
  for (const before of ['x', '2026-12-24,нет', 'вчера,ac1']) {
    const page = await call('GET', `/actions?before=${encodeURIComponent(before)}`);
    assert.equal(page.status, 400, before);
  }
});

test('нет базы — 503; закрыто — запуски стоят, а срок хранения соблюдается', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { call, save, trial, state, runtime, sql, store } = env;
  const { scenario } = await save();
  await trial(scenario.id);
  await store.startRun({
    userId: 'u-a',
    scenarioId: scenario.id,
    scenarioVersion: 1,
    mode: 'trial',
    eventKey: 'waiting',
    data: {},
  });
  await sql.runner.query(
    `UPDATE scenario_runs SET finished_at = now() - interval '31 days' WHERE finished_at IS NOT NULL`,
  );
  state.enabled = false;
  await runtime.sweep();
  const left = await sql.runner.query<{ event_key: string; status: string }>(
    `SELECT event_key, status FROM scenario_runs`,
  );
  assert.deepEqual(
    left.map((run) => [run.event_key, run.status]),
    [['waiting', 'queued']],
  );
  assert.equal((await call('GET', '')).status, 503);
  state.enabled = true;
  state.store = false;
  assert.equal((await call('GET', '')).status, 503);
});

test('удалили разговор или агента — данных клиента в журнале нет, чужое цело', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { sql, store } = env;
  const builder = new PostgresBuilderStore(sql.runner);
  const action = async (letter: 'a' | 'b', conversationId: string) => {
    await sql.runner.query(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id) VALUES ($1, $2, $3, $1)`,
      [conversationId, `sol-${letter}`, `u-${letter}`],
    );
    const scenario = await store.create({
      userId: `u-${letter}`,
      agentId: `sol-${letter}`,
      spec: spec(),
      source: 'starter',
      createdBy: 'starter',
    });
    const run = (await store.startRun({
      userId: `u-${letter}`,
      scenarioId: scenario.id,
      scenarioVersion: 1,
      mode: 'live',
      eventKey: conversationId,
      conversationId,
      data: {},
    }))!;
    const begun = await store.beginAction({
      run,
      agentId: `sol-${letter}`,
      stepKey: 'row',
      action: 'sheet.append_row',
      details: { cells: ['Айгерим'] },
    });
    return () => store.action(`u-${letter}`, begun.action.id);
  };
  const talk = await action('a', 'conv-1');
  const other = await action('a', 'conv-2');
  const foreign = await action('b', 'conv-3');

  assert.equal(await builder.deleteConversation('u-b', 'sol-a', 'conv-1'), null);
  assert.notDeepEqual((await talk())!.details, {}, 'чужой запрос ничего не стёр');
  assert.ok(await builder.deleteConversation('u-a', 'sol-a', 'conv-1'));
  assert.deepEqual((await talk())!.details, {});
  assert.notDeepEqual((await other())!.details, {});

  assert.equal(await builder.deleteSolution('u-b', 'sol-a'), false);
  assert.notDeepEqual((await other())!.details, {});
  assert.equal(await builder.deleteSolution('u-a', 'sol-a'), true);
  const after = (await other())!;
  assert.deepEqual([after.details, after.agentId], [{}, null]);
  assert.notDeepEqual((await foreign())!.details, {});
});

test('лимит: по тарифу; «один без тарифа» — отдельный переключатель, по умолчанию выключен', () => {
  assert.equal(freeScenarioEnabled(undefined), false);
  assert.equal(freeScenarioEnabled('yes'), false);
  assert.equal(freeScenarioEnabled(' ON '), true);
  assert.equal(activeScenarioLimit(null, { enforced: true, free: false }), 0);
  assert.equal(activeScenarioLimit(null, { enforced: true, free: true }), 1);
  assert.equal(activeScenarioLimit('start', { enforced: true }), 3);
});

test('amoCRM: кому не открыта — «не поддерживается», кому открыта — «подключите»', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { call, save, state } = env;
  const { scenario } = await save(
    spec({
      steps: [
        { key: 'deal', do: 'record.create_external', title: '{event.name}', approval: 'auto' },
      ],
    }),
  );
  const blockers = async () =>
    (await call('GET', `/${scenario.id}`)).body.current.blockers as Record<string, string[]>;
  const closed = await blockers();
  assert.deepEqual(closed.unsupportedSteps, []);
  assert.deepEqual(closed.unsupportedConnections, ['crm']);
  assert.ok(!closed.connect!.includes('crm'));
  state.crmOpen = true;
  const open = await blockers();
  assert.deepEqual(open.unsupportedConnections, []);
  assert.ok(open.connect!.includes('crm'));
});
