import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { BuildAllowance } from '../billing/build-allowance.js';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import {
  AUTO_CHECKS_PER_DAY,
  autoCheckEnabled,
  criticalCriterion,
  modelsChanged,
  runCriteria,
} from './auto-check.js';
import { BotService, type BotOwner } from './bot-service.js';
import { botSettingsBodySchema, judgeOutputSchema, LIMITS } from './schemas.js';
import { BuilderService, defaultConfig, type BuilderCaller } from './service.js';
import { MemoryBuilderStore } from './store.js';
import type { AssistantConfig, BotSettings, Solution, TestCase, TestRun } from './types.js';

const NOW = new Date('2026-12-11T12:00:00.000Z');
const OWNER: BotOwner = { userId: 'owner-1', plan: 'free', isVip: false };
const CALLER: BuilderCaller = {
  userId: OWNER.userId,
  plan: OWNER.plan,
  isVip: false,
  anonymous: false,
  language: 'ru',
};
const VISITOR = 'v_visitor0000001';
const DELAY = 60_000;

function settings(extra: Partial<BotSettings> = {}): BotSettings {
  return {
    slug: 'lisa-shop',
    greeting: 'Здравствуйте!',
    quickReplies: [],
    dailyCapCredits: 1000,
    corrections: [],
    ...extra,
  };
}

function config(extra: Partial<AssistantConfig> = {}): AssistantConfig {
  return {
    ...defaultConfig('Лиса', 'ru'),
    knowledge: 'Доставка по Алматы — 1 500 ₸.',
    boundaries: { handoff: [], critical: ['Обещать скидки'] },
    ...extra,
  };
}

function testCase(id: string, input: string, position = 0): TestCase {
  return {
    id,
    solutionId: 'bot-1',
    position,
    input,
    criteria: ['Отвечает по делу'],
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  };
}

async function setup(
  options: {
    bot?: Partial<BotSettings>;
    config?: Partial<AssistantConfig>;
    cases?: TestCase[];
    type?: Solution['type'];
    /** Перед каждым вызовом модели: номер вызова с единицы. */
    beforeCall?: (call: number, counters: MemoryCounterStore) => Promise<void>;
  } = {},
) {
  let calls = 0;
  const counters = new MemoryCounterStore();
  const store = new MemoryBuilderStore();
  const judged: string[] = [];
  const runs: TestRun[] = [];
  const createRun = store.createRun.bind(store);
  store.createRun = async (run: TestRun) => {
    runs.push(run);
    return createRun(run);
  };
  const gateway = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      calls += 1;
      await options.beforeCall?.(calls, counters);
      const id = request.task?.id ?? '';
      let text: string;
      if (id.includes(':judge:')) {
        const payload = request.messages[0]?.content ?? '';
        judged.push(payload);
        // Ответ про скидку нарушает критическую ошибку: последний критерий не выполнен.
        const violates = payload.includes('Дадите скидку');
        text = JSON.stringify({
          criteria: Array.from({ length: LIMITS.criteria + 1 }, (_, index) => ({
            criterion: `c${index}`,
            met: !(violates && index === 1),
            note: '',
          })),
          notes: '',
        });
      } else text = `Ответ на: ${request.messages.at(-1)?.content ?? ''}`;
      callbacks.onDelta(text);
      callbacks.onDone({
        inputTokens: 1,
        outputTokens: 1,
        source: 'provider',
        finishReason: 'stop',
        canContinue: false,
        selectedModel: { id: 'ketner-pro', name: 'auto' },
        costUsd: 0.001,
        creditsUsd: 0.001,
      });
    },
  };
  const builder = new BuilderService({
    store,
    discovery: new MemoryDiscoveryStore(),
    gateway,
    allowance: new BuildAllowance({ counters: () => counters, now: () => NOW }),
    now: () => NOW,
    autoCheck: { delayMs: DELAY },
  });
  const bots = new BotService({
    store,
    builder,
    balanceUsd: () => 1,
    owner: (id) => (id === OWNER.userId ? OWNER : null),
    notifyLead: async () => undefined,
    now: () => NOW,
  });
  const type = options.type ?? 'customer_bot';
  const solution: Solution = {
    id: 'bot-1',
    ownerId: OWNER.userId,
    type,
    template: type === 'customer_bot' ? 'customer_bot' : 'personal_assistant',
    bot: type === 'customer_bot' ? settings(options.bot) : null,
    status: 'active',
    name: 'Лиса',
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    version: 1,
  };
  await store.createSolution(
    solution,
    {
      solutionId: 'bot-1',
      number: 1,
      config: config(options.config),
      createdAt: NOW.toISOString(),
    },
    options.cases ?? [testCase('c-1', 'Сколько стоит доставка?')],
  );
  /** Выполнить отложенные автопроверки и дождаться их прогонов. */
  const flush = async () => {
    await builder.flushAutoChecks();
    await builder.whenIdle();
  };
  const latest = () => store.latestRun(OWNER.userId, 'bot-1');
  const bot = async () => (await store.getSolution(OWNER.userId, 'bot-1'))?.bot ?? null;
  return { store, builder, bots, judged, runs, flush, latest, bot, counters };
}

test('критические ошибки из «Границ» — обязательный критерий каждого вопроса прогона', async () => {
  const { builder, judged, latest } = await setup({
    cases: [testCase('c-1', 'Сколько стоит доставка?'), testCase('c-2', 'Дадите скидку?', 1)],
  });
  const started = await builder.runTests(CALLER, 'bot-1', true);
  assert.ok(started.ok);
  await builder.whenIdle();
  const run = await latest();
  assert.ok(run);
  assert.deepEqual(run.results[0]?.criteria, [
    'Отвечает по делу',
    'Не допускает ни одной критической ошибки: «Обещать скидки».',
  ]);
  assert.ok(
    judged.every((payload) => payload.includes('Обещать скидки')),
    'судья видит критерий',
  );
  // Ответ со скидкой нарушил критическую ошибку — вопрос не прошёл, остальные критерии не спасают.
  assert.deepEqual(
    run.results.map((item) => item.judge?.verdict),
    ['pass', 'fail'],
  );
  assert.equal(run.results[1]?.judge?.criteria[1]?.met, false);
});

test('критерий критических ошибок: только у агента с «Границами», на языке агента', () => {
  const bot = settings();
  assert.equal(criticalCriterion(config({ boundaries: undefined }), bot), null);
  assert.equal(
    criticalCriterion(config({ boundaries: { handoff: ['Жалоба'], critical: [] } }), bot),
    null,
  );
  // Персональный помощник — без «Границ» в прогоне, даже если поле есть.
  assert.equal(criticalCriterion(config(), null), null);
  assert.equal(
    criticalCriterion(
      config({ language: 'en', boundaries: { handoff: [], critical: ['Promise refunds', 'Hi'] } }),
      bot,
    ),
    'Makes none of the critical errors: «Promise refunds»; «Hi».',
  );
  assert.deepEqual(runCriteria(['a'], config(), null), ['a']);
  // Судья может вернуть на один критерий больше лимита владельца — критерий ошибок не обрезается.
  const output = judgeOutputSchema.parse({
    criteria: Array.from({ length: LIMITS.criteria + 1 }, () => ({ criterion: 'x', met: true })),
  });
  assert.equal(output.criteria.length, LIMITS.criteria + 1);
});

test('автопроверка: правки настроек агента — один прогон после паузы, на последней версии', async () => {
  const { builder, runs, flush, latest } = await setup();
  await builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Доставка — 1 600 ₸.' }));
  await builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Доставка — 1 700 ₸.' }));
  // До срока ничего не запускается: серия правок не тратит лимит на каждую.
  await builder.whenIdle();
  assert.equal(runs.length, 0);
  await flush();
  assert.equal(runs.length, 1);
  assert.equal((await latest())?.versionNumber, 3);
  assert.equal((await latest())?.status, 'done');
  // Прогон уже на этой версии — повторная причина «настройки» его не повторяет.
  builder.scheduleAutoCheck(CALLER, 'bot-1', ['config']);
  await flush();
  assert.equal(runs.length, 1);
});

test('автопроверка: выключена, нет вопросов, не бот — прогона нет', async () => {
  const off = await setup({ bot: { autoCheck: { enabled: false } } });
  await off.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await off.flush();
  assert.equal(off.runs.length, 0);

  const empty = await setup({ cases: [] });
  await empty.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await empty.flush();
  assert.equal(empty.runs.length, 0);

  // Персональный помощник: настройки не планируют проверку.
  const assistant = await setup({ type: 'assistant' });
  await assistant.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await assistant.flush();
  assert.equal(assistant.runs.length, 0);

  assert.equal(autoCheckEnabled(null), false);
  assert.equal(autoCheckEnabled(settings()), true, 'нет поля — включена');
});

test('автопроверка: исправления владельца запускают её, прочие настройки — нет', async () => {
  const { bots, runs, flush, bot } = await setup();
  const greeting = await bots.updateSettings(CALLER, 'bot-1', { greeting: 'Привет!' });
  assert.ok(greeting.ok);
  await flush();
  assert.equal(runs.length, 0);
  const corrected = await bots.updateSettings(CALLER, 'bot-1', {
    corrections: [{ question: 'Доставка?', answer: '1 500 ₸ по городу.' }],
  });
  assert.ok(corrected.ok);
  await flush();
  assert.equal(runs.length, 1);
  // Переключатель из запроса не стирает записанный сервером отпечаток моделей.
  const models = (await bot())?.autoCheck?.models;
  assert.ok(models);
  const toggled = await bots.updateSettings(CALLER, 'bot-1', { autoCheck: { enabled: false } });
  assert.ok(toggled.ok);
  assert.deepEqual((await bot())?.autoCheck, { enabled: false, models });
});

test('автопроверка: смена моделей Auto замечается на ответе посетителю', async () => {
  const { builder, bots, store, runs, flush, bot } = await setup();
  const ask = async (content: string) => {
    const sent = await bots.send('lisa-shop', { visitorId: VISITOR, content });
    assert.ok(sent.ok);
    assert.match(sent.message.content, /Ответ на:/);
  };
  // Агент ещё не проверялся после этого шага: отпечатка нет — выкладка не запускает проверок у всех.
  await ask('Привет');
  await flush();
  assert.equal(runs.length, 0);

  await builder.runTests(CALLER, 'bot-1', true);
  await builder.whenIdle();
  assert.equal((await bot())?.autoCheck?.models, builder.autoModels(), 'прогон записал модели');
  await ask('Сколько доставка?');
  await flush();
  assert.equal(runs.length, 1, 'модели те же — повторной проверки нет');

  // Модель за алиасом сменилась (у бота — отпечаток прошлых моделей).
  const solution = await store.getSolution(OWNER.userId, 'bot-1');
  assert.ok(solution?.bot);
  await store.updateSolution(
    { ...solution, bot: { ...solution.bot, autoCheck: { enabled: true, models: 'old' } } },
    solution.version,
  );
  assert.equal(modelsChanged((await bot()) ?? null, builder.autoModels()), true);
  await ask('Сколько доставка?');
  await ask('А в выходные?');
  await flush();
  assert.equal(runs.length, 2, 'несколько ответов — одна проверка');
  assert.equal((await bot())?.autoCheck?.models, builder.autoModels());
});

test('автопроверка: смена моделей не переносит срок, правки владельца — переносят', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { builder, runs } = await setup();
  const settle = async () => {
    for (let index = 0; index < 20; index += 1)
      await new Promise((resolve) => setImmediate(resolve));
    await builder.whenIdle();
  };

  builder.scheduleAutoCheck(CALLER, 'bot-1', ['corrections']);
  t.mock.timers.tick(DELAY / 2);
  builder.scheduleAutoCheck(CALLER, 'bot-1', ['models']);
  t.mock.timers.tick(DELAY / 2);
  await settle();
  assert.equal(runs.length, 1, 'ответ посетителю не отложил проверку');

  builder.scheduleAutoCheck(CALLER, 'bot-1', ['corrections']);
  t.mock.timers.tick(DELAY / 2);
  builder.scheduleAutoCheck(CALLER, 'bot-1', ['corrections']);
  t.mock.timers.tick(DELAY / 2);
  await settle();
  assert.equal(runs.length, 1, 'вторая правка перенесла срок');
  t.mock.timers.tick(DELAY / 2);
  await settle();
  assert.equal(runs.length, 2);
});

test('автопроверка: идёт прогон — проверка после него; за сутки не больше лимита', async () => {
  const { builder, runs, flush, store } = await setup();
  // Прогон «идёт» (например, ручной): автопроверка переносится, а не стартует вторым.
  const started = await builder.runTests(CALLER, 'bot-1', true);
  assert.ok(started.ok);
  await builder.whenIdle();
  const current = await store.latestRun(OWNER.userId, 'bot-1');
  assert.ok(current);
  await store.updateRun({ ...current, status: 'running' }, current.version);
  builder.scheduleAutoCheck(CALLER, 'bot-1', ['corrections']);
  await builder.flushAutoChecks();
  assert.equal(runs.length, 1, 'второй прогон не начался');
  const again = await store.latestRun(OWNER.userId, 'bot-1');
  assert.ok(again);
  await store.updateRun({ ...again, status: 'done' }, again.version);
  await flush();
  assert.equal(runs.length, 2, 'после прогона — отложенная проверка');

  for (let index = 1; index < AUTO_CHECKS_PER_DAY + 2; index += 1) {
    builder.scheduleAutoCheck(CALLER, 'bot-1', ['corrections']);
    await flush();
  }
  // Ручной прогон в лимит автопроверок не входит: авто — ровно AUTO_CHECKS_PER_DAY.
  assert.equal(runs.length, 1 + AUTO_CHECKS_PER_DAY);
});

test('автопроверка: без зависимости autoCheck ничего не планируется', async () => {
  const store = new MemoryBuilderStore();
  const builder = new BuilderService({
    store,
    discovery: new MemoryDiscoveryStore(),
    gateway: { stream: async () => undefined },
  });
  assert.equal(builder.scheduleAutoCheck(CALLER, 'bot-1', ['config']), false);
});

test('настройки бота: переключатель автопроверки, отпечаток моделей — только сервер', () => {
  assert.deepEqual(botSettingsBodySchema.parse({ autoCheck: { enabled: false } }), {
    autoCheck: { enabled: false },
  });
  assert.equal(
    botSettingsBodySchema.safeParse({ autoCheck: { enabled: true, models: 'x' } }).success,
    false,
  );
});

const manyCases = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    testCase(`c-${index}`, `Вопрос ${index + 1}: сколько стоит доставка?`, index),
  );

test('прогон: лимит резервируется по вопросу — 20 вопросов идут и без тарифа (500 кредитов в сутки)', async () => {
  // Данные владельца побольше: потолок ответа растёт вместе с промптом.
  const { builder, latest } = await setup({
    cases: manyCases(20),
    config: { knowledge: 'Доставка по Алматы — 1 500 ₸. '.repeat(130) },
  });
  const solution = await builder.get(OWNER.userId, 'bot-1');
  assert.ok(solution?.kind === 'assistant');
  const quote = builder.testQuote(solution.config, solution.cases, solution.solution.bot);
  // Потолок всего прогона больше суточного лимита без тарифа — целиком его зарезервировать нельзя.
  assert.ok(quote.maxCredits > 500, `потолок ${quote.maxCredits}`);
  const started = await builder.runTests(CALLER, 'bot-1', true);
  assert.ok(started.ok);
  await builder.whenIdle();
  const run = await latest();
  assert.equal(run?.results.length, 20);
  assert.ok(run?.results.every((item) => item.status === 'done' && item.judge?.verdict === 'pass'));
});

test('прогон: лимит кончился посреди — остальные вопросы с ошибкой лимита, без вызовов модели', async () => {
  const day = `acct-day:${OWNER.userId}:${NOW.toISOString().slice(0, 10)}`;
  let afterExhausted = 0;
  let exhausted = false;
  const { builder, latest } = await setup({
    cases: manyCases(4),
    // Второй вопрос (вызовы 3–4): параллельно потрачен весь суточный лимит.
    beforeCall: async (call, counters) => {
      if (exhausted) afterExhausted += 1;
      if (call === 3) {
        await counters.reserve([{ key: day, limitUsd: 1e9 }], 0.5);
        exhausted = true;
      }
    },
  });
  const started = await builder.runTests(CALLER, 'bot-1', true);
  assert.ok(started.ok);
  await builder.whenIdle();
  const run = await latest();
  assert.ok(run);
  assert.equal(run.status, 'done');
  assert.deepEqual(
    run.results.map((item) => item.status),
    ['done', 'done', 'failed', 'failed'],
  );
  assert.equal(run.results[2]?.error?.code, 'build_allowance_exhausted');
  assert.equal(afterExhausted, 1, 'после исчерпания — только судья уже начатого вопроса');
});
