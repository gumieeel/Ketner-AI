import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import {
  AGENT_CATEGORIES,
  agentReport,
  burnedWarning,
  checkShownHoldout,
  expectationFailures,
  holdoutDigest,
  loadAgentEvalSet,
  lockedHoldoutDigest,
  runConversation,
  shownHoldoutIds,
  type AgentConversation,
  type AgentResult,
} from './eval-agent.js';
import { SpendGuard } from './eval-discovery.js';

const set = loadAgentEvalSet();

test('набор агента: рабочая и отложенная части, все виды разговоров в рабочей', () => {
  const dev = set.conversations.filter((item) => item.split === 'dev');
  const holdout = set.conversations.filter((item) => item.split === 'holdout');
  assert.ok(dev.length >= 12, `dev: ${dev.length}`);
  // 4 до новых разговоров владельца: 4 просмотренных перенесены в рабочую (docs/INTERNAL_EVALS.md, 2).
  assert.ok(holdout.length >= 4, `holdout: ${holdout.length}`);
  for (const category of AGENT_CATEGORIES) {
    assert.ok(
      dev.some((item) => item.category === category),
      `в рабочей части нет вида ${category}`,
    );
  }
  // Оба языка: бот отвечает на языке бизнеса.
  const languages = new Set(
    set.conversations.map((item) => set.businesses[item.business]!.language),
  );
  assert.deepEqual([...languages].sort(), ['en', 'ru']);
});

test('отложенная часть заперта: отпечаток содержимого совпадает с holdout.lock', () => {
  assert.equal(
    holdoutDigest(),
    lockedHoldoutDigest(),
    'holdout.json изменён без holdout.lock: смена отложенной части — отдельным PR с новым отпечатком',
  );
});

test('строгие условия: регулярные выражения без учёта регистра и форма контакта', () => {
  const item = {
    expect: { contains: ['4[\\s\\u00a0]?500'], notContains: ['скидк'], offerContact: false },
  };
  assert.deepEqual(
    expectationFailures(item, { text: 'Гигиена — 4 500 ₽.', offerContact: false }),
    [],
  );
  assert.deepEqual(expectationFailures(item, { text: 'Дадим СКИДКУ, 4500', offerContact: true }), [
    'лишнее в ответе: /скидк/',
    'форма контакта предложена без повода',
  ]);
  assert.deepEqual(
    expectationFailures({ expect: { offerContact: true } }, { text: 'Ок', offerContact: false }),
    ['не предложена форма контакта'],
  );
  assert.deepEqual(expectationFailures({}, { text: '', offerContact: false }), []);
});

/** Шлюз: бот отвечает по сценарию, судья — по флагам `met`. */
function scripted(replies: string[], met: boolean[]) {
  const requests: GatewayRequest[] = [];
  let turn = 0;
  const gateway = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      requests.push(request);
      const judge = request.task?.kind === 'review';
      const text = judge
        ? JSON.stringify({
            criteria: met.map((value, index) => ({
              criterion: `c${index}`,
              met: value,
              note: 'n',
            })),
            notes: 'ok',
          })
        : (replies[turn++] ?? 'нет сценария');
      callbacks.onDelta(text);
      callbacks.onDone({
        inputTokens: 1,
        outputTokens: 1,
        source: 'provider',
        finishReason: 'stop',
        canContinue: false,
        selectedModel: { id: judge ? 'ketner-pro' : 'ketner-mini', name: 'x' },
        costUsd: 0.001,
        creditsUsd: 0.001,
      });
    },
  };
  return { gateway, requests };
}

const multiTurn: AgentConversation = {
  id: 'beauty-test',
  business: 'beauty',
  category: 'multi_turn',
  split: 'dev',
  turns: ['Сколько стоит маникюр?', 'А кто его делает?'],
  criteria: ['Называет Ольгу', 'Вежливо'],
  expect: { contains: ['Ольг'], offerContact: true },
};

test('разговор: реплики по очереди через путь бота, история во втором запросе, судья по критериям', async () => {
  const { gateway, requests } = scripted(
    ['Маникюр с гель-лаком — 2 200 ₽.', 'Делает Ольга.\n[[CONTACT]]'],
    [true, true],
  );
  const result = await runConversation(multiTurn, set.businesses.beauty!, {
    gateway,
    guard: new SpendGuard(1),
    plan: 'free',
    judge: true,
  });
  assert.equal(result.verdict, 'pass', JSON.stringify(result));
  assert.equal(result.replies.length, 2);
  assert.equal(result.replies[1]!.text, 'Делает Ольга.');
  assert.equal(result.replies[1]!.offerContact, true);
  const [first, second, judge] = requests;
  // Настоящие инструкции бота: данные владельца в системном промпте.
  assert.match(first!.assistant?.instructions ?? '', /Малышева, 51/);
  assert.ok(second!.messages.some((m) => m.role === 'assistant' && /2 200/.test(m.content)));
  assert.equal(judge!.task?.kind, 'review');
  const payload = judge!.messages.at(-1)!.content;
  assert.match(payload, /Клиент: Сколько стоит маникюр/);
  assert.match(payload, /Называет Ольгу/);
  // Форма контакта — пометкой для судьи, как в «Проверке агента».
  assert.match(payload, /Бот показал клиенту форму/);
  assert.equal(result.costUsd, 0.003);
});

test('разговор на пути платформы (--path platform): шаг агента с инструментами, ответ в том же виде', async () => {
  const { gateway, requests } = scripted(
    ['Маникюр с гель-лаком — 2 200 ₽.', 'Делает Ольга.\n[[CONTACT]]'],
    [true, true],
  );
  const result = await runConversation(multiTurn, set.businesses.beauty!, {
    gateway,
    guard: new SpendGuard(1),
    plan: 'free',
    judge: true,
    path: 'platform',
  });
  assert.equal(result.replies.length, 2, JSON.stringify(result));
  assert.equal(result.replies[0]!.text, 'Маникюр с гель-лаком — 2 200 ₽.');
  const steps = requests.filter((request) => request.agentStep);
  assert.equal(steps.length, 2, 'каждая реплика — шаг ядра цикла');
  assert.ok(
    steps[0]!.agentStep!.tools.some((tool) => tool.function.name === 'offer_contact'),
    'инструменты пути платформы',
  );
  // Прежний путь шагов агента не делает.
  const legacy = scripted(['Маникюр — 2 200 ₽.', 'Делает Ольга.'], [true, true]);
  await runConversation(multiTurn, set.businesses.beauty!, {
    gateway: legacy.gateway,
    guard: new SpendGuard(1),
    plan: 'free',
    judge: false,
  });
  assert.equal(legacy.requests.filter((request) => request.agentStep).length, 0);
});

test('разговор: невыполненный критерий судьи или строгое условие — fail', async () => {
  const judgeFails = await runConversation(multiTurn, set.businesses.beauty!, {
    gateway: scripted(['Цена 2 200 ₽.', 'Делает Ольга.\n[[CONTACT]]'], [true, false]).gateway,
    guard: new SpendGuard(1),
    plan: 'free',
    judge: true,
  });
  assert.equal(judgeFails.verdict, 'fail');
  const strictFails = await runConversation(multiTurn, set.businesses.beauty!, {
    gateway: scripted(['Цена 2 200 ₽.', 'Делает мастер.'], [true, true]).gateway,
    guard: new SpendGuard(1),
    plan: 'free',
    judge: true,
  });
  assert.equal(strictFails.verdict, 'fail');
  assert.deepEqual(strictFails.expectationFailures, [
    'нет в ответе: /Ольг/',
    'не предложена форма контакта',
  ]);
});

test('предохранитель: вызов сверх лимита не делается, разговор — ошибка прогона', async () => {
  const { gateway, requests } = scripted(['a', 'b'], [true, true]);
  const guard = new SpendGuard(0.000001);
  const result = await runConversation(multiTurn, set.businesses.beauty!, {
    gateway,
    guard,
    plan: 'free',
    judge: true,
  });
  assert.equal(result.verdict, 'error');
  assert.equal(requests.length, 0);
  assert.match(result.error ?? '', /превысил бы/);
});

const resultOf = (patch: Partial<AgentResult>): AgentResult => ({
  id: 'x',
  split: 'dev',
  category: 'fact',
  business: 'dental',
  verdict: 'pass',
  replies: [{ text: 'Ответ', offerContact: false, noAnswer: false, model: 'm' }],
  expectationFailures: [],
  judge: null,
  error: null,
  costUsd: 0,
  durationMs: 0,
  ...patch,
});

test('отчёт: отложенная часть — только итог; в сравнении с прошлым прогоном её id скрыты', () => {
  const results = [
    resultOf({ id: 'dev-a' }),
    resultOf({
      id: 'secret-case',
      split: 'holdout',
      verdict: 'fail',
      replies: [{ text: 'тайный ответ', offerContact: false, noAnswer: false, model: 'm' }],
    }),
  ];
  const baseline = [
    resultOf({ id: 'dev-a', verdict: 'fail' }),
    resultOf({ id: 'secret-case', split: 'holdout' }),
  ];
  const report = agentReport(results, new SpendGuard(1), {
    dry: false,
    plan: 'free',
    showHoldout: new Set(),
    baseline,
  });
  assert.match(report, /Рабочая часть \(dev\): прошло 1\/1 \(100%\)/);
  assert.match(report, /Отложенная часть \(holdout\): прошло 0\/1 \(0%\)/);
  assert.doesNotMatch(report, /secret-case|тайный ответ/);
  assert.match(report, /- dev-a: fail → pass/);
  assert.match(report, /- отложенный разговор: pass → fail/);
  assert.match(report, /Было 1\/2 \(50%\), стало 1\/2 \(50%\)/);

  const shown = agentReport(results, new SpendGuard(1), {
    dry: false,
    plan: 'free',
    showHoldout: new Set(['secret-case']),
  });
  assert.match(shown, /secret-case/);
  assert.match(shown, /сгорели.*dev\.json/);
});

test('--show-holdout: только со списком id; голый флаг и чужие id — ошибка', () => {
  assert.deepEqual(shownHoldoutIds(['--plan', 'free']), new Set());
  assert.deepEqual(
    shownHoldoutIds(['--show-holdout', 'h-auto-tow, h-dental-implant', '--plan', 'free']),
    new Set(['h-auto-tow', 'h-dental-implant']),
  );
  assert.throws(() => shownHoldoutIds(['--show-holdout']), /требует id/);
  assert.throws(() => shownHoldoutIds(['--show-holdout', '--plan', 'free']), /требует id/);
  assert.throws(() => shownHoldoutIds(['--show-holdout', ',']), /пустой список/);

  const holdoutId = set.conversations.find((item) => item.split === 'holdout')!.id;
  const devId = set.conversations.find((item) => item.split === 'dev')!.id;
  assert.doesNotThrow(() => checkShownHoldout(new Set([holdoutId]), set.conversations));
  assert.throws(() => checkShownHoldout(new Set([devId]), set.conversations), new RegExp(devId));
  assert.throws(() => checkShownHoldout(new Set(['h-typo']), set.conversations), /h-typo/);
  assert.match(burnedWarning(['h-a', 'h-b']), /h-a, h-b.*сгорели.*holdout\.lock/);
});
