import assert from 'node:assert/strict';
import test from 'node:test';
import type { SqlRunner } from '../code/postgres-driver.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { starterScenario } from './starters.js';
import { MAX_RUN_ATTEMPTS, ScenarioStore, isPermitted, type Scenario } from './store.js';

/** Хранилище сценариев на настоящем Postgres: на его ограничениях держится «не сделать дважды». */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const site = () => starterScenario('site_leads');

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q: SqlRunner['query'] = sql.runner.query;
  for (const letter of ['a', 'b']) {
    await q(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
      [`sol-${letter}`, `u-${letter}`],
    );
  }
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-a', 'sol-a', 'u-a', 'tg:1')`);
  const time = { now: Date.parse('2026-12-24T10:00:00.000Z') };
  const store = new ScenarioStore(sql.runner, () => time.now);
  const create = (agent = 'a') =>
    store.create({
      userId: `u-${agent}`,
      agentId: `sol-${agent}`,
      spec: site(),
      request: 'заявки — в таблицу',
      source: 'described',
      createdBy: 'ai',
    });
  /** Включённый сценарий. */
  const active = async (): Promise<Scenario> => {
    const made = await create();
    await store.trialPassed('u-a', made.id, 1);
    return (await store.enable('u-a', made.id, made.version, 1))!;
  };
  const start = (scenario: Scenario, eventKey = 'form:1', mode: 'live' | 'trial' = 'live') =>
    store.startRun({
      userId: scenario.userId,
      scenarioId: scenario.id,
      scenarioVersion: 1,
      mode,
      eventKey,
      conversationId: 'conv-a',
      data: { 'event.name': 'Айгерим' },
    });
  return { q, time, store, create, active, start };
}

test('сценарий: версии, проба перед включением, пауза; чужой не виден', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { store, create } = env;
  const made = await create();
  assert.equal(made.status, 'draft');
  assert.deepEqual((await store.versionOf('u-a', made.id, 1))?.spec, site());
  await assert.rejects(
    () =>
      store.create({
        userId: 'u-a',
        agentId: 'sol-b',
        spec: site(),
        source: 'starter',
        createdBy: 'starter',
      }),
    /violates foreign key/,
    'чужой агент',
  );

  assert.equal(await store.enable('u-a', made.id, made.version, 1), null, 'пробы не было');
  assert.equal(await store.trialPassed('u-b', made.id, 1), false);
  assert.equal(await store.trialPassed('u-a', made.id, 1), true);
  assert.equal(await store.enable('u-b', made.id, made.version, 1), null, 'чужой');
  const on = (await store.enable('u-a', made.id, made.version, 1))!;
  assert.deepEqual([on.status, on.activeVersion], ['active', 1]);
  assert.equal((await store.matching('u-a', 'sol-a', 'form.submitted')).length, 1);
  assert.equal((await store.matching('u-b', 'sol-a', 'form.submitted')).length, 0);
  assert.equal((await store.matching('u-a', 'sol-a', 'chat.started')).length, 0);

  // Правка: включённая версия работает, новая ждёт пробы; правка по устаревшей не проходит.
  const spec = { ...site(), name: 'Заявки, вторая версия' };
  assert.equal(
    await store.addVersion('u-a', made.id, made.version, { spec, createdBy: 'ai' }),
    null,
  );
  const edited = (await store.addVersion('u-a', made.id, on.version, { spec, createdBy: 'ai' }))!;
  assert.deepEqual([edited.currentVersion, edited.activeVersion], [2, 1]);
  assert.equal(await store.enable('u-a', made.id, edited.version, 2), null);
  assert.equal((await store.matching('u-a', 'sol-a', 'form.submitted'))[0]!.spec.name, site().name);

  assert.equal(await store.pause('u-a', made.id, 'connection'), true);
  assert.equal(await store.pause('u-a', made.id, 'connection'), false, 'второй раз не сообщаем');
  assert.equal((await store.matching('u-a', 'sol-a', 'form.submitted')).length, 0);
  assert.equal(await store.get('u-b', made.id), null);
  assert.equal((await store.list('u-a')).length, 1);
});

test('запуск: событие — один раз, аренда — одному, чужая аренда ничего не пишет', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { store, active, start, time } = env;
  const scenario = await active();
  const run = (await start(scenario))!;
  assert.equal(await start(scenario), null, 'повтор события');
  assert.ok(await start(scenario, 'form:1', 'trial'), 'проба — отдельно');

  const taken = (await Promise.all([1, 2, 3].map(() => store.lease(10, MINUTE, run.id)))).flat();
  assert.equal(taken.length, 1);
  const first = taken[0]!;
  assert.deepEqual(first.data, { 'event.name': 'Айгерим' });

  // Обработчик пропал: аренда истекла, запуск взял другой.
  time.now += 2 * MINUTE;
  const [second] = await store.lease(10, MINUTE, run.id);
  assert.ok(second);
  assert.equal(await store.stepDone(first, 'hello', {}, MINUTE), null);
  assert.equal(await store.finish(first, 'done'), false);
  const moved = (await store.stepDone(second, 'hello', { 'event.name': 'Айгерим' }, MINUTE))!;
  assert.equal(moved.stepKey, 'hello');

  // Ждёт клиента: до срока не берётся, ответ будит, второй раз — нет.
  assert.equal(
    await store.wait(moved, 'waiting_customer', new Date(time.now + DAY).toISOString()),
    true,
  );
  assert.equal((await store.lease(10, MINUTE, run.id)).length, 0);
  assert.equal(await store.wake(run.id, 'waiting_owner'), false);
  assert.equal(await store.wake(run.id, 'waiting_customer'), true);
  assert.equal(await store.wake(run.id, 'waiting_customer'), false);
  const [woken] = await store.lease(10, MINUTE, run.id);
  assert.equal(woken!.stepKey, 'hello', 'продолжает с места');

  // Не дождались: срок прошёл.
  await store.wait(woken!, 'waiting_customer', new Date(time.now + HOUR).toISOString());
  time.now += 2 * HOUR;
  const [late] = await store.lease(10, MINUTE, run.id);
  assert.equal(await store.finish(late!, 'done'), true);
  assert.equal((await store.lease(10, MINUTE, run.id)).length, 0);
});

test('запуск, который всё время обрывается, закрывается; прогресс обнуляет счёт', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { store, active, start, time } = env;
  const run = await start(await active());
  /** Обработчик пропал, аренда истекла, запуск взяли снова. */
  const again = async () => {
    time.now += 2 * MINUTE;
    return (await store.lease(1, MINUTE))[0];
  };
  await store.lease(1, MINUTE);
  await again();
  assert.ok(await store.stepDone((await again())!, 'hello', {}, MINUTE));
  // После шага счёт начался заново: снова все попытки.
  for (let count = 0; count < MAX_RUN_ATTEMPTS; count += 1) {
    assert.deepEqual(await store.closeStuck(10), []);
    assert.ok(await again(), String(count));
  }
  time.now += 2 * MINUTE;
  assert.deepEqual(await store.lease(1, MINUTE), []);
  assert.deepEqual(
    (await store.closeStuck(10)).map((item) => item.id),
    [run!.id],
  );
  assert.deepEqual(await store.closeStuck(10), [], 'владельцу говорим один раз');
});

test('журнал: одно действие на шаг, решение владельца — один раз и в срок', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { store, active, start, time } = env;
  const scenario = await active();
  const run = (await start(scenario))!;
  const begin = (stepKey: string, decisionUntil?: number) =>
    store.beginAction({
      run,
      agentId: 'sol-a',
      stepKey,
      action: 'message.send',
      details: { text: 'Здравствуйте' },
      ...(decisionUntil ? { decisionUntil: new Date(decisionUntil).toISOString() } : {}),
    });

  const twice = await Promise.all([begin('row'), begin('row')]);
  assert.deepEqual(twice.map((item) => item.created).sort(), [false, true]);
  assert.equal(twice[0]!.action.id, twice[1]!.action.id);
  const id = twice[0]!.action.id;
  assert.equal(await store.settleAction(id, { status: 'unknown' }), true);
  const until = new Date(time.now + 30 * DAY).toISOString();
  assert.equal(
    await store.settleAction(
      id,
      { status: 'done', targetRef: 'r1', undo: { kind: 'full', until } },
      true,
    ),
    true,
  );
  assert.equal(await store.settleAction(id, { status: 'failed' }), false, 'итог уже записан');
  assert.equal(await store.undone('u-b', id), false);
  assert.equal(await store.undone('u-a', id), true);
  assert.equal(await store.undone('u-a', id), false);

  const { action: ask } = await begin('hello', time.now + HOUR);
  assert.equal(ask.status, 'waiting_owner');
  assert.equal(
    await store.settleAction(ask.id, { status: 'done' }),
    false,
    'без решения не сделано',
  );
  assert.equal(await store.decide('u-b', ask.id, true), null, 'чужое');
  const decided = await Promise.all([
    store.decide('u-a', ask.id, true),
    store.decide('u-a', ask.id, false),
  ]);
  assert.equal(decided.filter(Boolean).length, 1, 'два нажатия — одно решение');

  // Согласие — ещё не действие: начинает его один обработчик, отложенное можно начать снова.
  const { action: yes } = await begin('third', time.now + HOUR);
  assert.equal(await store.startAction(yes.id), false, 'без решения не начинается');
  const allowed = (await store.decide('u-a', yes.id, true))!;
  assert.ok(isPermitted(allowed) && !isPermitted(yes));
  const started = await Promise.all([store.startAction(yes.id), store.startAction(yes.id)]);
  assert.deepEqual(started.sort(), [false, true]);
  assert.equal(await store.postponeAction(yes.id), true);
  assert.ok(isPermitted((await store.action('u-a', yes.id))!));
  assert.equal(await store.startAction(yes.id), true);

  const { action: late } = await begin('second', time.now + HOUR);
  time.now += 2 * HOUR;
  assert.equal(await store.decide('u-a', late.id, true), null, 'срок прошёл');
  assert.deepEqual(
    (await store.expireActions(10)).map((item) => item.id),
    [late.id],
  );

  const all = await store.journal('u-a', { limit: 10 });
  assert.equal(all.length, 4);
  const last = all[0]!;
  const rest = await store.journal('u-a', { limit: 10, before: last });
  assert.deepEqual(
    rest.map((item) => item.id),
    all.slice(1).map((item) => item.id),
    'следующая страница — без пропусков и повторов',
  );
  assert.equal((await store.journal('u-a', { limit: 10, waiting: true })).length, 0);
  assert.equal((await store.journal('u-b', { limit: 10 })).length, 0);
});

test('проба в тариф не считается', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { q, store, active, start } = env;
  const scenario = await active();
  for (const mode of ['trial', 'live'] as const) {
    const run = (await start(scenario, 'form:1', mode))!;
    const { action } = await store.beginAction({
      run,
      agentId: 'sol-a',
      stepKey: 'row',
      action: 'sheet.append_row',
      details: {},
    });
    await store.settleAction(action.id, { status: 'done' }, true);
  }
  const rows = await q<{ trial: boolean }>(`SELECT trial FROM ai_actions WHERE counted`);
  assert.deepEqual(
    rows.map((row) => row.trial),
    [false],
  );
});

test('удаление и сроки: данные клиента стираются, строка для тарифа остаётся', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { q, store, active, start, time } = env;
  const scenario = await active();
  const run = (await start(scenario))!;
  const begin = (stepKey: string) =>
    store.beginAction({
      run,
      agentId: 'sol-a',
      stepKey,
      action: 'sheet.append_row',
      details: { name: 'Айгерим' },
    });
  const { action: done } = await begin('row');
  await store.settleAction(done.id, { status: 'done', targetUrl: 'https://example.com/1' }, true);
  const { action: going } = await begin('second');

  assert.equal(await store.remove('u-b', scenario.id), false);
  assert.equal(await store.remove('u-a', scenario.id), true);
  assert.equal((await q(`SELECT 1 FROM scenario_runs`)).length, 0);
  // Действие дописало итог уже после удаления: имя клиента обратно не попадает.
  await store.settleAction(going.id, {
    status: 'done',
    details: { name: 'Айгерим' },
    targetRef: 'r',
  });
  for (const action of await store.journal('u-a', { limit: 10 })) {
    assert.deepEqual([action.details, action.targetUrl, action.targetRef], [{}, null, null]);
  }
  assert.equal((await q(`SELECT 1 FROM ai_actions WHERE counted`)).length, 1);

  // Сроки: запуск — 30 дней после конца, подробности — 180 дней.
  const next = await active();
  await start(next, 'form:2');
  const [leased] = await store.lease(1, MINUTE);
  await store.beginAction({
    run: leased!,
    agentId: 'sol-a',
    stepKey: 'row',
    action: 'sheet.append_row',
    details: { name: 'Тимур' },
  });
  await store.finish(leased!, 'done');
  time.now += 29 * DAY;
  assert.deepEqual(await store.purge(), { runs: 0, actions: 0 });
  time.now += 2 * DAY;
  assert.deepEqual(await store.purge(), { runs: 1, actions: 0 });
  time.now += 150 * DAY;
  assert.deepEqual(await store.purge(), { runs: 0, actions: 1 });
  assert.equal((await store.journal('u-a', { limit: 10 })).length, 3);
});

test('разговор: перед удалением подробности действий стираются', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { store, active, start, time } = env;
  const run = (await start(await active()))!;
  const { action } = await store.beginAction({
    run,
    agentId: 'sol-a',
    stepKey: 'hello',
    action: 'message.send',
    details: { text: 'Здравствуйте, Айгерим' },
    decisionUntil: new Date(time.now + HOUR).toISOString(),
  });
  assert.equal(await store.forget('u-b', { conversationId: 'conv-a' }), 0);
  assert.equal(await store.forget('u-a', { conversationId: 'conv-a' }), 1);
  const after = await store.action('u-a', action.id);
  assert.deepEqual([after?.status, after?.details], ['expired', {}]);
});

test('за неделю: пробы, чужое и старое не в счёт', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { time, store, active, start } = env;
  const scenario = await active();
  const act = async (key: string, status: 'done' | 'failed', mode: 'live' | 'trial' = 'live') => {
    const run = (await start(scenario, key, mode))!;
    const { action } = await store.beginAction({
      run,
      agentId: 'sol-a',
      stepKey: 'row',
      action: 'sheet.append_row',
      details: {},
    });
    await store.settleAction(action.id, { status });
  };
  await act('form:old', 'done');
  time.now += 8 * 24 * 60 * 60_000;
  await act('form:1', 'done');
  await act('form:2', 'failed');
  await act('form:3', 'done', 'trial');
  assert.deepEqual(
    [...(await store.week('u-a'))],
    [[scenario.id, { runs: 2, done: 1, failed: 1 }]],
  );
  assert.equal((await store.week('u-b')).size, 0);
});
