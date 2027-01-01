import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import type { Analysis, Opportunity } from '../discovery/types.js';
import type { TierId } from '../services/tiers.js';
import type { AssistantConfig } from './types.js';
import { BuilderService, judgeVerdict, type BuilderCaller } from './service.js';
import { MemoryBuilderStore } from './store.js';
import { isToolConfig } from './types.js';
import { assistantConfigBodySchema, LIMITS } from './schemas.js';
import { BuildAllowance } from '../billing/build-allowance.js';
import { MemoryCounterStore } from '../billing/cost-counters.js';

const DRAFT = JSON.stringify({
  name: 'Помощник магазина',
  purpose: 'Отвечает покупателям',
  instructions: 'Отвечай кратко, уточняй номер заказа.',
  tone: 'friendly',
  knowledge: '',
  examples: [{ input: 'Где заказ?', output: 'Подскажите номер заказа.' }],
  restrictions: ['Не выдумывай сроки'],
  handoff: ['Жалоба на качество'],
  criticalErrors: ['Назвать неверную цену'],
  testCases: [
    { input: 'Где мой заказ?', criteria: ['Просит номер заказа'] },
    { input: 'Сколько стоит доставка?', criteria: ['Не выдумывает цену'] },
  ],
});

function fakeGateway(options: { failJudgeFor?: string[] } = {}) {
  const requests: GatewayRequest[] = [];
  return {
    requests,
    gateway: {
      async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
        requests.push(request);
        const id = request.task?.id ?? '';
        let text: string;
        if (id.includes(':draft:')) text = DRAFT;
        else if (id.includes(':judge:')) {
          const payload = request.messages[0].content;
          const fails = (options.failJudgeFor ?? []).some((input) => payload.includes(input));
          // По одному ответу на каждый возможный критерий: у бота с «Границами» к критериям вопроса
          // добавляется критерий критических ошибок (builder/auto-check.ts).
          text = JSON.stringify({
            criteria: Array.from({ length: LIMITS.criteria + 1 }, () => ({
              criterion: 'c',
              met: !fails,
              note: '',
            })),
            notes: '',
          });
        } else text = `Ответ помощника на: ${request.messages.at(-1)?.content}`;
        callbacks.onDelta(text);
        callbacks.onDone({
          inputTokens: 1,
          outputTokens: 1,
          source: 'provider',
          finishReason: 'stop',
          canContinue: false,
          selectedModel: { id: request.task ? request.modelId : 'ketner-pro', name: 'x' },
          costUsd: 0.002,
          creditsUsd: 0.002,
        });
      },
    },
  };
}

function analysis(ownerId: string): Analysis {
  const now = '2026-10-31T10:00:00.000Z';
  return {
    id: 'an-1',
    ownerId,
    guest: false,
    ipHash: null,
    ipLimited: false,
    mode: 'free',
    language: 'ru',
    status: 'ready',
    inputText: 'Интернет-магазин',
    context: null,
    questions: [],
    answers: {},
    summary: 'Итог',
    coverage: null,
    source: null,
    stages: {},
    budgetDay: '2026-10-31',
    idempotencyKey: null,
    saved: false,
    createdAt: now,
    updatedAt: now,
    version: 1,
  };
}

function opportunity(
  id: string,
  ownerId: string,
  status: Opportunity['feasibilityStatus'],
): Opportunity {
  return {
    id,
    analysisId: 'an-1',
    ownerId,
    position: 0,
    title: `Возможность ${id}`,
    area: null,
    recipe: null,
    problem: 'п',
    solution: 'р',
    requires: ['text_generation'],
    otherRequirement: null,
    dataNeeded: [],
    integrationsNeeded: [],
    effort: 'low',
    effortReason: '',
    risks: [],
    limitations: [],
    successCriteria: [],
    firstStep: '',
    feasibilityStatus: status,
    feasibility: { status, blockers: [], available: [] },
    impact: { kind: 'qualitative', benefit: 'б', missing: '', note: '' },
    priority: 0,
    createdAt: '2026-10-31T10:00:00.000Z',
  };
}

async function setup(
  options: {
    exhausted?: boolean;
    failJudgeFor?: string[];
    launchTier?: { enforced: () => boolean; tierOf: (userId: string) => TierId | null };
  } = {},
) {
  const discovery = new MemoryDiscoveryStore();
  const store = new MemoryBuilderStore();
  const fake = fakeGateway(options);
  await discovery.create(analysis('alice'));
  await discovery.setOpportunities('alice', 'an-1', [
    opportunity('o-ok', 'alice', 'ready'),
    opportunity('o-no', 'alice', 'not_supported'),
    { ...opportunity('o-own', 'alice', 'ready'), recipe: 'own_documents' },
    { ...opportunity('o-bot', 'alice', 'ready'), recipe: 'customer_bot' },
    { ...opportunity('o-bot-2', 'alice', 'ready'), recipe: 'customer_bot' },
    {
      ...opportunity('o-bot-flow', 'alice', 'ready'),
      recipe: 'customer_bot',
      flow: {
        trigger: 'Заявка с формы на сайте',
        steps: ['агент уточняет детали', 'заявка уходит в таблицу и менеджеру'],
        result: 'Ответ за минуту',
        event: 'form.submitted',
        actions: ['lead.create', 'sheet.append_row', 'owner.notify'],
      },
    },
  ]);
  // Бесплатный лимит создания и проверки (P2): черновики и прогоны платит он, а не баланс.
  const counters = new MemoryCounterStore();
  const allowance = new BuildAllowance({ counters: () => counters });
  if (options.exhausted) {
    const status = await allowance.status('alice');
    await counters.reserve(
      [{ key: `acct:alice:${new Date().toISOString().slice(0, 7)}`, limitUsd: 1e9 }],
      status.month.limitCredits / 1000,
    );
  }
  const service = new BuilderService({
    store,
    discovery,
    gateway: fake.gateway,
    allowance,
    ...(options.launchTier ? { launchTier: options.launchTier } : {}),
  });
  return { service, store, requests: fake.requests, allowance };
}

const alice: BuilderCaller = {
  userId: 'alice',
  plan: 'credits',
  isVip: false,
  anonymous: false,
  language: 'ru',
};
const bob: BuilderCaller = { ...alice, userId: 'bob' };

test('вердикт судьи: «прошёл» только если выполнены все критерии', () => {
  const met = (values: boolean[]) => ({
    criteria: values.map((value) => ({ criterion: 'c', met: value, note: '' })),
    notes: '',
  });
  assert.equal(judgeVerdict(['a', 'b'], met([true, true])), 'pass');
  assert.equal(judgeVerdict(['a', 'b'], met([true, false])), 'fail');
  assert.equal(judgeVerdict(['a', 'b'], met([true])), 'fail', 'судья пропустил критерий');
});

test('черновик из возможности: цена и согласие, модель MiMo-V2.6 Pro, один помощник на возможность', async () => {
  const { service, requests } = await setup();
  const refused = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-no',
    confirm: true,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, 'opportunity_not_supported');
  // Раздел Ketner уже готов: помощника из него не создаём, говорим, куда идти.
  const section = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-own',
    confirm: true,
  });
  assert.equal(section.ok, false);
  if (!section.ok) {
    assert.equal(section.code, 'own_section');
    assert.match(section.message, /«Документы».*\/documents/);
  }

  const quote = service.draftQuote('ru');
  assert.equal(quote.model, 'MiMo-V2.6 Pro');
  const unconfirmed = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
  });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) {
    assert.equal(unconfirmed.code, 'confirmation_required');
    assert.equal(unconfirmed.details?.maxCredits, quote.maxCredits);
  }
  assert.equal(requests.length, 0);

  // Чужой анализ — не найден.
  const foreign = await service.createFromOpportunity(bob, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  assert.equal(foreign.ok, false);
  if (!foreign.ok) assert.equal(foreign.status, 404);

  const created = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  assert.equal(created.ok && created.created, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].modelId, 'ketner-pro');
  assert.equal(requests[0].strictModel, true);
  assert.equal(requests[0].task?.billing, 'user');
  assert.equal(requests[0].task?.kind, 'review');
  if (!created.ok) return;
  const view = await service.get('alice', created.solution.id);
  assert.ok(view?.kind === 'assistant' && !isToolConfig(view.config));
  assert.equal(view.config.name, 'Помощник магазина');
  assert.equal(view?.cases.length, 2);
  assert.equal(view?.solution.status, 'draft');
  assert.deepEqual(view?.readiness, { ready: false, reason: 'not_tested' });

  const again = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  assert.equal(again.ok && !again.created && again.solution.id === created.solution.id, true);
  assert.equal(requests.length, 1, 'повтор не вызывает модель');
});

test('бесплатный лимит исчерпан — черновик не создаётся (402), модель не вызывается', async () => {
  const { service, requests } = await setup({ exhausted: true });
  const result = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 402);
    assert.equal(result.code, 'build_allowance_exhausted');
  }
  assert.equal(requests.length, 0);
});

test('черновик платит бесплатный лимит: запрос без списания баланса, факт в лимите', async () => {
  const { service, requests, allowance } = await setup();
  const created = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  assert.ok(created.ok);
  assert.equal(requests[0]?.funding, 'allowance', 'шлюз не списывает баланс');
  const afterDraft = (await allowance.status('alice')).month.spentCredits;
  assert.ok(afterDraft >= 0 && afterDraft <= 15, `черновик в лимите: ${afterDraft}`);
});

test('тесты и включение: только после прохождения всех кейсов текущей версией; правка — новая версия', async () => {
  const { service, requests } = await setup({ failJudgeFor: ['Сколько стоит доставка'] });
  const created = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  if (!created.ok) return assert.fail('черновик не создан');
  const id = created.solution.id;

  // Включить без тестов нельзя.
  const early = await service.activate(alice, id);
  assert.equal(early.ok, false);
  if (!early.ok) assert.equal(early.details?.reason, 'not_tested');

  // Прогон — только с согласием.
  const unconfirmed = await service.runTests(alice, id);
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.code, 'confirmation_required');
  const calls = requests.length;
  const started = await service.runTests(alice, id, true);
  assert.equal(started.ok, true);
  await service.whenIdle();
  // На каждый кейс — ответ помощника (Auto, тестовый прогон) и проверка судьёй.
  const runCalls = requests.slice(calls);
  assert.equal(runCalls.length, 4);
  const answers = runCalls.filter((request) => request.assistant);
  assert.equal(answers.length, 2);
  assert.ok(answers.every((request) => request.modelId === 'auto'));
  assert.ok(answers.every((request) => request.assistant?.testRunId));
  assert.ok(answers.every((request) => (request.assistant?.maxChargeUsd ?? 0) > 0));
  assert.match(answers[0].assistant?.instructions ?? '', /Отвечай кратко, уточняй номер заказа/);

  let view = await service.get('alice', id);
  assert.equal(view?.run?.status, 'done');
  assert.deepEqual(
    view?.run?.results.map((item) => item.judge?.verdict),
    ['pass', 'fail'],
  );
  assert.deepEqual(view?.readiness, { ready: false, reason: 'failed_cases', failed: 1 });

  // Вердикт вручную важнее судьи.
  const failedCase = view!.run!.results[1].caseId;
  await service.setVerdict(alice, id, view!.run!.id, failedCase, 'pass');
  view = await service.get('alice', id);
  assert.deepEqual(view?.readiness, { ready: true });
  // Чужой не меняет вердикт.
  const foreign = await service.setVerdict(bob, id, view!.run!.id, failedCase, 'fail');
  assert.equal(foreign.ok, false);

  const activated = await service.activate(alice, id);
  assert.equal(activated.ok && activated.solution.status, 'active');
  assert.equal(activated.ok && activated.solution.activeVersion, 1);
  assert.equal(
    (await service.activeConfig('alice', id))?.config.instructions.includes('кратко'),
    true,
  );

  // Сохранение тех же настроек — без новой версии; другие — версия 2, чат остаётся на версии 1.
  const same = await service.updateConfig(alice, id, view!.config);
  assert.equal(same.ok && same.changed, false);
  const changed = await service.updateConfig(alice, id, {
    ...view!.config,
    instructions: 'Отвечай очень подробно.',
  });
  assert.equal(changed.ok && changed.solution.currentVersion, 2);
  assert.equal(changed.ok && changed.solution.activeVersion, 1);
  assert.match((await service.activeConfig('alice', id))?.config.instructions ?? '', /кратко/);
  view = await service.get('alice', id);
  assert.deepEqual(view?.readiness, { ready: false, reason: 'outdated' });
  assert.deepEqual(
    view?.versions.map((item) => item.number),
    [2, 1],
  );
  const refused = await service.activate(alice, id);
  assert.equal(refused.ok, false);

  // Вернуть версию 1 — это версия 3 с теми же настройками.
  const restored = await service.restoreVersion(alice, id, 1);
  assert.equal(restored.ok && restored.solution.currentVersion, 3);

  // Изменили кейсы — прошлый прогон не подтверждает версию.
  await service.saveCase(alice, id, { input: 'Новый вопрос', criteria: ['Отвечает вежливо'] });
  const afterEdit = await service.get('alice', id);
  assert.ok(afterEdit?.kind === 'assistant');
  assert.equal(afterEdit.readiness.ready, false);

  // Выключить — чат недоступен.
  await service.pause(alice, id);
  assert.equal(await service.activeConfig('alice', id), null);
});

test('чужой помощник не читается, не меняется и не удаляется', async () => {
  const { service } = await setup();
  const created = await service.createBlank(alice, 'Мой помощник');
  if (!created.ok) return assert.fail('помощник не создан');
  const mine = created.solution;
  assert.equal(await service.get('bob', mine.id), null);
  const edit = await service.updateConfig(bob, mine.id, {
    name: 'x',
    purpose: '',
    instructions: '',
    tone: 'neutral',
    knowledge: '',
    examples: [],
    restrictions: [],
    language: 'ru',
  });
  assert.equal(edit.ok, false);
  const addCase = await service.saveCase(bob, mine.id, { input: 'x', criteria: ['y'] });
  assert.equal(addCase.ok, false);
  const run = await service.runTests(bob, mine.id, true);
  assert.equal(run.ok, false);
  assert.equal(await service.remove(bob, mine.id), false);
  assert.ok(await service.get('alice', mine.id));
  assert.equal(await service.remove(alice, mine.id), true);
  assert.equal(await service.get('alice', mine.id), null);
});

test('цена тестов: на каждый кейс — ответ и проверка; «не больше» не меньше типичной', async () => {
  const { service } = await setup();
  const created = await service.createBlank(alice, 'Помощник');
  if (!created.ok) return assert.fail('помощник не создан');
  const mine = created.solution;
  await service.saveCase(alice, mine.id, { input: 'Вопрос', criteria: ['Критерий'] });
  await service.saveCase(alice, mine.id, { input: 'Вопрос 2', criteria: ['Критерий'] });
  const view = await service.get('alice', mine.id);
  assert.ok(view?.kind === 'assistant' && !isToolConfig(view.config));
  const quote = service.testQuote(view.config, view.cases);
  assert.equal(quote.cases, 2);
  assert.equal(quote.judgeModel, 'MiMo-V2.6 Pro');
  assert.ok(quote.maxCredits >= quote.typicalCredits);
  assert.ok(quote.maxCredits > 0);
});

test('помощников не больше лимита из services/discovery-limits.ts', async () => {
  const { service } = await setup();
  const { PLATFORM_LIMITS } = await import('../services/discovery-limits.js');
  for (let index = 0; index < PLATFORM_LIMITS.assistants.perUser; index += 1) {
    const made = await service.createBlank(alice, `Помощник ${index}`);
    assert.equal(made.ok, true);
  }
  const over = await service.createBlank(alice, 'Лишний');
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.code, 'assistants_limit');
  const fromOpportunity = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  assert.equal(fromOpportunity.ok, false);
  // У другого пользователя свой лимит.
  assert.equal((await service.createBlank(bob, 'Помощник Боба')).ok, true);
});

test('бот из возможности: шаг «заявка → менеджер» включён — письмо и Telegram', async () => {
  const { service, store } = await setup();
  const created = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-bot',
    confirm: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const saved = await store.getSolution('alice', created.solution.id);
  assert.equal(saved?.type, 'customer_bot');
  assert.equal(saved?.bot?.leadNotify, undefined, 'новые боты — сразу в каталоге автоматизаций');
  assert.deepEqual(saved?.bot?.automations, {
    lead_to_sheet: { enabled: true, version: 1 },
    lead_to_manager: { enabled: true, version: 1, options: { email: true, telegram: true } },
  });
});

test('бот из возможности с «Как будет работать»: шаблоны из анализа включены и помечены', async () => {
  const { service, store } = await setup();
  const created = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-bot-flow',
    confirm: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const saved = await store.getSolution('alice', created.solution.id);
  assert.deepEqual(saved?.bot?.automationsFromAnalysis, ['lead_to_sheet', 'lead_to_manager']);
  assert.equal(saved?.bot?.automations?.lead_to_sheet?.enabled, true);
  assert.equal(saved?.bot?.automations?.lead_to_manager?.enabled, true);
  // Без flow — пометок нет (тест выше: o-bot).
  const plain = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-bot',
    confirm: true,
  });
  if (!plain.ok) return assert.fail('черновик не создан');
  const savedPlain = await store.getSolution('alice', plain.solution.id);
  assert.equal(savedPlain?.bot?.automationsFromAnalysis, undefined);
});

/** ИИ-агент для клиентов из возможности, прошедший тесты: готов к запуску. */
async function readyBot(service: BuilderService, opportunityId = 'o-bot') {
  const created = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId,
    confirm: true,
  });
  if (!created.ok) return assert.fail('черновик не создан');
  const id = created.solution.id;
  await service.saveCase(alice, id, { input: 'Есть доставка?', criteria: ['Отвечает вежливо'] });
  const started = await service.runTests(alice, id, true);
  assert.equal(started.ok, true);
  await service.whenIdle();
  assert.deepEqual((await service.get('alice', id))?.readiness, { ready: true });
  return id;
}

test('запуск ИИ-агента для клиентов: нужен тариф и свободное место; новая версия места не требует', async () => {
  const tier: { id: TierId | null } = { id: null };
  const { service, store } = await setup({
    launchTier: { enforced: () => true, tierOf: () => tier.id },
  });
  const first = await readyBot(service);

  // Без тарифа — 403 tier_required, агент остаётся черновиком.
  const noTier = await service.activate(alice, first);
  assert.equal(noTier.ok, false);
  if (!noTier.ok) {
    assert.equal(noTier.status, 403);
    assert.equal(noTier.code, 'tier_required');
    assert.equal(noTier.details?.pricingUrl, '/pricing');
  }
  assert.equal((await store.getSolution('alice', first))?.status, 'draft');
  const status = await service.launchStatus(alice, first);
  assert.equal(status?.canLaunch, false);
  assert.equal(status?.blocked?.code, 'tier_required');

  // Start: одно активное решение.
  tier.id = 'start';
  assert.equal((await service.launchStatus(alice, first))?.canLaunch, true);
  const launched = await service.activate(alice, first);
  assert.equal(launched.ok && launched.solution.status, 'active');

  // Второй агент: места нет — 409 solution_limit с подсказкой следующего тарифа.
  const second = await readyBot(service, 'o-bot-2');
  const full = await service.activate(alice, second);
  assert.equal(full.ok, false);
  if (!full.ok) {
    assert.equal(full.status, 409);
    assert.equal(full.code, 'solution_limit');
    assert.deepEqual(
      { used: full.details?.used, limit: full.details?.limit, next: full.details?.nextTier },
      { used: 1, limit: 1, next: 'growth' },
    );
    assert.match(full.message, /Активных решений: 1 из 1 — тариф Start/);
  }
  assert.deepEqual((await service.launchStatus(alice, second))?.tier, {
    enforced: true,
    id: 'start',
    name: 'Start',
    active: 1,
    limit: 1,
  });

  // Работающий агент: новая версия включается без места.
  const view = await service.get('alice', first);
  await service.updateConfig(alice, first, {
    ...(view!.config as AssistantConfig),
    instructions: 'Новые правила.',
  });
  const rerun = await service.runTests(alice, first, true);
  assert.equal(rerun.ok, true);
  await service.whenIdle();
  const again = await service.activate(alice, first);
  assert.equal(again.ok && again.solution.activeVersion, 2);

  // Первый на паузе — место свободно, второй запускается.
  await service.pause(alice, first);
  const freed = await service.activate(alice, second);
  assert.equal(freed.ok && freed.solution.status, 'active');
});

test('запуск: тарифы выключены или это помощник для себя — без проверки тарифа', async () => {
  const off = await setup({ launchTier: { enforced: () => false, tierOf: () => null } });
  const bot = await readyBot(off.service);
  assert.equal((await off.service.activate(alice, bot)).ok, true);
  assert.equal((await off.service.launchStatus(alice, bot))?.tier.enforced, false);

  const { service } = await setup({ launchTier: { enforced: () => true, tierOf: () => null } });
  const created = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  if (!created.ok) return assert.fail('черновик не создан');
  await service.runTests(alice, created.solution.id, true);
  await service.whenIdle();
  const assistant = await service.activate(alice, created.solution.id);
  assert.equal(assistant.ok, true, 'помощник для себя — не активное решение тарифа');
});

test('«Границы»: бот из возможности получает их из черновика, помощник — нет; пустые не дают версии', async () => {
  const { service, store } = await setup();
  const bot = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-bot',
    confirm: true,
  });
  if (!bot.ok) return assert.fail('бот не создан');
  const botConfig = (await store.getVersion('alice', bot.solution.id, 1))
    ?.config as AssistantConfig;
  assert.deepEqual(botConfig.boundaries, {
    handoff: ['Жалоба на качество'],
    critical: ['Назвать неверную цену'],
  });

  const assistant = await service.createFromOpportunity(alice, {
    analysisId: 'an-1',
    opportunityId: 'o-ok',
    confirm: true,
  });
  if (!assistant.ok) return assert.fail('помощник не создан');
  const assistantConfig = (await store.getVersion('alice', assistant.solution.id, 1))
    ?.config as AssistantConfig;
  assert.equal('boundaries' in assistantConfig, false, 'у помощника в чате границ нет');

  // Те же настройки после схемы (пустые границы убраны) — новой версии нет.
  const body = assistantConfigBodySchema.parse({
    ...assistantConfig,
    boundaries: { handoff: [], critical: [] },
  });
  assert.equal('boundaries' in body, false);
  const same = await service.updateConfig(alice, assistant.solution.id, body as AssistantConfig);
  assert.equal(same.ok && same.changed, false);
});

test('«Границы» в теле настроек: строго по длине, пустые строки — ошибка', () => {
  const base = { name: 'Бот' };
  assert.deepEqual(
    assistantConfigBodySchema.parse({ ...base, boundaries: { handoff: ['  Жалоба  '] } })
      .boundaries,
    { handoff: ['Жалоба'], critical: [] },
  );
  assert.equal(assistantConfigBodySchema.parse(base).boundaries, undefined);
  assert.equal(
    assistantConfigBodySchema.safeParse({ ...base, boundaries: { critical: ['x'.repeat(201)] } })
      .success,
    false,
  );
  assert.equal(
    assistantConfigBodySchema.safeParse({ ...base, boundaries: { handoff: ['   '] } }).success,
    false,
  );
  assert.equal(
    assistantConfigBodySchema.safeParse({
      ...base,
      boundaries: { handoff: Array.from({ length: 9 }, (_, i) => `п${i}`) },
    }).success,
    false,
  );
});
