import assert from 'node:assert/strict';
import test from 'node:test';
import type { AIGateway } from '../ai/gateway.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { ScenarioConversations } from './conversations.js';
import type { ScenarioSpec } from './format.js';
import type { PlannedStep } from './plan.js';
import { ScenarioRunner, unsupportedSteps } from './runner.js';
import { ScenarioStore } from './store.js';

/** Разговор с клиентом в сценарии на настоящей базе; модель — подделка. */

const HOUR = 60 * 60_000;
const spec: ScenarioSpec = {
  schemaVersion: 1,
  name: 'Вопросы',
  event: { type: 'chat.started' },
  steps: [
    {
      key: 'ask',
      do: 'ask',
      fields: [
        { key: 'need', label: 'Что нужно', type: 'text' },
        { key: 'budget', label: 'Бюджет', type: 'money' },
      ],
      giveUpAfterHours: 24,
    },
    { key: 'tell', do: 'owner.notify', include: ['event.question', 'ask.need', 'ask.budget'] },
  ],
};

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
  );
  await sql.runner.query(
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
     VALUES ('conv-1', 'sol-a', 'u-a', 'v1'), ('conv-2', 'sol-a', 'u-a', 'v2')`,
  );
  const state = { now: Date.parse('2026-12-24T10:00:00Z'), enabled: true, slow: false };
  const store = new ScenarioStore(sql.runner, () => state.now);
  const told: Array<Record<string, string | null>> = [];
  const runner = new ScenarioRunner({
    store,
    handlers: {
      ask: true,
      'owner.notify': {
        details: () => ({}),
        perform: async (step: Extract<PlannedStep, { do: 'owner.notify' }>) => {
          told.push(Object.fromEntries(step.lines.map(({ label, value }) => [label, value])));
          return { status: 'done' };
        },
        check: async () => 'not_done',
      },
    },
    languageOf: () => 'ru',
    askOwner: async () => undefined,
    onFailed: async () => undefined,
    now: () => state.now,
  });
  /** Ответы модели по очереди; `null` — сбой. */
  const replies: Array<{ values: Record<string, unknown>; refused?: string[] } | null> = [];
  const gateway: Pick<AIGateway, 'stream'> = {
    stream: async (_request, callbacks) => {
      const reply = replies.shift();
      if (reply === undefined) assert.fail('лишний вызов модели');
      if (reply === null) throw new Error('нет связи');
      callbacks.onDelta(JSON.stringify(reply));
      callbacks.onDone({
        inputTokens: 1,
        outputTokens: 1,
        source: 'provider',
        finishReason: 'stop',
        canContinue: false,
        selectedModel: { id: 'fake', name: 'fake' },
        costUsd: 0,
        creditsUsd: 0,
      });
    },
  };
  const conversations = new ScenarioConversations({
    store: () => store,
    runner: () => ({
      kick: async (id) => {
        if (state.slow) await new Promise((resolve) => setTimeout(resolve, 200));
        await runner.kick(id);
      },
    }),
    enabledFor: () => state.enabled,
    gateway,
    callerOf: (userId) => ({ userId, plan: 'free', isVip: false, anonymous: false }),
    startWaitMs: 50,
  });
  const activate = async (scenario: ScenarioSpec = spec) => {
    const made = await store.create({
      userId: 'u-a',
      agentId: 'sol-a',
      spec: scenario,
      source: 'described',
      createdBy: 'ai',
    });
    await store.trialPassed('u-a', made.id, 1);
    await store.enable('u-a', made.id, made.version, 1);
    return made.id;
  };
  const where = (conversationId = 'conv-1', userId = 'u-a') => ({
    userId,
    agentId: 'sol-a',
    conversationId,
  });
  const write = async (text: string, first = false, conversationId = 'conv-1') =>
    (
      await conversations.before({ ...where(conversationId), first, text, channel: 'страница' })
    ).map((field) => field.key);
  const read = (text: string) =>
    conversations.after({
      ...where(),
      language: 'ru',
      turns: [{ role: 'customer', text }],
    });
  return { sql, state, store, runner, conversations, replies, told, activate, where, write, read };
}

test('первое сообщение запускает сценарий; ответы копятся; узнали всё — идём дальше', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.activate();
  assert.deepEqual(await env.write('Делаете кухни?', true), ['need', 'budget']);
  assert.deepEqual(await env.write('ещё раз', true), ['need', 'budget'], 'второго запуска нет');
  env.replies.push({ values: { need: 'кухня', budget: 999 } });
  await env.read('Нужна кухня');
  assert.deepEqual(await env.write('…'), ['budget'], 'выдуманный бюджет не принят');
  assert.deepEqual(env.told, []);
  env.replies.push({ values: { budget: 300_000 } });
  await env.read('Тысяч 300');
  assert.deepEqual(env.told, [
    { 'первое сообщение': 'Делаете кухни?', 'Что нужно': 'кухня', Бюджет: '300 000' },
  ]);
  assert.deepEqual(await env.write('Спасибо'), []);
  await env.read('Спасибо');
});

test('отказ отвечать — тоже ответ; молчание — дальше по сроку, один раз', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.activate();
  await env.write('Привет', true);
  env.replies.push({ values: { need: 'шкаф' }, refused: ['budget'] });
  await env.read('Шкаф, про деньги не скажу');
  assert.equal(env.told[0]!['Бюджет'], null);

  await env.write('Привет', true, 'conv-2');
  env.state.now += 23 * HOUR;
  await env.runner.sweep();
  assert.equal(env.told.length, 1);
  env.state.now += 2 * HOUR;
  assert.deepEqual(await env.write('Я тут', false, 'conv-2'), [], 'срок вышел — не спрашиваем');
  await env.runner.sweep();
  await env.runner.sweep();
  assert.equal(env.told.length, 2);
});

test('сбой модели и паузы: ответ клиенту не страдает, сценарий ждёт', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const id = await env.activate();
  env.state.slow = true;
  assert.deepEqual(await env.write('Привет', true), [], 'шаги не успели — ответ не ждёт');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(await env.write('…'), ['need', 'budget']);
  env.replies.push(null, null);
  await env.read('Кухня');
  assert.deepEqual(await env.write('…'), ['need', 'budget']);
  // Чужой аккаунт и выключенные сценарии не видят ничего.
  const other = { ...env.where('conv-1', 'u-b'), first: false, text: '', channel: '' };
  assert.deepEqual(await env.conversations.before(other), []);
  env.state.enabled = false;
  assert.deepEqual(await env.write('…'), []);
  env.state.enabled = true;
  await env.store.pause('u-a', id, 'owner');
  assert.deepEqual(await env.write('…'), [], 'на паузе не спрашивает');
  await env.read('Кухня');
});

test('два сценария спрашивают по очереди, ответы не теряются при быстрых сообщениях', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.activate();
  env.state.now += 1000;
  await env.activate({
    ...spec,
    name: 'Второй',
    steps: [
      { ...spec.steps[0]!, fields: [{ key: 'city', label: 'Город', type: 'text' }] } as never,
      { key: 'tell', do: 'owner.notify', include: ['ask.city'] },
    ],
  });
  assert.deepEqual(await env.write('Привет', true), ['need', 'budget']);
  env.replies.push({ values: { need: 'кухня' } }, { values: { budget: 5_000 } });
  await Promise.all([env.read('кухня'), env.read('5000')]);
  assert.equal(env.told.length, 1);
  assert.equal(env.told[0]!['Что нужно'], 'кухня');
  assert.deepEqual(await env.write('…'), ['city']);
});

test('проба вопросов не ждёт; у заявки с формы спросить пока негде', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const id = await env.activate();
  const run = await env.store.startRun({
    userId: 'u-a',
    scenarioId: id,
    scenarioVersion: 1,
    mode: 'trial',
    eventKey: 'trial:1',
    data: {},
  });
  await env.runner.kick(run!.id);
  assert.equal((await env.store.run('u-a', run!.id))?.status, 'done');
  const form = { ...spec, event: { type: 'form.submitted' as const } };
  assert.deepEqual(unsupportedSteps(form, { ask: true }), ['ask', 'tell']);
  assert.deepEqual(unsupportedSteps(spec, { ask: true }), ['tell']);
});
