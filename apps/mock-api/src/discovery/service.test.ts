import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { MemoryBudgetStore } from './budget.js';
import { stagePolicy, type PolicyOptions } from './model-policy.js';
import {
  DiscoveryService,
  chargedCredits,
  normalizePlanSteps,
  type DiscoveryCaller,
} from './service.js';
import { MemoryDiscoveryStore } from './store.js';
import { BuildAllowance } from '../billing/build-allowance.js';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import { setProductSwitchForTests } from '../product-switches.js';
import { analysisV2Enabled, setAnalysisV2ForTests } from './pilot.js';
import type { TierId } from '../services/tiers.js';
import { PricingService } from '../pricing/service.js';
import { MemoryPricingStore } from '../pricing/store.js';

/** Политика этапов, как у сервиса: анализ v2 (B7) — поиск возможностей на Sonnet. */
const V2 = {
  get pilot() {
    return analysisV2Enabled();
  },
};

// Возможности «API» и «GitHub» живут в закрытых разделах (product-switches.ts); здесь проверяется
// механика «нужна настройка», поэтому разделы открыты для этого файла.
setProductSwitchForTests('developerApi', true);
setProductSwitchForTests('code', true);

const SHORT = 'Веду интернет-магазин, много однотипных вопросов от покупателей.';
const LONG =
  `${SHORT} Отвечаю примерно 40 раз в неделю по 10 минут. Данные в таблицах, CRM нет. `.repeat(3);

const CONTEXT_WITH_QUESTIONS = JSON.stringify({
  domain: 'Интернет-магазин',
  summary: 'Много однотипных вопросов',
  tasks: [
    {
      id: 't1',
      title: 'Ответы покупателям',
      timesPerWeek: null,
      minutesEach: null,
      source: 'user',
    },
  ],
  // Ключевые факты известны, кроме того, где хранятся заказы: о нём вопрос (key-facts.ts).
  recurringProcesses: [{ title: 'Вопрос покупателя', steps: ['Пишет', 'Отвечаю вручную'] }],
  profile: { customerChannels: ['website'], monthlyRequests: 160 },
  questions: [
    {
      id: 'q1',
      text: 'Где сейчас хранятся заказы?',
      reason: 'Интеграции',
      optional: false,
      kind: 'text',
      fact: 'data_location',
    },
  ],
});
const CONTEXT_NO_QUESTIONS = JSON.stringify({
  domain: 'Интернет-магазин',
  summary: 'Много однотипных вопросов',
  tasks: [
    {
      id: 't1',
      title: 'Ответы покупателям',
      timesPerWeek: 40,
      minutesEach: 10,
      evidence: 'Отвечаю примерно 40 раз в неделю по 10 минут',
      source: 'user',
    },
  ],
  recurringProcesses: [{ title: 'Вопрос покупателя', steps: ['Пишет', 'Отвечаю вручную'] }],
  tools: [{ text: 'Таблицы', source: 'user' }],
  profile: { customerChannels: ['website'], monthlyRequests: 160 },
});
const DISCOVERY = JSON.stringify({
  summary: 'Больше всего поможет ИИ в ответах покупателям.',
  opportunities: [
    {
      title: 'Автоответы в почте',
      problem: 'Однотипные письма',
      solution: 'ИИ отвечает сам',
      requires: ['email', 'text_generation'],
      effort: 'high',
      impact: { taskId: 't1', automationShare: 'high', benefit: 'Меньше ручных ответов' },
    },
    {
      title: 'Черновики ответов',
      problem: 'Однотипные вопросы',
      solution: 'ИИ пишет черновик, вы проверяете',
      requires: ['text_generation'],
      effort: 'low',
      impact: { taskId: 't1', automationShare: 'medium', benefit: 'Быстрее отвечать' },
    },
    {
      title: 'Свой скрипт через API',
      problem: 'Ручное копирование',
      solution: 'Скрипт вызывает модель',
      requires: ['api_access'],
      effort: 'medium',
      impact: { taskId: null, automationShare: 'low', benefit: 'Меньше копирования' },
    },
  ],
});

const PLAN = JSON.stringify({
  summary: 'Начните с черновиков в чате.',
  steps: [
    { id: 'a', title: 'Соберите вопросы', dependsOn: ['c'], doneWhen: 'Есть список' },
    { id: 'b', title: 'Попробуйте в чате', dependsOn: ['a', 'a', 'b'], doneWhen: 'Есть черновик' },
    { id: 'c', title: 'Сравните время', dependsOn: ['b', 'zz'], doneWhen: 'Есть замер' },
  ],
  risks: ['Ошибки в ответах'],
  successCriteria: ['Ответ за минуту'],
});

interface Script {
  context?: string;
  discovery?: string;
  plan?: string;
  failPlan?: number;
  failDiscovery?: number;
  costUsd?: number;
  creditsUsd?: number;
}

function fakeGateway(script: Script) {
  const requests: GatewayRequest[] = [];
  let discoveryFailures = script.failDiscovery ?? 0;
  let planFailures = script.failPlan ?? 0;
  return {
    requests,
    gateway: {
      async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
        requests.push(request);
        const stage = request.task?.id.split(':')[1];
        if (stage === 'discovery' && discoveryFailures > 0) {
          discoveryFailures -= 1;
          callbacks.onError({ code: 'provider_error', message: 'Модель недоступна' });
          return;
        }
        if (stage === 'plan' && planFailures > 0) {
          planFailures -= 1;
          callbacks.onError({ code: 'provider_error', message: 'Модель недоступна' });
          return;
        }
        const text =
          stage === 'context'
            ? (script.context ?? CONTEXT_WITH_QUESTIONS)
            : stage === 'plan'
              ? (script.plan ?? PLAN)
              : (script.discovery ?? DISCOVERY);
        callbacks.onDelta(text);
        callbacks.onDone({
          inputTokens: 100,
          outputTokens: 100,
          source: 'provider',
          finishReason: 'stop',
          canContinue: false,
          selectedModel: { id: request.modelId, name: request.modelId },
          costUsd: script.costUsd ?? 0.002,
          // Как настоящий шлюз: бесплатный анализ и бесплатный лимит (funding) баланс не списывают.
          creditsUsd:
            request.task?.billing === 'sponsored' || request.funding
              ? 0
              : (script.creditsUsd ?? 0.004),
        });
      },
    },
  };
}

function setup(
  options: {
    script?: Script;
    freeDailyUsd?: number;
    exhausted?: string[];
    now?: () => Date;
    /** Тарифы аккаунтов (B6): анализы по тарифу. */
    tiers?: Record<string, TierId>;
    /** Уже потрачено на анализы по тарифу в этом месяце, $ (месячный предохранитель). */
    analysesSpent?: Record<string, number>;
    discoveryModel?: PolicyOptions['discoveryModel'];
    /** Разделы Ketner открыты всем. */
    ownServices?: boolean;
  } = {},
) {
  const store = new MemoryDiscoveryStore();
  const budget = new MemoryBudgetStore();
  const fake = fakeGateway(options.script ?? {});
  // Платные этапы платит бесплатный лимит создания и проверки (P2); `exhausted` — у кого он исчерпан.
  const counters = new MemoryCounterStore();
  const allowance = new BuildAllowance({
    counters: () => counters,
    tierOf: (userId) => options.tiers?.[userId] ?? null,
    ...(options.now ? { now: options.now } : {}),
  });
  const month = (options.now?.() ?? new Date()).toISOString().slice(0, 7);
  for (const userId of options.exhausted ?? []) {
    void counters.reserve([{ key: `acct:${userId}:${month}`, limitUsd: 1e9 }], 1.5);
  }
  for (const [userId, spent] of Object.entries(options.analysesSpent ?? {})) {
    void counters.reserve([{ key: `analyses:${userId}:${month}`, limitUsd: 1e9 }], spent);
  }
  const service = new DiscoveryService({
    store,
    budget,
    gateway: fake.gateway,
    allowance,
    userCapabilities: () => ({ hasPurchasedCredits: false, githubConnected: false }),
    freeDailyUsd: options.freeDailyUsd ?? 5,
    budgetTimeZone: 'UTC',
    ...(options.now ? { now: options.now } : {}),
    ...(options.discoveryModel ? { discoveryModel: options.discoveryModel } : {}),
    ...(options.ownServices ? { ownServicesOpen: () => true } : {}),
  });
  return { store, budget, service, requests: fake.requests, allowance };
}

let guestSeq = 0;
function guest(ipHash = `ip-${Math.random()}`): DiscoveryCaller {
  guestSeq += 1;
  return {
    userId: `guest_tester${String(guestSeq).padStart(4, '0')}`,
    plan: 'free',
    isVip: false,
    anonymous: true,
    guest: true,
    ipHash,
    ipLimited: true,
  };
}

function account(id: string, options: Partial<DiscoveryCaller> = {}): DiscoveryCaller {
  return {
    userId: id,
    plan: 'credits',
    isVip: false,
    anonymous: false,
    guest: false,
    ipHash: `ip-${id}`,
    ipLimited: false,
    ...options,
  };
}

const create = (
  service: DiscoveryService,
  caller: DiscoveryCaller,
  extra: Partial<Parameters<DiscoveryService['create']>[0]> = {},
) =>
  service.create({
    caller,
    email: null,
    text: SHORT,
    language: 'ru',
    idempotencyKey: null,
    ...extra,
  });

test('бесплатный сценарий гостя: разбор → вопросы → ответы → возможности; платит сервис из бюджета', async () => {
  const { service, budget, requests } = setup();
  const caller = guest();
  const created = await create(service, caller);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.analysis.status, 'analyzing');
  await service.whenIdle();

  // Резервы: разбор, поиск, план — по потолкам этапов.
  const reserved = await budget.forAnalysis(created.analysis.id);
  assert.deepEqual(reserved.map((item) => item.stage).sort(), ['context', 'discovery', 'plan']);
  assert.equal(
    reserved.find((item) => item.stage === 'plan')?.capUsd,
    stagePolicy('free', 'plan', 'ru').capUsd,
  );

  let view = await service.get(caller.userId, created.analysis.id);
  assert.equal(view?.analysis.status, 'needs_answers');
  assert.equal(view?.analysis.questions.length, 1);
  // Разбор закрыт по факту: потрачено 0.002, а не потолок.
  const contextReservation = (await budget.forAnalysis(created.analysis.id)).find(
    (item) => item.stage === 'context',
  );
  assert.equal(contextReservation?.status, 'settled');
  assert.equal(contextReservation?.actualUsd, 0.002);

  // Обязательный вопрос без ответа — нельзя.
  const missing = await service.continue(caller, created.analysis.id, { answers: {} });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'answers_required');
  const continued = await service.continue(caller, created.analysis.id, {
    answers: { q1: { value: 'В таблице Google' } },
  });
  assert.equal(continued.ok, true);
  await service.whenIdle();

  view = await service.get(caller.userId, created.analysis.id);
  assert.equal(view?.analysis.status, 'ready');
  assert.deepEqual(view?.analysis.answers, { q1: { value: 'В таблице Google' } });
  assert.equal(view?.analysis.summary, 'Больше всего поможет ИИ в ответах покупателям.');
  // Ответы ушли модели в поиске возможностей.
  assert.match(requests.at(-1)?.messages[0].content ?? '', /В таблице Google/);

  // Статусы считает код; порядок: готовое → настройка → не поддерживается.
  const ordered = [...(view?.opportunities ?? [])].sort((a, b) => a.priority - b.priority);
  assert.deepEqual(
    ordered.map((item) => [item.title, item.feasibilityStatus]),
    [
      ['Черновики ответов', 'ready'],
      ['Свой скрипт через API', 'needs_setup'],
      ['Автоответы в почте', 'not_supported'],
    ],
  );
  // Чисел в описании нет — польза словами.
  assert.ok(ordered.every((item) => item.impact.kind === 'qualitative'));
  assert.equal(chargedCredits(view!.analysis), 0);
  // Все вызовы — бесплатные (sponsored), без подмены модели: и разбор, и поиск — на GPT-6 Luna.
  assert.ok(requests.every((request) => request.task?.billing === 'sponsored'));
  assert.deepEqual(
    [...new Set(requests.map((request) => `${request.task?.id.split(':')[1]}:${request.modelId}`))],
    ['context:ketner-mini', 'discovery:ketner-mini'],
  );
  assert.ok(requests.every((request) => request.strictModel === true));
  // План ещё не запускался: его резерв держится.
  assert.equal(
    (await budget.forAnalysis(created.analysis.id)).find((item) => item.stage === 'plan')?.status,
    'held',
  );
});

test('без вопросов поиск возможностей идёт сразу; часы — по числам из текста пользователя', async () => {
  const { service } = setup({ script: { context: CONTEXT_NO_QUESTIONS } });
  const caller = guest();
  const created = await create(service, caller, { text: LONG });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await service.whenIdle();
  const view = await service.get(caller.userId, created.analysis.id);
  assert.equal(view?.analysis.status, 'ready');
  const drafts = view?.opportunities.find((item) => item.title === 'Черновики ответов');
  assert.equal(drafts?.impact.kind, 'estimate');
  if (drafts?.impact.kind === 'estimate') {
    // 40 × 10 мин = 400 мин/нед; 30–60% → 2–4 ч.
    assert.deepEqual(drafts.impact.hoursPerWeek, [2, 4]);
  }
});

test('один бесплатный анализ в сутки: второй — понятный отказ; больше — на тарифе, без цены в кредитах', async () => {
  const { service } = setup();
  const caller = guest();
  assert.equal((await create(service, caller)).ok, true);
  const second = await create(service, caller);
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.status, 409);
  assert.equal(second.code, 'free_unavailable');
  assert.equal(second.details?.reason, 'daily_limit');
  assert.equal(second.details?.loginRequired, true);
  // Гостю — вход; аккаунту без тарифа — тариф. Цены «за кредиты» нет (B6).
  assert.equal(second.details?.paid, undefined);
  assert.equal(second.details?.tierRequired, false);
  assert.match(second.message, /на тарифе анализов в сутки больше/);
  assert.match(String(second.details?.resetsAt), /T00:00:00\.000Z$/);
});

test('защита от множества аккаунтов: не больше 5 бесплатных в сутки с адреса для гостей и новых аккаунтов', async () => {
  const { service } = setup();
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await create(service, guest('shared-ip'))).ok, true);
  }
  const sixth = await create(service, guest('shared-ip'));
  assert.equal(sixth.ok, false);
  if (!sixth.ok) assert.equal(sixth.details?.reason, 'ip_limit');
  // Старый аккаунт с того же адреса (мобильный оператор) не ограничивается по адресу.
  const old = await create(service, account('old-user', { ipHash: 'shared-ip', plan: 'free' }));
  assert.equal(old.ok, true);
  // Одноразовая почта — без бесплатного анализа.
  const disposable = await service.create({
    caller: account('temp-user', { plan: 'free' }),
    email: 'x@mailinator.com',
    text: SHORT,
    language: 'ru',
    idempotencyKey: null,
  });
  assert.equal(disposable.ok, false);
  if (!disposable.ok) assert.equal(disposable.details?.reason, 'disposable_email');
});

test('бюджет исчерпан: новые бесплатные анализы не стартуют, параллельные запросы не превышают лимит', async () => {
  const capOfScenario = ['context', 'discovery', 'plan'].reduce(
    (sum, stage) => sum + stagePolicy('free', stage as 'context', 'ru', undefined, V2).capUsd,
    0,
  );
  // Бюджет ровно на 3 сценария по потолку.
  const { service, budget, requests } = setup({
    freeDailyUsd: Math.round(capOfScenario * 3.5 * 1e6) / 1e6,
  });
  const results = await Promise.all(Array.from({ length: 10 }, () => create(service, guest())));
  assert.equal(results.filter((item) => item.ok).length, 3);
  const refused = results.find((item) => !item.ok);
  assert.ok(refused && !refused.ok && refused.details?.reason === 'budget_exhausted');
  assert.match(
    refused && !refused.ok ? refused.message : '',
    /^Лимит бесплатных анализов на сегодня исчерпан\. Приходите завтра\.$/,
  );
  const day = await budget.day(service.today());
  assert.ok(day && day.spentUsd + day.reservedUsd <= day.limitUsd);
  await service.whenIdle();
  // Отказ — без вызова модели: ни дешёвой подмены, ни частичного анализа.
  const started = new Set(requests.map((request) => request.task?.id.split(':')[0]));
  assert.equal(started.size, 3);
});

test('бюджет сбрасывается со сменой суток', async () => {
  let now = new Date('2026-10-30T23:50:00.000Z');
  const capOfScenario = ['context', 'discovery', 'plan'].reduce(
    (sum, stage) => sum + stagePolicy('free', stage as 'context', 'ru', undefined, V2).capUsd,
    0,
  );
  const { service } = setup({
    freeDailyUsd: Math.round(capOfScenario * 1.2 * 1e6) / 1e6,
    now: () => now,
  });
  assert.equal((await create(service, guest())).ok, true);
  const refused = await create(service, guest());
  assert.equal(refused.ok, false);
  now = new Date('2026-10-31T00:05:00.000Z');
  assert.equal((await create(service, guest())).ok, true);
  await service.whenIdle();
});

test('анализ одного вида (B6): режим из запроса не действует; без тарифа — бесплатный, один в сутки', async () => {
  const { service, requests, budget } = setup({ script: { context: CONTEXT_NO_QUESTIONS } });
  // Старый сайт ещё может прислать 'paid' или 'deep' — сервер всё равно решает сам.
  const asGuest = await create(service, guest(), { mode: 'paid' });
  assert.equal(asGuest.ok, true);
  if (asGuest.ok) assert.equal(asGuest.analysis.mode, 'free');
  const caller = account('no-tier');
  const first = await create(service, caller, { mode: 'deep' });
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.analysis.mode, 'free');
  await service.whenIdle();
  assert.ok(requests.every((request) => request.task?.billing === 'sponsored'));
  assert.notEqual(await budget.day(service.today()), null);
  const second = await create(service, caller, { mode: 'paid', confirm: true });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.details?.reason, 'daily_limit');
});

test('анализ по тарифу (B6): Start — 3 в сутки, без подтверждения, из месячного счётчика анализов', async () => {
  const { service, requests, budget, allowance } = setup({
    script: { context: CONTEXT_NO_QUESTIONS, costUsd: 0.0044 },
    tiers: { owner: 'start' },
  });
  const caller = account('owner');
  for (let index = 0; index < 3; index += 1) {
    const created = await create(service, caller);
    assert.equal(created.ok, true, `анализ ${index + 1}`);
    if (created.ok) assert.equal(created.analysis.mode, 'paid');
  }
  await service.whenIdle();
  const fourth = await create(service, caller);
  assert.equal(fourth.ok, false);
  if (!fourth.ok) {
    assert.equal(fourth.code, 'tier_daily_limit');
    assert.match(fourth.message, /3 анализов по тарифу Start/);
  }
  // Платит тариф: счётчик анализов, а не лимит на создание и не общий бюджет бесплатных.
  assert.ok(
    requests.every(
      (request) => request.task?.billing === 'user' && request.funding === 'allowance',
    ),
  );
  const status = await allowance.analysisStatus('owner');
  assert.equal(status?.limitUsd, 5);
  assert.ok((status?.spentUsd ?? 0) > 0);
  assert.equal((await allowance.status('owner')).month.spentCredits, 0);
  assert.equal(await budget.day(service.today()), null);
  // Разбор — GPT-6 Luna, поиск возможностей — Sonnet; подмены модели нет.
  assert.deepEqual(
    [...new Set(requests.map((request) => `${request.task?.id.split(':')[1]}:${request.modelId}`))],
    ['context:ketner-mini', 'discovery:claude-sonnet-5.5'],
  );
});

test('анализ по тарифу (B6): месячный предохранитель — 50% цены тарифа; дальше отказ без списаний', async () => {
  const { service, requests } = setup({
    script: { context: CONTEXT_NO_QUESTIONS },
    tiers: { spender: 'start' },
    analysesSpent: { spender: 4.9 },
  });
  const refused = await create(service, account('spender'));
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.status, 402);
    assert.equal(refused.code, 'tier_analyses_exhausted');
    assert.match(refused.message, /На этот месяц анализы по тарифу закончились/);
  }
  assert.equal(requests.length, 0);
});

test('этап упал: статус failed с причиной, повтор берёт новый резерв и доводит анализ', async () => {
  const { service, budget } = setup({
    script: { context: CONTEXT_NO_QUESTIONS, failDiscovery: 1 },
  });
  const caller = guest();
  const created = await create(service, caller);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await service.whenIdle();
  let view = await service.get(caller.userId, created.analysis.id);
  assert.equal(view?.analysis.status, 'failed');
  assert.equal(view?.analysis.stages.discovery?.error?.code, 'provider_error');
  // Упавший вызов без счёта провайдера — ноль в бюджете.
  const failed = (await budget.forAnalysis(created.analysis.id)).find(
    (item) => item.stage === 'discovery' && item.status === 'settled',
  );
  assert.equal(failed?.actualUsd, 0);

  const retried = await service.retry(caller, created.analysis.id);
  assert.equal(retried.ok, true);
  await service.whenIdle();
  view = await service.get(caller.userId, created.analysis.id);
  assert.equal(view?.analysis.status, 'ready');
  assert.equal(view?.opportunities.length, 3);
});

test('этап, зависший после перезапуска сервера, становится прерванным и повторяемым', async () => {
  let now = new Date('2026-10-30T10:00:00.000Z');
  const { service, store } = setup({ now: () => now });
  const caller = guest();
  const created = await create(service, caller);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await service.whenIdle();
  // Имитируем перезапуск посреди этапа: этап «выполняется», фоновой задачи нет.
  const stored = (await store.get(caller.userId, created.analysis.id))!;
  await store.update(
    {
      ...stored,
      status: 'discovering',
      stages: {
        ...stored.stages,
        discovery: { ...stored.stages.discovery!, status: 'running', startedAt: now.toISOString() },
      },
    },
    stored.version,
  );
  now = new Date('2026-10-30T10:20:00.000Z');
  const view = await service.get(caller.userId, created.analysis.id);
  assert.equal(view?.analysis.status, 'failed');
  assert.equal(view?.analysis.stages.discovery?.error?.code, 'interrupted');
});

test('повтор запроса с тем же Idempotency-Key возвращает тот же анализ и не резервирует бюджет второй раз', async () => {
  const { service, budget } = setup();
  const caller = guest();
  const first = await create(service, caller, { idempotencyKey: 'retry-key-123' });
  const second = await create(service, caller, { idempotencyKey: 'retry-key-123' });
  assert.ok(first.ok && second.ok);
  if (!first.ok || !second.ok) return;
  assert.equal(second.duplicate, true);
  assert.equal(second.analysis.id, first.analysis.id);
  const day = await budget.day(service.today());
  const once = ['context', 'discovery', 'plan'].reduce(
    (sum, stage) => sum + stagePolicy('free', stage as 'context', 'ru', undefined, V2).capUsd,
    0,
  );
  assert.ok(day && Math.abs(day.spentUsd + day.reservedUsd - once) < 0.0001 + 0.002 * 2);
  await service.whenIdle();
});

test('чужой анализ не виден и не продолжается', async () => {
  const { service } = setup();
  const owner = guest();
  const created = await create(service, owner);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await service.whenIdle();
  const stranger = guest();
  assert.equal(await service.get(stranger.userId, created.analysis.id), null);
  const result = await service.continue(stranger, created.analysis.id, { answers: {} });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 404);
});

test('черновик ответов сохраняется без вызова модели и переживает перезагрузку', async () => {
  const { service, requests } = setup();
  const caller = guest();
  const created = await create(service, caller);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await service.whenIdle();
  const calls = requests.length;

  const saved = await service.saveAnswers(caller, created.analysis.id, {
    q1: { value: 'В Excel' },
    zz: { value: 'чужой вопрос отбрасывается' },
  });
  assert.equal(saved.ok, true);
  const view = await service.get(caller.userId, created.analysis.id);
  assert.deepEqual(view?.analysis.answers, { q1: { value: 'В Excel' } });
  assert.equal(view?.analysis.status, 'needs_answers');
  assert.equal(requests.length, calls, 'модель не вызывалась');

  // Правка черновика — тоже без модели.
  await service.saveAnswers(caller, created.analysis.id, { q1: { value: 'В Google Таблицах' } });
  const edited = await service.get(caller.userId, created.analysis.id);
  assert.deepEqual(edited?.analysis.answers, { q1: { value: 'В Google Таблицах' } });
  assert.equal(requests.length, calls);

  // Чужой черновик не меняется.
  const stranger = await service.saveAnswers(guest(), created.analysis.id, { q1: { value: 'x' } });
  assert.equal(stranger.ok, false);
  if (!stranger.ok) assert.equal(stranger.status, 404);

  // После запуска поиска черновик не принимается.
  await service.continue(caller, created.analysis.id, { answers: { q1: { value: 'В Excel' } } });
  await service.whenIdle();
  const late = await service.saveAnswers(caller, created.analysis.id, { q1: { value: 'y' } });
  assert.equal(late.ok, false);
  if (!late.ok) assert.equal(late.code, 'analysis_not_waiting');
});

test('после отчёта: те же ответы — модель не вызывается; изменённые — повторный поиск за кредиты с согласием', async () => {
  const { service, budget, requests } = setup();
  const caller = account('user-rerun');
  const created = await create(service, caller);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await service.whenIdle();
  await service.continue(caller, created.analysis.id, { answers: { q1: { value: 'В Excel' } } });
  await service.whenIdle();
  const id = created.analysis.id;
  const before = await service.get(caller.userId, id);
  assert.equal(before?.analysis.status, 'ready');
  const firstOpportunityIds = before?.opportunities.map((item) => item.id);
  const calls = requests.length;
  const budgetBefore = await budget.day(service.today());

  // Те же ответы (пробелы по краям не в счёт) — ничего не запускается.
  const variants: Array<Record<string, { value: string } | { skipped: true }>> = [
    { q1: { value: 'В Excel' } },
    { q1: { value: '  В Excel ' } },
  ];
  for (const answers of variants) {
    const same = await service.continue(caller, id, { answers, confirm: true });
    assert.equal(same.ok, true);
    if (same.ok) assert.equal(same.rerun, false);
  }
  assert.equal(requests.length, calls);

  // Изменённые ответы без согласия — цена и отказ, модель не вызывается.
  const unconfirmed = await service.continue(caller, id, {
    answers: { q1: { value: 'В 1С' } },
  });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) {
    assert.equal(unconfirmed.code, 'confirmation_required');
    const quote = service.rerunQuote(before!.analysis, caller);
    assert.equal(unconfirmed.details?.maxCredits, quote.maxCredits);
    assert.equal(quote.model, 'GPT-6 Luna');
  }
  assert.equal(requests.length, calls);

  // С согласием — один повторный поиск той же моделью, за кредиты, не из бюджета бесплатных.
  const [rerun, doubleClick] = await Promise.all([
    service.continue(caller, id, { answers: { q1: { value: 'В 1С' } }, confirm: true }),
    service.continue(caller, id, { answers: { q1: { value: 'В 1С' } }, confirm: true }),
  ]);
  assert.equal(rerun.ok && doubleClick.ok, true);
  if (rerun.ok && doubleClick.ok) assert.equal(Number(rerun.rerun) + Number(doubleClick.rerun), 1);
  await service.whenIdle();
  assert.equal(requests.length, calls + 1);
  const last = requests.at(-1);
  assert.equal(last?.task?.billing, 'user');
  assert.equal(last?.modelId, 'ketner-mini');
  assert.equal(last?.task?.id, `${id}:discovery:2`);
  assert.match(last?.messages[0].content ?? '', /В 1С/);
  assert.deepEqual(await budget.day(service.today()), budgetBefore, 'бюджет бесплатных не тронут');

  const after = await service.get(caller.userId, id);
  assert.equal(after?.analysis.status, 'ready');
  assert.deepEqual(after?.analysis.answers.q1, { value: 'В 1С' });
  // P2: повторный поиск платит бесплатный лимит, баланс не списан.
  assert.equal(chargedCredits(after!.analysis), 0);
  assert.equal(last?.funding, 'allowance');
  assert.notDeepEqual(
    after?.opportunities.map((item) => item.id),
    firstOpportunityIds,
    'возможности пересчитаны',
  );
});

test('изменить ответы после отчёта: гостю — вход, без баланса — отказ; упавший повторный поиск повторяется за кредиты', async () => {
  const guestCaller = guest();
  const first = setup();
  const created = await create(first.service, guestCaller);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await first.service.whenIdle();
  await first.service.continue(guestCaller, created.analysis.id, {
    answers: { q1: { value: 'A' } },
  });
  await first.service.whenIdle();
  const asGuest = await first.service.continue(guestCaller, created.analysis.id, {
    answers: { q1: { value: 'B' } },
    confirm: true,
  });
  assert.equal(asGuest.ok, false);
  if (!asGuest.ok) assert.equal(asGuest.code, 'login_required');

  // Бесплатный лимит исчерпан — отказ с суммой.
  const user = account('user-poor');
  const poor = setup({ exhausted: [user.userId] });
  const made = await create(poor.service, user);
  if (!made.ok) return assert.fail('анализ не создан');
  await poor.service.whenIdle();
  await poor.service.continue(user, made.analysis.id, { answers: { q1: { value: 'A' } } });
  await poor.service.whenIdle();
  const noMoney = await poor.service.continue(user, made.analysis.id, {
    answers: { q1: { value: 'B' } },
    confirm: true,
  });
  assert.equal(noMoney.ok, false);
  if (!noMoney.ok) assert.equal(noMoney.code, 'build_allowance_exhausted');

  // Повторный поиск упал — повтор идёт снова из бесплатного лимита, без резерва бюджета анализов.
  // Модель здесь дорогая (Sonnet): её цена выше порога подтверждения.
  const flaky = setup({
    script: {},
    discoveryModel: { modelId: 'claude-sonnet-5.5', reasoningEffort: 'medium' },
  });
  const owner = account('user-flaky');
  const analysis = await create(flaky.service, owner);
  if (!analysis.ok) return assert.fail('анализ не создан');
  await flaky.service.whenIdle();
  await flaky.service.continue(owner, analysis.analysis.id, { answers: { q1: { value: 'A' } } });
  await flaky.service.whenIdle();
  const reservationsBefore = (await flaky.budget.forAnalysis(analysis.analysis.id)).length;
  // Повторный поиск после изменения ответов упал (как его записал бы failStage).
  const stored = await flaky.store.get(owner.userId, analysis.analysis.id);
  assert.ok(stored);
  await flaky.store.update(
    {
      ...stored!,
      status: 'failed',
      answers: { q1: { value: 'B' }, q2: { skipped: true } },
      stages: {
        ...stored!.stages,
        discovery: {
          ...stored!.stages.discovery!,
          status: 'failed',
          taskId: `${analysis.analysis.id}:discovery:2`,
          billing: 'user',
          error: { code: 'provider_error', message: 'Модель недоступна' },
        },
      },
    },
    stored!.version,
  );
  const failedView = await flaky.service.get(owner.userId, analysis.analysis.id);
  assert.deepEqual(flaky.service.retryQuote(failedView!.analysis, owner), {
    stage: 'discovery',
    sponsored: false,
    model: 'Claude Sonnet 5.5',
    ...(({ typicalCredits, maxCredits }) => ({ typicalCredits, maxCredits }))(
      flaky.service.rerunQuote(failedView!.analysis, owner),
    ),
    loginRequired: false,
  });
  // Дороже порога подтверждения: без согласия — отказ, с согласием — повтор.
  const unconfirmed = await flaky.service.retry(owner, analysis.analysis.id);
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.code, 'confirmation_required');
  const retried = await flaky.service.retry(owner, analysis.analysis.id, true);
  assert.equal(retried.ok, true);
  await flaky.service.whenIdle();
  assert.equal((await flaky.budget.forAnalysis(analysis.analysis.id)).length, reservationsBefore);
  const call = flaky.requests.at(-1);
  assert.equal(call?.task?.billing, 'user');
  assert.equal(call?.task?.id, `${analysis.analysis.id}:discovery:3`);
  const done = await flaky.service.get(owner.userId, analysis.analysis.id);
  assert.equal(done?.analysis.status, 'ready');
});

test('бюджет меньше одного сценария: предложение сразу говорит, что бесплатного анализа нет', async () => {
  const { service } = setup({ freeDailyUsd: 0.001 });
  const offer = await service.offer(guest(), 'ru');
  assert.equal(offer.tier, null);
  assert.equal(offer.free?.available, false);
  if (offer.free && !offer.free.available) assert.equal(offer.free.reason, 'budget_exhausted');
});

test('предложение по тарифу (B6): сколько в сутки, сколько запущено; сутки или месяц исчерпаны — почему', async () => {
  const { service } = setup({
    script: { context: CONTEXT_NO_QUESTIONS },
    tiers: { owner: 'start', spent: 'growth' },
    analysesSpent: { spent: 14.4 },
  });
  const owner = account('owner');
  const fresh = await service.offer(owner, 'ru');
  assert.equal(fresh.free, null);
  assert.deepEqual(
    { ...fresh.tier, model: undefined },
    { id: 'start', name: 'Start', perDay: 3, usedToday: 0, model: undefined, available: true },
  );
  for (let index = 0; index < 3; index += 1) assert.equal((await create(service, owner)).ok, true);
  await service.whenIdle();
  const used = await service.offer(owner, 'ru');
  assert.equal(used.tier?.usedToday, 3);
  assert.equal(used.tier?.available, false);
  if (used.tier && !used.tier.available) assert.equal(used.tier.reason, 'daily');
  const month = await service.offer(account('spent'), 'ru');
  assert.equal(month.tier?.available, false);
  if (month.tier && !month.tier.available) assert.equal(month.tier.reason, 'month');
});

test('«Сохранить анализ» — только в аккаунте; удаление стирает анализ, но не обнуляет лимит', async () => {
  const { service, budget, store } = setup();
  const visitor = guest();
  const created = await create(service, visitor);
  if (!created.ok) return assert.fail('анализ не создан');
  const id = created.analysis.id;

  // Пока этап идёт — удалить нельзя.
  const busy = await service.remove(visitor, id);
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.equal(busy.code, 'analysis_busy');
  await service.whenIdle();

  const asGuest = await service.setSaved(visitor, id, true);
  assert.equal(asGuest.ok, false);
  if (!asGuest.ok) assert.equal(asGuest.code, 'login_required');

  // После входа анализ переходит в аккаунт и сохраняется.
  const user = account('user-saver');
  assert.equal(await service.claimGuest(user.userId, visitor.userId, id), true);
  const saved = await service.setSaved(user, id, true);
  assert.equal(saved.ok && saved.analysis.saved, true);
  const stranger = await service.setSaved(account('user-stranger'), id, true);
  assert.equal(stranger.ok, false);
  if (!stranger.ok) assert.equal(stranger.status, 404);

  // Удаление: чужой — 404; своё — анализ пропал, резерв плана вернулся в бюджет.
  assert.equal((await service.remove(account('user-stranger'), id)).ok, false);
  const removed = await service.remove(user, id);
  assert.equal(removed.ok, true);
  assert.equal(await service.get(user.userId, id), null);
  const plan = (await budget.forAnalysis(id)).find((item) => item.stage === 'plan');
  assert.equal(plan?.status, 'released');
  // Бесплатный анализ дня уже использован — удаление его не возвращает.
  assert.equal(
    await store.count({ ownerId: user.userId, budgetDay: service.today(), mode: 'free' }),
    1,
  );
});

async function readyAnalysis(service: DiscoveryService, caller: DiscoveryCaller) {
  const created = await create(service, caller);
  if (!created.ok) throw new Error('анализ не создан');
  await service.whenIdle();
  await service.continue(caller, created.analysis.id, { answers: { q1: { value: 'В Excel' } } });
  await service.whenIdle();
  const view = await service.get(caller.userId, created.analysis.id);
  const byTitle = (title: string) => view!.opportunities.find((item) => item.title === title)!.id;
  return { id: created.analysis.id, view: view!, byTitle };
}

test('шаги плана: id по порядку, зависимости только на предыдущие, краткий план — не больше 5', () => {
  const steps = normalizePlanSteps(JSON.parse(PLAN).steps, 'full');
  assert.deepEqual(
    steps.map((step) => [step.id, step.dependsOn, step.status]),
    [
      ['s1', [], 'todo'],
      ['s2', ['s1'], 'todo'],
      ['s3', ['s2'], 'todo'],
    ],
  );
  const many = Array.from({ length: 9 }, (_, index) => ({
    id: `x${index}`,
    title: `Шаг ${index}`,
    description: '',
    dependsOn: [],
    doneWhen: '',
  }));
  assert.equal(normalizePlanSteps(many, 'brief').length, 5);
  assert.equal(normalizePlanSteps(many, 'full').length, 9);
});

test('бесплатный анализ: один краткий план бесплатно из резерва, повтор — без модели, другой — за кредиты с согласием', async () => {
  const { service, budget, requests } = setup();
  const visitor = guest();
  const { id, view, byTitle } = await readyAnalysis(service, visitor);
  assert.equal(service.planOffer(view.analysis, visitor).free.available, true);

  // Неподдерживаемой возможности план не составляется.
  const unsupported = await service.createPlan({
    caller: visitor,
    analysisId: id,
    opportunityId: byTitle('Автоответы в почте'),
  });
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) assert.equal(unsupported.code, 'opportunity_not_supported');

  const drafts = byTitle('Черновики ответов');
  const calls = requests.length;
  const created = await service.createPlan({
    caller: visitor,
    analysisId: id,
    opportunityId: drafts,
  });
  assert.equal(created.ok && created.created, true);
  await service.whenIdle();
  assert.equal(requests.length, calls + 1);
  const call = requests.at(-1)!;
  assert.equal(call.task?.billing, 'sponsored');
  assert.equal(call.modelId, 'ketner-mini');
  assert.equal(call.task?.maxOutputTokens, 2000, 'краткий план');
  // План учитывает ответы пользователя и что нужно для возможности.
  assert.match(call.messages[0].content, /В Excel/);
  assert.match(call.messages[0].content, /Черновики ответов/);

  if (!created.ok) return;
  const plan = await service.getPlan(visitor.userId, created.plan.id);
  assert.equal(plan?.status, 'ready');
  assert.equal(plan?.kind, 'brief');
  assert.deepEqual(
    plan?.steps.map((step) => step.id),
    ['s1', 's2', 's3'],
  );
  assert.equal(plan?.run.creditsUsd, 0);
  // Резерв плана, взятый при создании анализа, закрыт по факту.
  const reservation = (await budget.forAnalysis(id)).find((item) => item.stage === 'plan');
  assert.equal(reservation?.status, 'settled');

  // Повторный запрос к той же возможности — тот же план, модель не вызывается.
  const again = await service.createPlan({
    caller: visitor,
    analysisId: id,
    opportunityId: drafts,
  });
  assert.equal(again.ok && !again.created && again.plan.id === created.plan.id, true);
  assert.equal(requests.length, calls + 1);

  // Другая возможность: бесплатный план уже использован — гостю вход.
  const script = byTitle('Свой скрипт через API');
  const asGuest = await service.createPlan({
    caller: visitor,
    analysisId: id,
    opportunityId: script,
  });
  assert.equal(asGuest.ok, false);
  if (!asGuest.ok) assert.equal(asGuest.code, 'login_required');

  // В аккаунте без тарифа — полный план требует тариф (B6): цены в кредитах нет, модель не вызывается.
  const user = account('user-planner');
  await service.claimGuest(user.userId, visitor.userId, id);
  const after = await service.get(user.userId, id);
  const offer = service.planOffer(after!.analysis, user);
  assert.equal(offer.free.available, false);
  assert.equal(offer.paid.tierRequired, true);
  assert.equal(offer.paid.included, false);
  const noTier = await service.createPlan({
    caller: user,
    analysisId: id,
    opportunityId: script,
    confirm: true,
  });
  assert.equal(noTier.ok, false);
  if (!noTier.ok) {
    assert.equal(noTier.code, 'tier_required');
    assert.match(noTier.message, /Полный план — на тарифе/);
  }
  assert.equal(requests.length, calls + 1);
  assert.equal((await service.plansOf(user.userId, id)).length, 1);
});

test('план по тарифу (B6): всегда полный, входит в тариф — без подтверждения, GPT-6 Luna', async () => {
  const { service, requests, allowance } = setup({ tiers: { 'tier-planner': 'growth' } });
  const owner = account('tier-planner');
  const { id, view, byTitle } = await readyAnalysis(service, owner);
  assert.equal(view.analysis.mode, 'paid');
  const offer = service.planOffer(view.analysis, owner);
  assert.equal(offer.free.available, false);
  assert.equal(offer.paid.included, true);
  assert.equal(offer.paid.confirmationRequired, false);
  const spentBefore = (await allowance.analysisStatus('tier-planner'))!.spentUsd;
  const created = await service.createPlan({
    caller: owner,
    analysisId: id,
    opportunityId: byTitle('Черновики ответов'),
  });
  assert.equal(created.ok && created.created, true);
  await service.whenIdle();
  const call = requests.at(-1)!;
  assert.equal(call.modelId, 'ketner-mini');
  assert.equal(call.task?.billing, 'user');
  assert.equal(call.funding, 'allowance');
  assert.equal(call.task?.maxOutputTokens, 4000, 'полный план');
  if (created.ok) {
    const plan = await service.getPlan(owner.userId, created.plan.id);
    assert.equal(plan?.kind, 'full');
  }
  assert.ok((await allowance.analysisStatus('tier-planner'))!.spentUsd > spentBefore);
});

test('статус шага плана сохраняется; чужой план и чужой шаг недоступны', async () => {
  const { service } = setup();
  const visitor = guest();
  const { id, byTitle } = await readyAnalysis(service, visitor);
  const created = await service.createPlan({
    caller: visitor,
    analysisId: id,
    opportunityId: byTitle('Черновики ответов'),
  });
  if (!created.ok) return assert.fail('план не создан');
  await service.whenIdle();

  const done = await service.updatePlanStep(visitor, created.plan.id, 's1', 'done');
  assert.equal(done.ok, true);
  const reloaded = await service.getPlan(visitor.userId, created.plan.id);
  assert.equal(reloaded?.steps[0].status, 'done');
  assert.ok(reloaded?.steps[0].updatedAt);
  assert.equal(reloaded?.steps[1].status, 'todo');

  const stranger = guest();
  assert.equal(await service.getPlan(stranger.userId, created.plan.id), null);
  const foreign = await service.updatePlanStep(stranger, created.plan.id, 's1', 'todo');
  assert.equal(foreign.ok, false);
  if (!foreign.ok) assert.equal(foreign.status, 404);
  const unknown = await service.updatePlanStep(visitor, created.plan.id, 's9', 'done');
  assert.equal(unknown.ok, false);
});

test('план упал: причина, бесплатный повтор с новым резервом; повторный поиск возможностей заменяет планы', async () => {
  const { service, budget, requests } = setup({ script: { failPlan: 1 } });
  const user = account('user-plan-fail');
  const { id, byTitle } = await readyAnalysis(service, user);
  const created = await service.createPlan({
    caller: user,
    analysisId: id,
    opportunityId: byTitle('Черновики ответов'),
  });
  if (!created.ok) return assert.fail('план не создан');
  await service.whenIdle();
  const failed = await service.getPlan(user.userId, created.plan.id);
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.run.error?.code, 'provider_error');
  assert.deepEqual(service.planRetryQuote(failed!, user, 'ru'), { sponsored: true });

  const retried = await service.retryPlan(user, created.plan.id);
  assert.equal(retried.ok, true);
  await service.whenIdle();
  assert.equal((await service.getPlan(user.userId, created.plan.id))?.status, 'ready');
  assert.equal(requests.at(-1)?.task?.id, `${created.plan.id}:plan:2`);
  assert.equal(requests.at(-1)?.task?.billing, 'sponsored');
  assert.ok(
    (await budget.forAnalysis(id)).some((item) => item.id === `${created.plan.id}:plan:2`),
    'новый резерв под повтор',
  );

  // Повторный поиск возможностей заменяет возможности, а с ними и их планы.
  const rerun = await service.continue(user, id, {
    answers: { q1: { value: 'В 1С' } },
    confirm: true,
  });
  assert.equal(rerun.ok && rerun.rerun, true);
  await service.whenIdle();
  assert.deepEqual(await service.plansOf(user.userId, id), []);
  // Бесплатный план этого анализа уже использован: следующий — за кредиты.
  const view = await service.get(user.userId, id);
  assert.equal(service.planOffer(view!.analysis, user).free.available, false);
});

// ─── Бот для клиентов, когда клиенты пишут в каналы, которых у Ketner нет (решение 16.11.2026) ───

const contextWithChannels = (channels: string[]) =>
  JSON.stringify({ ...JSON.parse(CONTEXT_NO_QUESTIONS), profile: { customerChannels: channels } });

const MESSENGERS_ONLY = JSON.stringify({
  summary: 'Клиенты пишут в WhatsApp.',
  opportunities: [
    {
      title: 'Ответы в WhatsApp',
      area: 'clients',
      problem: 'Однотипные вопросы в WhatsApp',
      solution: 'ИИ отвечает в WhatsApp',
      requires: ['messengers', 'text_generation'],
      effort: 'high',
      impact: { taskId: 't1', automationShare: 'high', benefit: 'Меньше ручных ответов' },
    },
    {
      title: 'Черновики ответов',
      area: 'routine',
      recipe: 'personal_assistant',
      problem: 'Однотипные вопросы',
      solution: 'ИИ пишет черновик, вы проверяете',
      requires: ['text_generation'],
      effort: 'low',
      impact: { taskId: 't1', automationShare: 'medium', benefit: 'Быстрее отвечать' },
    },
    {
      title: 'Автоответы в почте',
      area: 'clients',
      problem: 'Однотипные письма',
      solution: 'ИИ отвечает сам',
      requires: ['email', 'text_generation'],
      effort: 'high',
      impact: { taskId: 't1', automationShare: 'high', benefit: 'Меньше ручных ответов' },
    },
  ],
});

async function readyOpportunities(script: Script) {
  const { service } = setup({ script });
  const caller = guest();
  const created = await create(service, caller, { text: LONG });
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error('not created');
  await service.whenIdle();
  const view = await service.get(caller.userId, created.analysis.id);
  assert.equal(view?.analysis.status, 'ready');
  return [...(view?.opportunities ?? [])].sort((a, b) => a.priority - b.priority);
}

test('клиенты пишут в WhatsApp, модель предложила только ответы в WhatsApp — сервер добавляет бота по ссылке и QR-коду первым', async () => {
  const items = await readyOpportunities({
    context: contextWithChannels(['whatsapp', 'instagram', 'website']),
    discovery: MESSENGERS_ONLY,
  });
  const whatsapp = items.find((item) => item.title === 'Ответы в WhatsApp');
  assert.equal(whatsapp?.feasibilityStatus, 'not_supported', 'честное «пока не поддерживается»');
  const bot = items.find((item) => item.recipe === 'customer_bot');
  assert.ok(bot, 'бот для клиентов добавлен');
  assert.equal(bot.feasibilityStatus, 'ready');
  assert.deepEqual(bot.requires, ['customer_bot_page', 'text_generation']);
  assert.match(bot.solution, /по ссылке, QR-коду и кнопке на сайте/);
  assert.match(bot.solution, /К WhatsApp и Instagram не подключается/);
  // Единственное «можно сейчас» для переписки с клиентами — рекомендуемый старт.
  assert.equal(items[0]?.id, bot.id);
});

test('бот добавляется при любом неподдерживаемом канале переписки (Telegram, чат маркетплейса), но не при сайте и телефоне', async () => {
  for (const [channels, expected] of [
    [['telegram'], /К Telegram не подключается/],
    [['marketplace'], /К чат маркетплейса не подключается/],
  ] as const) {
    const items = await readyOpportunities({
      context: contextWithChannels([...channels]),
      discovery: MESSENGERS_ONLY,
    });
    const bot = items.find((item) => item.recipe === 'customer_bot');
    assert.ok(bot, channels.join());
    assert.match(bot.solution, expected);
  }
  const none = await readyOpportunities({
    context: contextWithChannels(['website', 'phone', 'email', 'offline']),
    discovery: MESSENGERS_ONLY,
  });
  assert.equal(
    none.some((item) => item.recipe === 'customer_bot'),
    false,
  );
});

test('модель уже предложила бота для клиентов — второй не добавляется; есть другое «можно сейчас» для клиентов — бот не первый', async (t) => {
  setProductSwitchForTests('chat', true);
  t.after(() => setProductSwitchForTests('chat', false));
  const withBot = JSON.parse(MESSENGERS_ONLY) as { opportunities: Array<Record<string, unknown>> };
  withBot.opportunities.push({
    title: 'Бот для покупателей',
    area: 'clients',
    recipe: 'customer_bot',
    problem: 'Однотипные вопросы',
    solution: 'Бот по ссылке',
    requires: ['customer_bot_page', 'text_generation'],
    effort: 'low',
    impact: { taskId: 't1', automationShare: 'medium', benefit: 'Меньше ответов' },
  });
  const items = await readyOpportunities({
    context: contextWithChannels(['whatsapp']),
    discovery: JSON.stringify(withBot),
  });
  assert.deepEqual(
    items.filter((item) => item.recipe === 'customer_bot').map((item) => item.title),
    ['Бот для покупателей'],
  );

  const other = JSON.parse(MESSENGERS_ONLY) as { opportunities: Array<Record<string, unknown>> };
  other.opportunities.push({
    title: 'Черновики ответов клиентам',
    area: 'clients',
    recipe: 'personal_assistant',
    problem: 'Однотипные вопросы',
    solution: 'Черновики',
    requires: ['text_generation'],
    effort: 'low',
    impact: { taskId: 't1', automationShare: 'medium', benefit: 'Быстрее отвечать' },
  });
  const ranked = await readyOpportunities({
    context: contextWithChannels(['whatsapp']),
    discovery: JSON.stringify(other),
  });
  const bot = ranked.find((item) => item.recipe === 'customer_bot');
  assert.ok(bot, 'бот всё равно предложен');
  assert.notEqual(ranked[0]?.id, bot.id);
});

test('минимум фактов: тонкий разбор — поиск возможностей ждёт ответов; пропуск ключевого вопроса не принимается', async () => {
  const thinContext = JSON.stringify({
    domain: 'Магазин',
    summary: 'Продаём одежду',
    tasks: [{ id: 't1', title: 'Ответы покупателям', source: 'user' }],
  });
  const { service } = setup({ script: { context: thinContext } });
  const caller = guest();
  const created = await create(service, caller, { text: LONG });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  await service.whenIdle();
  const waiting = await service.get(caller.userId, created.analysis.id);
  assert.equal(waiting?.analysis.status, 'needs_answers', 'длинный текст не отменяет вопросы');
  const ids = waiting?.analysis.questions.map((question) => question.id) ?? [];
  assert.deepEqual(ids, ['f_chan', 'f_flow', 'f_vol', 'f_data']);

  const skipped = await service.continue(caller, created.analysis.id, {
    answers: {
      f_chan: { value: 'WhatsApp' },
      f_flow: { skipped: true },
      f_vol: { value: '  ' },
      f_data: { value: 'В таблице' },
    },
  });
  assert.equal(skipped.ok, false);
  if (!skipped.ok) {
    assert.equal(skipped.code, 'answers_required');
    assert.deepEqual(skipped.details?.questionIds, ['f_flow', 'f_vol']);
    assert.match(skipped.message, /анализ получится общим/);
  }
  const answered = await service.continue(caller, created.analysis.id, {
    answers: {
      f_chan: { value: 'WhatsApp' },
      f_flow: { value: 'Отвечаю сам' },
      f_vol: { value: '10–50 в день' },
      f_data: { value: 'В таблице' },
    },
  });
  assert.equal(answered.ok, true);
  await service.whenIdle();
  const done = await service.get(caller.userId, created.analysis.id);
  assert.equal(done?.analysis.status, 'ready');
});

test('база недоступна: этап упал и отметка о сбое не записалась — отказ пойман, процесс жив', async (t) => {
  const { service, store } = setup({ script: { context: CONTEXT_NO_QUESTIONS } });
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
  t.after(() => {
    process.off('unhandledRejection', onRejection);
    console.error = original;
  });
  // Любая запись анализа отклоняется, как при обрыве соединения (Supabase, код 57P01).
  store.update = () =>
    Promise.reject(
      Object.assign(new Error('terminating connection due to administrator command'), {
        code: '57P01',
      }),
    );
  const caller = guest();
  const created = await create(service, caller, { text: LONG });
  assert.equal(created.ok, true);
  await service.whenIdle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(rejections, []);
  assert.ok(
    logged.some((line) => /\[discovery\] .*отметка о сбое этапа context не записана/.test(line)),
    logged.join('\n'),
  );
});

test('поиск возможностей получает отраслевой плейбук по отрасли из разбора описания', async () => {
  const run = async (profile: Record<string, unknown>) => {
    const context = {
      ...JSON.parse(CONTEXT_NO_QUESTIONS),
      profile: { customerChannels: ['website'], monthlyRequests: 160, ...profile },
    };
    const harness = setup({ script: { context: JSON.stringify(context) } });
    const created = await create(harness.service, guest(), { text: LONG });
    assert.equal(created.ok, true);
    await harness.service.whenIdle();
    const request = harness.requests.find((r) => r.task?.id.split(':')[1] === 'discovery');
    return request?.messages.find((m) => m.role === 'user')?.content ?? '';
  };
  const clinic = await run({ industry: 'medical' });
  assert.match(
    clinic,
    /^<reference>\nСправка: типовые ценные автоматизации для отрасли «Клиники и медицинские центры»/,
  );
  assert.match(clinic, /<\/reference>\nКонтекст и ответы \(JSON\):\n<user_data>/);
  assert.match(
    await run({ industry: 'services', businessModel: 'b2b' }),
    /«B2B-услуги и агентства»/,
  );
  assert.match(await run({}), /«Малый бизнес»/);
});

test('анализ v2 у всех: без тарифа поиск на Luna, по тарифу на Sonnet, без подмены; выключатель — как раньше', async (t) => {
  t.after(() => setAnalysisV2ForTests(null));
  const pilotCap = stagePolicy('free', 'discovery', 'ru', undefined, { pilot: true }).capUsd;
  const currentCap = stagePolicy('free', 'discovery', 'ru').capUsd;

  const run = async (caller: DiscoveryCaller, script: Script = {}) => {
    const harness = setup({
      script: { context: CONTEXT_NO_QUESTIONS, ...script },
      tiers: { 'tier-owner': 'growth' },
    });
    const created = await create(harness.service, caller, { text: LONG });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error('not created');
    await harness.service.whenIdle();
    const discovery = harness.requests.filter((r) => r.task?.id.split(':')[1] === 'discovery');
    const context = harness.requests.find((r) => r.task?.id.split(':')[1] === 'context');
    const reserved = (await harness.budget.forAnalysis(created.analysis.id)).find(
      (item) => item.stage === 'discovery',
    );
    const view = await harness.service.get(caller.userId, created.analysis.id);
    return { discovery, context, reserved, view };
  };

  // Без тарифа: Luna, effort low, strictModel, промпт v2.
  const pilot = await run(account('any-owner', { plan: 'free' }));
  assert.equal(pilot.view?.analysis.status, 'ready');
  assert.deepEqual(
    pilot.discovery.map((r) => [r.modelId, r.strictModel, r.task?.reasoningEffort]),
    [['ketner-mini', true, 'low']],
  );
  assert.match(pilot.discovery[0]!.task?.systemPrompt ?? '', /по ценности для этого бизнеса/);
  assert.equal(pilot.context?.modelId, 'ketner-mini');
  assert.equal(pilot.reserved?.capUsd, pilotCap);
  assert.equal(pilot.view?.analysis.stages.discovery?.model?.id, 'ketner-mini');

  // По тарифу — Sonnet, effort medium; разбор — прежняя модель.
  const paid = await run(account('tier-owner', { plan: 'free' }));
  assert.deepEqual(
    paid.discovery.map((r) => [r.modelId, r.strictModel, r.task?.reasoningEffort]),
    [['claude-sonnet-5.5', true, 'medium']],
  );
  assert.equal(paid.context?.modelId, 'ketner-mini');

  // Гость — как без тарифа.
  const asGuest = await run(guest());
  assert.deepEqual(
    asGuest.discovery.map((r) => r.modelId),
    ['ketner-mini'],
  );

  // Переключатель выключен: всё как раньше.
  setAnalysisV2ForTests(false);
  const other = await run(account('other-owner', { plan: 'free' }));
  assert.deepEqual(
    other.discovery.map((r) => [r.modelId, r.task?.reasoningEffort]),
    [['ketner-mini', 'low']],
  );
  assert.match(other.discovery[0]!.task?.systemPrompt ?? '', /простых в старте/);
  assert.equal(other.reserved?.capUsd, currentCap);

  setAnalysisV2ForTests(null);

  // Sonnet недоступен: этап не удался, другой моделью он не вызывается.
  const failed = await run(account('tier-owner', { plan: 'free' }), { failDiscovery: 5 });
  assert.equal(failed.view?.analysis.status, 'failed');
  assert.ok(failed.discovery.length >= 1);
  assert.ok(
    failed.discovery.every((r) => r.modelId === 'claude-sonnet-5.5' && r.strictModel === true),
    JSON.stringify(failed.discovery.map((r) => r.modelId)),
  );
});

test('анализ v2: ценная автоматизация, которой Ketner пока не умеет, — честная возможность без рецепта и запуска', async () => {
  const soon = JSON.parse(DISCOVERY) as { opportunities: Array<Record<string, unknown>> };
  soon.opportunities.push({
    title: 'Заявки сразу в CRM',
    area: 'sales',
    // Модель ошибочно приписала готовую автоматизацию — сервер её снимает.
    recipe: 'customer_bot',
    problem: 'Заявки теряются между мессенджером и CRM',
    solution: 'Заявка из WhatsApp → агент уточняет бюджет → сделка в amoCRM',
    requires: ['crm', 'messengers', 'text_generation'],
    effort: 'high',
    solutionType: 'workflow',
    impact: { taskId: 't1', automationShare: 'high', benefit: 'Ни одна заявка не теряется' },
  });
  const { service } = setup({
    script: { context: CONTEXT_NO_QUESTIONS, discovery: JSON.stringify(soon) },
  });
  const caller = account('pilot-owner', { plan: 'free' });
  const created = await create(service, caller, { text: LONG });
  if (!created.ok) return assert.fail('не создан');
  await service.whenIdle();
  const view = await service.get(caller.userId, created.analysis.id);
  const crm = view?.opportunities.find((item) => item.title === 'Заявки сразу в CRM');
  assert.ok(crm, 'возможность «скоро» осталась в отчёте');
  assert.equal(crm.feasibilityStatus, 'not_supported');
  assert.equal(crm.recipe, null, 'без рецепта — без кнопки запуска');
});

test('раздел Ketner от модели: рецепт остаётся, сметы нет, план — только когда раздел открыт', async () => {
  const own = JSON.parse(DISCOVERY) as { opportunities: Array<Record<string, unknown>> };
  own.opportunities.push({
    title: 'Своя клиентская база',
    area: 'sales',
    recipe: 'own_crm',
    problem: 'Клиенты записаны в тетради',
    solution: 'Клиенты, сделки и долги в одном месте',
    requires: ['text_generation'],
    dataNeeded: [],
    effort: 'low',
    valueRank: 1,
    impact: { taskId: null, automationShare: 'medium', benefit: 'Никто не потерян' },
  });
  const script = { context: CONTEXT_NO_QUESTIONS, discovery: JSON.stringify(own) };
  for (const open of [false, true]) {
    const { service, requests } = setup({ script, ownServices: open });
    const caller = account('pilot-owner', { plan: 'free' });
    const created = await create(service, caller, { text: LONG });
    if (!created.ok) return assert.fail('не создан');
    await service.whenIdle();
    const view = await service.get(caller.userId, created.analysis.id);
    const crm = view?.opportunities.find((item) => item.title === 'Своя клиентская база');
    assert.equal(crm?.recipe, 'own_crm');
    assert.deepEqual(crm?.requires, ['text_generation', 'own_crm']);
    assert.equal(crm?.feasibilityStatus, 'ready', 'в базе раздел записан готовым');
    assert.match(crm?.dataNeeded[0] ?? '', /Список клиентов/);

    const pricing = new PricingService({ store: new MemoryPricingStore() });
    const rows = await pricing.estimatesFor(view!.analysis, view!.opportunities);
    assert.ok(rows && rows.length > 0);
    assert.ok(!rows.some((row) => row.opportunityIds.includes(crm!.id)), 'сметы у раздела нет');
    assert.deepEqual(await pricing.estimatesFor(view!.analysis, [crm!]), []);

    const plan = await service.createPlan({
      caller,
      analysisId: created.analysis.id,
      opportunityId: crm!.id,
    });
    assert.equal(plan.ok, open);
    if (!plan.ok) {
      assert.equal(plan.code, 'opportunity_not_supported');
      continue;
    }
    await service.whenIdle();
    assert.match(
      requests.at(-1)!.messages[0].content,
      /"readySection":\{"name":"Клиенты и продажи"/,
    );
  }
});

test('проверки сервера после поиска: каналы клиента, которых нет, и личный помощник при закрытом чате', async () => {
  const base = {
    area: 'clients',
    problem: 'Клиенты ждут ответа',
    effort: 'low',
    impact: { taskId: 't1', automationShare: 'medium', benefit: 'Быстрее' },
  };
  const discovery = JSON.stringify({
    summary: 'Проверка',
    opportunities: [
      {
        ...base,
        title: 'ИИ-агент на сайте и в Telegram',
        recipe: 'customer_bot',
        solution: 'Агент отвечает клиентам на сайте и в Telegram.',
        requires: ['customer_bot_page', 'text_generation'],
      },
      {
        ...base,
        title: 'Ответы клиентам в Instagram',
        recipe: null,
        solution: 'Агент отвечает на вопросы в директе Instagram.',
        requires: ['text_generation'],
      },
      {
        ...base,
        title: 'Заявки в таблицу',
        recipe: null,
        solution: 'Заявка с формы попадает в таблицу, менеджер получает уведомление в Telegram.',
        requires: ['spreadsheets_sync'],
      },
      {
        ...base,
        area: 'content',
        title: 'Посты для Telegram-канала компании',
        recipe: 'personal_assistant',
        solution: 'Агент готовит посты и публикует их по расписанию.',
        requires: ['personal_assistant'],
      },
      {
        ...base,
        area: 'documents',
        title: 'Черновики коммерческих предложений',
        recipe: 'personal_assistant',
        solution: 'ИИ пишет черновик КП по короткому заданию.',
        requires: ['personal_assistant'],
      },
    ],
  });
  const { service } = setup({ script: { context: CONTEXT_NO_QUESTIONS, discovery } });
  const caller = guest();
  const created = await create(service, caller, { text: LONG });
  if (!created.ok) return assert.fail('не создан');
  await service.whenIdle();
  const view = await service.get(caller.userId, created.analysis.id);
  const by = (part: string) => view!.opportunities.find((item) => item.title.includes(part))!;

  // Карточка «сейчас»: канал убран из текста, готовая автоматизация осталась.
  const agent = by('ИИ-агент на сайте');
  assert.equal(agent.title, 'ИИ-агент на сайте');
  assert.equal(agent.solution, 'Агент отвечает клиентам на сайте.');
  assert.equal(agent.recipe, 'customer_bot');
  assert.ok(!agent.requires.includes('messengers'));
  // Остальные: нужен канал мессенджеров — «пока не поддерживается».
  const instagram = by('Instagram');
  assert.ok(instagram.requires.includes('messengers'));
  assert.equal(instagram.feasibilityStatus, 'not_supported');
  // Уведомление менеджеру в Telegram — не канал клиента.
  assert.ok(!by('Заявки в таблицу').requires.includes('messengers'));
  // Личный помощник при закрытом чате не называется недостающим.
  const posts = by('Посты');
  assert.ok(!posts.requires.includes('personal_assistant'));
  assert.ok(posts.requires.includes('auto_posting'));
  assert.deepEqual(
    posts.feasibility.blockers.map((item) => item.label),
    ['Посты по расписанию'],
  );
  assert.equal(posts.recipe, null);
  const drafts = by('Черновики');
  assert.deepEqual(drafts.requires, ['text_generation']);
  assert.equal(drafts.recipe, null);
  for (const item of view!.opportunities) {
    assert.ok(
      !item.feasibility.blockers.some((blocker) => /Помощник вам/.test(blocker.label)),
      item.title,
    );
  }
});

// ─── Честность анализа (пункт 7, discovery/honesty.ts) ───────────────────────

test('честность анализа: у каждой рекомендации — что нужно от вас; «хватит без ИИ» сохраняется, отписка — нет', async () => {
  const items = await readyOpportunities({
    context: CONTEXT_NO_QUESTIONS,
    discovery: JSON.stringify({
      summary: 'Часть задач решается без ИИ.',
      opportunities: [
        {
          title: 'Часы работы и адрес',
          area: 'clients',
          problem: 'Каждый день спрашивают, до скольки открыто',
          solution: 'ИИ отвечает на вопрос о часах работы',
          requires: ['customer_bot_page', 'text_generation'],
          recipe: 'customer_bot',
          dataNeeded: [],
          simplerOption: 'Хватит автоответа с часами работы и адресом — без ИИ.',
          effort: 'low',
          impact: { taskId: 't1', automationShare: 'low', benefit: 'Меньше одинаковых вопросов' },
        },
        {
          title: 'Черновики ответов',
          area: 'routine',
          recipe: 'personal_assistant',
          problem: 'Однотипные вопросы',
          solution: 'ИИ пишет черновик, вы проверяете',
          requires: ['text_generation'],
          dataNeeded: ['Примеры ваших удачных ответов'],
          simplerOption: 'нет',
          effort: 'low',
          impact: { taskId: 't1', automationShare: 'medium', benefit: 'Быстрее отвечать' },
        },
        {
          title: 'Связь с 1С',
          area: 'sales',
          problem: 'Остатки смотрят вручную',
          solution: 'ИИ читает остатки',
          requires: ['other'],
          otherRequirement: 'Выгрузка остатков из 1С',
          effort: 'high',
          impact: { taskId: null, automationShare: 'low', benefit: 'Быстрее ответ про наличие' },
        },
      ],
    }),
  });
  // Ни одной рекомендации без «что нужно от вас».
  assert.ok(items.every((item) => item.dataNeeded.length > 0));
  const hours = items.find((item) => item.title === 'Часы работы и адрес')!;
  assert.deepEqual(hours.dataNeeded, [
    'Частые вопросы клиентов и ответы на них',
    'Цены или прайс-лист',
    'Адрес, часы работы и условия',
  ]);
  assert.equal(hours.simplerOption, 'Хватит автоответа с часами работы и адресом — без ИИ.');
  const drafts = items.find((item) => item.title === 'Черновики ответов')!;
  assert.deepEqual(drafts.dataNeeded, ['Примеры ваших удачных ответов']);
  assert.equal(drafts.simplerOption, null);
  const oneC = items.find((item) => item.title === 'Связь с 1С')!;
  assert.deepEqual(oneC.dataNeeded, ['Выгрузка остатков из 1С']);
});
