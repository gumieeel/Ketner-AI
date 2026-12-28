import assert from 'node:assert/strict';
import test from 'node:test';
import type { SqlRunner } from '../code/postgres-driver.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import type { ScenarioSpec } from './format.js';
import {
  DECISION_MS,
  PAUSE_WAIT_MS,
  RETRY_FOR_MS,
  RUN_LEASE_MS,
  ScenarioRunner,
  unsupportedSteps,
  type ActionContext,
  type ActionHandler,
  type ActionHandlers,
  type HandlerResult,
} from './runner.js';
import { STARTER_IDS, starterScenario } from './starters.js';
import { ScenarioStore, type ActionOutcome, type AiAction } from './store.js';

/** Исполнитель на настоящем Postgres, сервисы — подставные. Главное здесь — «не сделать дважды». */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const spec = (row: 'auto' | 'owner' = 'auto'): ScenarioSpec => ({
  schemaVersion: 1,
  name: 'Заявки с сайта',
  event: { type: 'form.submitted' },
  steps: [
    {
      key: 'row',
      do: 'sheet.append_row',
      values: [{ column: 'Имя', value: '{event.name}' }],
      approval: row,
    },
    { key: 'tell', do: 'owner.notify', include: ['event.name'] },
  ],
});

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q: SqlRunner['query'] = sql.runner.query;
  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
           VALUES ('sol-a', 'u-a', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`);

  const time = { now: Date.parse('2026-12-24T10:00:00.000Z') };
  const store = new ScenarioStore(sql.runner, () => time.now);
  const calls: string[] = [];
  const asked: AiAction[] = [];
  const failed: string[] = [];
  /** Что ответит таблица; по умолчанию — записала. */
  const sheet: {
    perform: (context: ActionContext) => Promise<HandlerResult>;
    check: () => Promise<ActionOutcome | 'not_done' | null>;
  } = {
    perform: async () => ({ status: 'done', targetRef: 'Заявки!A2', counted: true }),
    check: async () => null,
  };
  const row: ActionHandler<'sheet.append_row'> = {
    details: (step) => ({ columns: step.columns, cells: step.cells }),
    perform: async (_step, context) => {
      calls.push(context.trial ? 'row:trial' : 'row');
      return sheet.perform(context);
    },
    check: async () => {
      calls.push('check');
      return sheet.check();
    },
  };
  const tell: ActionHandler<'owner.notify'> = {
    details: (step) => ({ lines: step.lines.length }),
    perform: async () => {
      calls.push('tell');
      return { status: 'done' };
    },
    check: async () => null,
  };
  const handlers: ActionHandlers = { 'sheet.append_row': row, 'owner.notify': tell };
  const newRunner = () =>
    new ScenarioRunner({
      store,
      handlers,
      languageOf: () => 'ru',
      askOwner: async (_scenario, action) => asked.push(action),
      onFailed: async (_run, code) => failed.push(code),
      now: () => time.now,
    });

  const create = async (of: ScenarioSpec = spec()) => {
    const made = await store.create({
      userId: 'u-a',
      agentId: 'sol-a',
      spec: of,
      source: 'described',
      createdBy: 'ai',
    });
    await store.trialPassed('u-a', made.id, 1);
    return (await store.enable('u-a', made.id, made.version, 1))!;
  };
  const start = async (scenarioId: string, mode: 'live' | 'trial' = 'live', eventKey = 'form:1') =>
    (await store.startRun({
      userId: 'u-a',
      scenarioId,
      scenarioVersion: 1,
      mode,
      eventKey,
      data: { 'event.name': 'Айгерим' },
    }))!;
  const state = async (id: string) =>
    (
      await q<{ status: string; error_code: string | null; step_key: string | null }>(
        `SELECT status, error_code, step_key FROM scenario_runs WHERE id = $1`,
        [id],
      )
    )[0]!;
  const statuses = async (id: string) =>
    Object.fromEntries((await store.actionsOf(id)).map((item) => [item.stepKey, item.status]));
  return {
    q,
    time,
    store,
    calls,
    asked,
    failed,
    sheet,
    handlers,
    runner: newRunner(),
    newRunner,
    create,
    start,
    state,
    statuses,
  };
}

test('запуск проходит все шаги по порядку, повторный вызов ничего не делает', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const run = await env.start((await env.create()).id);
  await Promise.all([env.runner.kick(run.id), env.newRunner().kick(run.id)]);
  await env.runner.sweep();
  assert.deepEqual(env.calls, ['row', 'tell']);
  assert.equal((await env.state(run.id)).status, 'done');
  assert.deepEqual(await env.statuses(run.id), { row: 'done', tell: 'done' });
  const action = (await env.store.actionsOf(run.id)).find((item) => item.stepKey === 'row');
  assert.deepEqual(action!.details, { columns: ['Имя'], cells: ['Айгерим'] });
});

test('спросить владельца: до ответа ничего не делается, «да» — делается один раз', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const run = await env.start((await env.create(spec('owner'))).id);
  await env.runner.kick(run.id);
  assert.deepEqual(env.calls, []);
  assert.equal(env.asked.length, 1);
  assert.equal((await env.state(run.id)).status, 'waiting_owner');
  await env.runner.sweep();
  assert.equal(env.asked.length, 1, 'второй раз не спрашиваем');

  const id = env.asked[0]!.id;
  assert.equal(await env.runner.decide('u-b', id, true), null, 'чужой');
  await Promise.all([env.runner.decide('u-a', id, true), env.runner.decide('u-a', id, true)]);
  assert.deepEqual(env.calls, ['row', 'tell']);
  assert.equal((await env.state(run.id)).status, 'done');
});

test('владелец отказал или промолчал: действия нет, остальные шаги идут', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const scenario = await env.create(spec('owner'));
  const no = await env.start(scenario.id, 'live', 'form:1');
  await env.runner.kick(no.id);
  await env.runner.decide('u-a', env.asked[0]!.id, false);
  assert.deepEqual(env.calls, ['tell']);
  assert.deepEqual(await env.statuses(no.id), { row: 'declined', tell: 'done' });

  const silent = await env.start(scenario.id, 'live', 'form:2');
  await env.runner.kick(silent.id);
  env.time.now += DECISION_MS + 2 * MINUTE;
  await env.runner.sweep();
  assert.deepEqual(env.calls, ['tell', 'tell']);
  assert.deepEqual(await env.statuses(silent.id), { row: 'expired', tell: 'done' });
});

test('ответ пришёл раньше, чем запуск встал на ожидание: не теряется', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const run = await env.start((await env.create(spec('owner'))).id);
  const runner = new ScenarioRunner({
    store: env.store,
    handlers: {
      'sheet.append_row': {
        details: () => ({}),
        perform: async () => {
          env.calls.push('row');
          return { status: 'done' };
        },
        check: async () => null,
      },
      'owner.notify': {
        details: () => ({}),
        perform: async () => ({ status: 'done' }),
        check: async () => null,
      },
    },
    languageOf: () => 'ru',
    askOwner: (_scenario, action) => env.runner.decide('u-a', action.id, true),
    onFailed: async () => undefined,
    now: () => env.time.now,
  });
  await runner.kick(run.id);
  assert.deepEqual(env.calls, ['row']);
  assert.equal((await env.state(run.id)).status, 'done');
});

test('обрыв во время вызова: сначала проверка, сделано ли; повтор — только если точно нет', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const scenario = await env.create();
  /** Процесс умер: действие начато, итога нет, аренда истекает. */
  const interrupted = async (eventKey: string) => {
    const run = await env.start(scenario.id, 'live', eventKey);
    const [leased] = await env.store.lease(1, RUN_LEASE_MS, run.id);
    await env.store.beginAction({
      run: leased!,
      agentId: 'sol-a',
      stepKey: 'row',
      action: 'sheet.append_row',
      details: {},
    });
    env.time.now += RUN_LEASE_MS + MINUTE;
    env.calls.length = 0;
    await env.runner.sweep();
    assert.equal((await env.state(run.id)).status, 'done');
    return (await env.statuses(run.id)).row;
  };

  env.sheet.check = async () => ({ status: 'done', targetRef: 'Заявки!A2' });
  assert.equal(await interrupted('form:1'), 'done');
  assert.deepEqual(env.calls, ['check', 'tell'], 'строка уже есть — второй не будет');

  env.sheet.check = async () => 'not_done';
  assert.equal(await interrupted('form:2'), 'done');
  assert.deepEqual(env.calls, ['check', 'row', 'tell']);

  for (const [index, check] of [
    async () => null,
    async () => Promise.reject(new Error('нет связи')),
  ].entries()) {
    env.sheet.check = check;
    assert.equal(await interrupted(`form:${3 + index}`), 'unknown');
    assert.deepEqual(env.calls, ['check', 'tell'], 'узнать нельзя — не повторяем');
  }
});

test('обрыв после согласия, но до вызова: действие ещё не начато и выполняется', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const run = await env.start((await env.create(spec('owner'))).id);
  await env.runner.kick(run.id);
  await env.store.decide('u-a', env.asked[0]!.id, true);
  await env.store.wake(run.id, 'waiting_owner');
  await env.store.lease(1, RUN_LEASE_MS, run.id);
  env.time.now += RUN_LEASE_MS + MINUTE;
  await env.runner.sweep();
  assert.deepEqual(env.calls, ['row', 'tell'], 'проверять нечего: вызова не было');
});

test('готовые сценарии состоят из шагов, которые исполнитель умеет', () => {
  const done = ['sheet.append_row', 'owner.notify', 'lead.reply', 'ask', 'extract', 'decide'];
  const handlers = Object.fromEntries(done.map((key) => [key, {}])) as unknown as ActionHandlers;
  for (const id of STARTER_IDS) {
    assert.deepEqual(unsupportedSteps(starterScenario(id), handlers), [], id);
  }
});

test('решить: от ответа зависят следующие шаги; модель молчит — ждём час, потом говорим владельцу', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const sorted = spec();
  sorted.steps.unshift({
    key: 'order',
    do: 'decide',
    question: 'Это заказ?',
    options: ['да', 'нет'],
  });
  sorted.steps[1]!.when = { field: 'order.choice', is: 'equals', value: 'да' };
  assert.deepEqual(unsupportedSteps(sorted, env.handlers), ['order']);
  let answer: Record<string, unknown> | null = { choice: 'ДА', other: 'x' };
  const facts: unknown[] = [];
  env.handlers.decide = async (step) => {
    if (step.do === 'decide') facts.push(step.facts);
    return answer;
  };
  assert.deepEqual(unsupportedSteps(sorted, env.handlers), []);
  const scenario = await env.create(sorted);
  const run = async (key: string) => {
    env.calls.length = 0;
    const started = await env.start(scenario.id, 'live', key);
    await env.runner.kick(started.id);
    return started.id;
  };

  const yes = await run('form:1');
  assert.deepEqual(env.calls, ['row', 'tell']);
  assert.deepEqual(facts[0], [{ label: 'имя', value: 'Айгерим' }]);
  assert.deepEqual(await env.statuses(yes), { row: 'done', tell: 'done' }, 'решение — не действие');
  answer = { choice: 'нет' };
  await run('form:2');
  assert.deepEqual(env.calls, ['tell']);
  answer = {};
  await run('form:3');
  assert.deepEqual(env.calls, ['tell'], 'не понятно — строку не добавляем');

  answer = null;
  const late = await run('form:4');
  assert.deepEqual(env.calls, [], 'дальше без ответа не идём');
  assert.equal((await env.state(late)).status, 'waiting_time');
  answer = { choice: 'да' };
  env.time.now += 2 * MINUTE;
  await env.runner.sweep();
  assert.deepEqual(env.calls, ['row', 'tell']);

  answer = null;
  const never = await run('form:5');
  for (let spent = 0; spent < 2 * HOUR; spent += 11 * MINUTE) {
    env.time.now += 11 * MINUTE;
    await env.runner.sweep();
  }
  assert.deepEqual(env.calls, []);
  assert.equal((await env.state(never)).error_code, 'model_unavailable');
  assert.deepEqual(env.failed, ['model_unavailable']);
  const trial = await env.start(scenario.id, 'trial', 'trial:1');
  await env.runner.kick(trial.id);
  assert.equal((await env.state(trial.id)).status, 'failed', 'в пробе не ждём');
});

test('сервис временно не принимает: повтор с паузой, через сутки — «не удалось»', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const scenario = await env.create();
  let answers: HandlerResult[] = [{ status: 'later', errorCode: 'http_503' }];
  env.sheet.perform = async () => answers.shift() ?? { status: 'done' };
  const run = await env.start(scenario.id);
  await env.runner.kick(run.id);
  assert.equal((await env.state(run.id)).status, 'waiting_time');
  assert.equal(
    (await env.store.journal('u-a', { limit: 5, waiting: true })).length,
    0,
    'владельца не спрашиваем',
  );
  await env.runner.sweep();
  assert.deepEqual(env.calls, ['row'], 'пауза ещё идёт');
  env.time.now += 2 * MINUTE;
  await env.runner.sweep();
  assert.deepEqual(env.calls, ['row', 'row', 'tell']);
  assert.deepEqual(await env.statuses(run.id), { row: 'done', tell: 'done' });

  answers = Array.from({ length: 200 }, () => ({ status: 'later', errorCode: 'http_503' }));
  const never = await env.start(scenario.id, 'live', 'form:2');
  await env.runner.kick(never.id);
  for (let spent = 0; spent < RETRY_FOR_MS + 2 * HOUR; spent += HOUR + MINUTE) {
    env.time.now += HOUR + MINUTE;
    await env.runner.sweep();
  }
  assert.deepEqual(await env.statuses(never.id), { row: 'failed', tell: 'done' });
  assert.equal((await env.state(never.id)).status, 'done');
});

test('обработчик упал посреди вызова: итог «не знаем», второго вызова нет', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.sheet.perform = async () => Promise.reject(new Error('обрыв'));
  const run = await env.start((await env.create()).id);
  await env.runner.kick(run.id);
  await env.runner.sweep();
  assert.deepEqual(env.calls, ['row', 'tell']);
  assert.deepEqual(await env.statuses(run.id), { row: 'unknown', tell: 'done' });
});

test('проба: не спрашивает, помечена; пройдена, только если удалось всё', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const made = await env.store.create({
    userId: 'u-a',
    agentId: 'sol-a',
    spec: spec('owner'),
    source: 'described',
    createdBy: 'ai',
  });
  const passed = async () => (await env.store.versionOf('u-a', made.id, 1))!.trialPassedAt !== null;

  env.sheet.perform = async () => ({ status: 'later', errorCode: 'http_503' });
  const first = await env.start(made.id, 'trial', 'trial:1');
  await env.runner.kick(first.id);
  assert.equal((await env.state(first.id)).status, 'done', 'человек ждёт у экрана: без повторов');
  assert.equal(await passed(), false);

  env.sheet.perform = async () => ({ status: 'done', counted: true });
  await env.runner.kick((await env.start(made.id, 'trial', 'trial:2')).id);
  assert.equal(await passed(), true);
  assert.deepEqual(env.calls, ['row:trial', 'tell', 'row:trial', 'tell']);
  assert.equal(env.asked.length, 0);
  assert.equal((await env.q(`SELECT 1 FROM ai_actions WHERE counted OR NOT trial`)).length, 0);
});

test('пауза: по воле владельца — запуск снят, из-за подключения — ждёт и продолжает', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const off = await env.create(spec('owner'));
  const waiting = await env.start(off.id);
  await env.runner.kick(waiting.id);
  await env.store.pause('u-a', off.id, 'owner');
  await env.runner.decide('u-a', env.asked[0]!.id, true);
  assert.deepEqual(env.calls, []);
  assert.equal((await env.state(waiting.id)).status, 'cancelled');
  assert.deepEqual(await env.statuses(waiting.id), { row: 'expired' });

  const broken = await env.create();
  const run = await env.start(broken.id);
  const late = await env.start(broken.id, 'live', 'form:2');
  await env.store.pause('u-a', broken.id, 'connection');
  await env.runner.kick(run.id);
  assert.equal((await env.state(run.id)).status, 'waiting_time');
  const paused = (await env.store.get('u-a', broken.id))!;
  await env.store.enable('u-a', broken.id, paused.version, 1);
  env.time.now += 11 * MINUTE;
  await env.runner.sweep();
  assert.equal((await env.state(run.id)).status, 'done');
  assert.equal((await env.state(late.id)).status, 'done');

  const active = (await env.store.get('u-a', broken.id))!;
  const forgotten = await env.start(broken.id, 'live', 'form:3');
  await env.store.pause('u-a', active.id, 'connection');
  env.time.now += PAUSE_WAIT_MS + MINUTE;
  await env.runner.sweep();
  assert.equal((await env.state(forgotten.id)).error_code, 'paused_too_long');
  assert.deepEqual(env.failed, ['paused_too_long'], 'владелец узнаёт');
});

test('шаг, которого исполнитель не умеет: включать нельзя, запуск останавливается явно', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const site = starterScenario('site_leads');
  assert.deepEqual(unsupportedSteps(site, {}), ['hello', 'ask', 'row', 'tell']);
  const run = await env.start((await env.create(site)).id);
  await env.runner.kick(run.id);
  assert.deepEqual(env.calls, []);
  assert.equal((await env.state(run.id)).error_code, 'unsupported_step');
  assert.deepEqual(env.failed, ['unsupported_step']);
});
