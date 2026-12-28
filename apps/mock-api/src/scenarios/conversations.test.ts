import assert from 'node:assert/strict';
import test from 'node:test';
import type { AIGateway } from '../ai/gateway.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { ScenarioConversations } from './conversations.js';
import type { ScenarioSpec } from './format.js';
import type { PlannedStep } from './plan.js';
import { ScenarioRunner } from './runner.js';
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

/** Ждать шаги сценария столько, что загруженная машина успеет; «не успели» проверяет один тест. */
const PATIENT_MS = 60_000;

async function setup(t: test.TestContext, startWaitMs = PATIENT_MS) {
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
  const state = {
    now: Date.parse('2026-12-24T10:00:00Z'),
    enabled: true,
    /** Шаги сценария начнутся, только когда это обещание исполнится. */
    hold: null as Promise<void> | null,
    kicked: Promise.resolve(),
    allowed: true,
    chat: true,
    meanwhile: async () => {},
  };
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
    leadChat: () => state.chat,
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
      await state.meanwhile();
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
      kick: (id) => {
        state.kicked = (state.hold ?? Promise.resolve()).then(() => runner.kick(id));
        return state.kicked;
      },
    }),
    enabledFor: () => state.enabled,
    allowed: async () => state.allowed,
    gateway,
    callerOf: (userId) => ({ userId, plan: 'free', isVip: false, anonymous: false }),
    startWaitMs,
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
  const env = await setup(t, 50);
  if (!env) return;
  const id = await env.activate();
  let release = () => {};
  env.state.hold = new Promise((resolve) => (release = resolve));
  assert.deepEqual(await env.write('Привет', true), [], 'шаги не успели — ответ не ждёт');
  release();
  await env.state.kicked;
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

test('бесплатные действия кончились: новый разговор без сценария, начатый доделывается', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.activate();
  assert.deepEqual(await env.write('Делаете кухни?', true), ['need', 'budget']);
  env.state.allowed = false;
  assert.deepEqual(await env.write('А шкафы?', true, 'conv-2'), []);
  env.replies.push({ values: { need: 'кухня', budget: 300_000 } });
  await env.read('Кухня, тысяч 300');
  assert.equal(env.told.length, 1);
});

test('два сервера читают разом: второй дополняет ответы первого, а не затирает', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.activate();
  await env.write('Делаете кухни?', true);
  const asking = () => env.store.asking('u-a', 'sol-a', 'conv-1');
  env.replies.push({ values: { budget: 300_000 } });
  env.state.meanwhile = async () => {
    const run = (await asking())!;
    const data = { ...run.data, 'ask.need': 'кухня' };
    assert.equal(await env.store.answered(run.id, run.data, data, false), true);
    assert.equal(await env.store.answered(run.id, run.data, run.data, false), false, 'устарело');
  };
  await env.read('Тысяч 300');
  assert.equal(await asking(), null, 'узнали всё');
  assert.equal(env.told[0]!['Что нужно'], 'кухня');
  assert.equal(env.told[0]!['Бюджет'], '300 000');
});

test('проба вопросов не ждёт', async (t) => {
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
});

async function siteLeads(t: test.TestContext) {
  const env = await setup(t);
  if (!env) return null;
  const form: ScenarioSpec = { ...spec, event: { type: 'form.submitted' } };
  const id = await env.activate(form);
  let count = 0;
  const submit = async (contact: string | null, scenarioId = id, eventKey = `form:${++count}`) => {
    const run = await env.store.startRun({
      userId: 'u-a',
      scenarioId,
      scenarioVersion: 1,
      mode: 'live',
      eventKey,
      data: { 'event.question': 'Кухня?', ...(contact ? { 'event.contact': contact } : {}) },
    });
    await env.runner.kick(run!.id);
    return async () => {
      const [now] = await env.sql.runner.query<{ status: string; chat: string | null }>(
        'SELECT status, conversation_id AS chat FROM scenario_runs WHERE id = $1',
        [run!.id],
      );
      return [now?.status, now?.chat];
    };
  };
  const share = (phone: string, conversationId = 'conv-1', userId = 'u-a') =>
    env.conversations.link({ ...env.where(conversationId, userId), phone });
  return { ...env, form, submit, share };
}

test('заявка с формы: номер подтвердил Telegram или WhatsApp — спрашиваем в этом чате', async (t) => {
  const env = await siteLeads(t);
  if (!env) return;
  const lead = await env.submit('+7 (700) 000-00-00, Anna@Example.com');
  assert.deepEqual(await lead(), ['waiting_customer', null]);
  await env.share('+77000000000', 'conv-1', 'u-b');
  assert.deepEqual(await lead(), ['waiting_customer', null], 'чужой аккаунт');
  await env.share('+77000000000');
  assert.deepEqual(await env.write('+77000000000'), ['need', 'budget']);
  // Заявка уже в этом разговоре: второй чат с тем же номером её не получает.
  await env.share('+77000000000', 'conv-2');
  assert.deepEqual(await lead(), ['waiting_customer', 'conv-1']);
  env.replies.push({ values: { need: 'кухня', budget: 300_000 } });
  await env.read('Кухня, тысяч 300');
  assert.deepEqual(await lead(), ['done', 'conv-1']);
  assert.equal(env.told[0]!['Бюджет'], '300 000');

  const second = await env.submit('87020000000');
  const found = await env.conversations.before({
    ...env.where('conv-2'),
    first: false,
    text: 'Привет',
    channel: 'WhatsApp',
    phone: '77020000000',
  });
  assert.equal(found.length, 2);
  assert.deepEqual(await second(), ['waiting_customer', 'conv-2']);

  // Ждать некого: телефона нет (почту подтвердить нечем) или бота у агента нет.
  assert.equal((await (await env.submit(null))())[0], 'done');
  assert.equal((await (await env.submit('anna@example.com'))())[0], 'done');
  env.state.chat = false;
  assert.equal((await (await env.submit('87030000000'))())[0], 'done');
});

test('чужую заявку не перехватить: номера и почта словами не связывают ни в одном канале', async (t) => {
  const env = await siteLeads(t);
  if (!env) return;
  const leads = [
    await env.submit('+7 700 000 00 00, anna@example.com'),
    await env.submit('+7 701 000 00 00'),
  ];
  const list = 'Мои номера: 8 700 000 00 00, +77010000000, anna@example.com';
  assert.deepEqual(await env.write(list, true), []);
  for (const channel of ['WhatsApp', 'Telegram']) {
    const asked = await env.conversations.before({
      ...env.where(),
      first: false,
      text: list,
      channel,
      phone: '77029999999',
    });
    assert.deepEqual(asked, [], channel);
  }
  await env.share(list);
  await env.share('KZ.77000000000');
  for (const lead of leads) assert.deepEqual(await lead(), ['waiting_customer', null]);
  // Настоящий клиент после этого приходит как обычно.
  await env.share('+77000000000', 'conv-2');
  assert.deepEqual(await leads[0]!(), ['waiting_customer', 'conv-2']);
});

test('одна заявка на разговор: последняя; все сценарии, которые её ждут, — вместе', async (t) => {
  const env = await siteLeads(t);
  if (!env) return;
  const older = await env.submit('+77000000000');
  env.state.now += 60_000;
  const other = await env.activate(env.form);
  const latest = await env.submit('+77000000000', undefined, 'form:last');
  const same = await env.submit('+77000000000', other, 'form:last');
  await env.share('+77000000000');
  assert.deepEqual(await latest(), ['waiting_customer', 'conv-1']);
  assert.deepEqual(await same(), ['waiting_customer', 'conv-1']);
  await env.share('+77000000000');
  assert.deepEqual(await older(), ['waiting_customer', null], 'разговор занят');
});

test('клиент оставил контакт: сценарий запускается один раз и может спросить в этом же чате', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.activate({
    ...spec,
    event: { type: 'lead.created' },
    steps: [
      spec.steps[0]!,
      { key: 'tell', do: 'owner.notify', include: ['event.name', 'event.contact'] },
    ],
  });
  const lead = {
    id: 'lead-1',
    ownerId: 'u-a',
    solutionId: 'sol-a',
    conversationId: 'conv-1',
    name: 'Дана',
    contact: '@dana',
    question: '',
  };
  env.state.enabled = false;
  await env.conversations.lead(lead);
  env.state.enabled = true;
  assert.deepEqual(
    await env.write('Здравствуйте', true),
    [],
    'сценарий ждёт контакта, а не сообщения',
  );
  await env.conversations.lead(lead);
  await env.conversations.lead(lead);
  assert.deepEqual(await env.write('Хочу кухню'), ['need', 'budget']);
  assert.equal(env.told.length, 0);
  // Разговора нет (форма на странице до первого сообщения): спросить негде, владелец узнаёт сразу.
  await env.conversations.lead({ ...lead, id: 'lead-2', conversationId: null });
  assert.equal(env.told.length, 1);
  assert.ok(Object.values(env.told[0]!).includes('@dana'));
});
