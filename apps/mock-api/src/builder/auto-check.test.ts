import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { BuildAllowance, SERVICE_FREE_BUILD_DAILY_USD } from '../billing/build-allowance.js';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import type { TierId } from '../services/tiers.js';
import {
  AUTO_CHECK_MIN_SERVICE_POOL_LEFT,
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
    /** Тариф владельца; нет — аккаунт без тарифа (автопроверка по умолчанию выключена). */
    tier?: TierId;
    /** Перед каждым вызовом модели: номер вызова с единицы. */
    beforeCall?: (call: number, counters: MemoryCounterStore) => Promise<void>;
    canaryBotSlug?: string;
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
    allowance: new BuildAllowance({
      counters: () => counters,
      now: () => NOW,
      tierOf: () => options.tier ?? null,
    }),
    now: () => NOW,
    autoCheck: { delayMs: DELAY },
    ...(options.canaryBotSlug ? { canaryBotSlug: options.canaryBotSlug } : {}),
  });
  const bots = new BotService({
    store,
    builder,
    balanceUsd: () => 1,
    owner: (id) => (id === OWNER.userId ? OWNER : null),
    notifyLead: async () => undefined,
    now: () => NOW,
  });
  /** Ещё один агент владельца (по умолчанию — бот с одним вопросом). */
  const addSolution = async (id: string, bot: Partial<BotSettings> = {}) => {
    const type = options.type ?? 'customer_bot';
    const solution: Solution = {
      id,
      ownerId: OWNER.userId,
      type,
      template: type === 'customer_bot' ? 'customer_bot' : 'personal_assistant',
      bot: type === 'customer_bot' ? settings(bot) : null,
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
      { solutionId: id, number: 1, config: config(options.config), createdAt: NOW.toISOString() },
      (options.cases ?? [testCase('c-1', 'Сколько стоит доставка?')]).map((item) => ({
        ...item,
        id: id === 'bot-1' ? item.id : `${id}:${item.id}`,
        solutionId: id,
      })),
    );
  };
  await addSolution('bot-1', options.bot);
  /** Выполнить отложенные автопроверки и дождаться их прогонов. */
  const flush = async () => {
    await builder.flushAutoChecks();
    await builder.whenIdle();
  };
  const latest = () => store.latestRun(OWNER.userId, 'bot-1');
  const bot = async () => (await store.getSolution(OWNER.userId, 'bot-1'))?.bot ?? null;
  return { store, builder, bots, judged, runs, flush, latest, bot, counters, addSolution };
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
  const { builder, runs, flush, latest } = await setup({ tier: 'start' });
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

  const empty = await setup({ cases: [], tier: 'start' });
  await empty.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await empty.flush();
  assert.equal(empty.runs.length, 0);

  // Персональный помощник: настройки не планируют проверку.
  const assistant = await setup({ type: 'assistant' });
  await assistant.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await assistant.flush();
  assert.equal(assistant.runs.length, 0);

  assert.equal(autoCheckEnabled(null, true), false);
  // Нет выбора владельца — умолчание по тарифу; явный выбор сильнее умолчания в обе стороны.
  assert.equal(autoCheckEnabled(settings(), true), true, 'с тарифом — включена');
  assert.equal(autoCheckEnabled(settings(), false), false, 'без тарифа — выключена');
  assert.equal(autoCheckEnabled(settings({ autoCheck: { models: 'm' } }), false), false);
  assert.equal(autoCheckEnabled(settings({ autoCheck: { enabled: true } }), false), true);
  assert.equal(autoCheckEnabled(settings({ autoCheck: { enabled: false } }), true), false);
});

test('автопроверка: у бота-канарейки (CANARY_BOT_SLUG) её нет даже с тарифом и включённой', async () => {
  const { builder, runs, flush } = await setup({
    tier: 'start',
    bot: { autoCheck: { enabled: true } },
    canaryBotSlug: 'lisa-shop',
  });
  assert.equal(
    builder.autoCheckOn(OWNER.userId, settings({ autoCheck: { enabled: true } })),
    false,
  );
  await builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await flush();
  assert.equal(runs.length, 0);
  assert.equal(builder.autoCheckOn(OWNER.userId, settings({ slug: 'other-shop' })), true);
});

test('автопроверка: исправления владельца запускают её, прочие настройки — нет', async () => {
  const { bots, runs, flush, bot } = await setup({ tier: 'start' });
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
  const { builder, bots, store, runs, flush, bot } = await setup({ tier: 'start' });
  const ask = async (content: string) => {
    const sent = await bots.send('lisa-shop', { visitorId: VISITOR, content });
    assert.ok(sent.ok);
    assert.match(sent.message!.content, /Ответ на:/);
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
  const { builder, runs } = await setup({ tier: 'start' });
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
  const { builder, runs, flush, store } = await setup({ tier: 'start' });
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

const SERVICE_DAY = `service-day:${NOW.toISOString().slice(0, 10)}`;

test('автопроверка без тарифа: по умолчанию выключена, включённая владельцем — работает', async () => {
  const { builder, runs, flush, bot } = await setup();
  assert.equal(builder.autoCheckOn(OWNER.userId, await bot()), false);
  await builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await flush();
  assert.equal(runs.length, 0, 'умолчание без тарифа — прогона нет');

  // Ручной прогон — как раньше; отпечаток моделей пишется, а выбор владельца за него — нет.
  const manual = await builder.runTests(CALLER, 'bot-1', true);
  assert.ok(manual.ok);
  await builder.whenIdle();
  assert.equal(runs.length, 1);
  assert.deepEqual((await bot())?.autoCheck, { models: builder.autoModels() });
  assert.equal(builder.autoCheckOn(OWNER.userId, await bot()), false, 'прогон её не включил');

  const on = await setup({ bot: { autoCheck: { enabled: true } } });
  await on.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await on.flush();
  assert.equal(on.runs.length, 1, 'явный выбор сильнее умолчания');
  // Отпечаток моделей не стирает выбор владельца.
  assert.deepEqual((await on.bot())?.autoCheck, { enabled: true, models: on.builder.autoModels() });
});

test('автопроверка без тарифа: бюджет сервиса меньше половины — автопрогона нет, ручной можно', async (t) => {
  const logs: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => logs.push(args.join(' ')));
  const half = SERVICE_FREE_BUILD_DAILY_USD * AUTO_CHECK_MIN_SERVICE_POOL_LEFT;

  // Ровно половина осталась — ещё можно.
  const edge = await setup({ bot: { autoCheck: { enabled: true } } });
  await edge.counters.reserve([{ key: SERVICE_DAY, limitUsd: 1e9 }], half);
  await edge.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await edge.flush();
  assert.equal(edge.runs.length, 1);

  const low = await setup({ bot: { autoCheck: { enabled: true } } });
  await low.counters.reserve([{ key: SERVICE_DAY, limitUsd: 1e9 }], half + 0.01);
  await low.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  low.builder.scheduleAutoCheck(CALLER, 'bot-1', ['corrections']);
  await low.flush();
  assert.equal(low.runs.length, 0, 'любая причина — не стартует');
  assert.ok(logs.some((line) => line.includes('автопроверка bot-1: service_pool_low')));
  // Владельцу — без ошибки, а ручной «Запустить» — по обычным правилам.
  const manual = await low.builder.runTests(CALLER, 'bot-1', true);
  assert.ok(manual.ok);
  await low.builder.whenIdle();
  assert.equal(low.runs.length, 1);

  // С тарифом прогон идёт не из бюджета сервиса — порог его не касается.
  const tier = await setup({ tier: 'start' });
  await tier.counters.reserve([{ key: SERVICE_DAY, limitUsd: 1e9 }], SERVICE_FREE_BUILD_DAILY_USD);
  await tier.builder.updateConfig(CALLER, 'bot-1', config({ knowledge: 'Другое' }));
  await tier.flush();
  assert.equal(tier.runs.length, 1);
});

test('автопроверка: смена моделей Auto у N агентов без тарифа не запускает прогонов по умолчанию', async () => {
  const { bots, runs, flush, addSolution, builder } = await setup({
    bot: { autoCheck: { models: 'old' } },
  });
  const N = 6;
  for (let index = 2; index <= N; index += 1)
    await addSolution(`bot-${index}`, { slug: `lisa-${index}`, autoCheck: { models: 'old' } });
  // Один владелец сам включил проверку — только у него и будет прогон.
  await addSolution('bot-on', { slug: 'lisa-on', autoCheck: { enabled: true, models: 'old' } });
  const slugs = [
    'lisa-shop',
    ...Array.from({ length: N - 1 }, (_, i) => `lisa-${i + 2}`),
    'lisa-on',
  ];
  for (const slug of slugs) {
    const sent = await bots.send(slug, { visitorId: VISITOR, content: 'Привет' });
    assert.ok(sent.ok, slug);
  }
  assert.notEqual(builder.autoModels(), 'old');
  await flush();
  assert.deepEqual(
    runs.map((run) => run.solutionId),
    ['bot-on'],
  );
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
