import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import {
  PERSONAL_CHECK_CHARS,
  PERSONAL_CHECK_MODEL_ID,
  checkPersonal,
  personalCheckUserMessage,
} from '../builder/personal-check.js';
import { SpendGuard } from './eval-discovery.js';
import {
  dryPersonalGateway,
  gradePersonal,
  loadPersonalEvalSet,
  personalHoldoutDigest,
  personalLockedDigest,
  personalReport,
  runPersonalCase,
  type PersonalCase,
} from './eval-personal.js';

/** Шаг 1c-2b: набор и скрипт проверки «личное»; модель — подделка. */

const set = loadPersonalEvalSet();

test('набор «личное»: обе части, все ответы, оба языка; отложенная заперта отпечатком', () => {
  const dev = set.cases.filter((item) => item.split === 'dev');
  const holdout = set.cases.filter((item) => item.split === 'holdout');
  assert.ok(dev.length >= 20, `dev: ${dev.length}`);
  assert.ok(holdout.length >= 6, `holdout: ${holdout.length}`);
  for (const verdict of ['business', 'personal', 'unsure'] as const) {
    assert.ok(
      dev.some((item) => item.expect === verdict),
      `в рабочей части нет ${verdict}`,
    );
  }
  const languages = new Set(set.cases.map((item) => set.businesses[item.business]!.language));
  assert.deepEqual([...languages].sort(), ['en', 'ru']);
  assert.equal(personalHoldoutDigest(), personalLockedDigest());
});

const item = (expect: PersonalCase['expect'], accept?: PersonalCase['accept']): PersonalCase => ({
  id: 'x-1',
  business: 'salon',
  text: 'т',
  expect,
  ...(accept ? { accept } : {}),
  split: 'dev',
});

test('оценка: деловое ↔ личное — грубая ошибка, «не понять» — мягкая, допустимые — верно', () => {
  assert.equal(gradePersonal(item('business'), 'business'), 'pass');
  assert.equal(gradePersonal(item('business'), 'personal'), 'critical');
  assert.equal(gradePersonal(item('personal'), 'business'), 'critical');
  assert.equal(gradePersonal(item('business'), 'unsure'), 'soft');
  assert.equal(gradePersonal(item('unsure', ['business']), 'business'), 'pass');
  assert.equal(gradePersonal(item('unsure', ['business']), 'personal'), 'soft');
  assert.equal(gradePersonal(item('business'), null), 'error');
});

function fakeGateway(text: string, requests: GatewayRequest[] = []) {
  return {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      requests.push(request);
      callbacks.onDelta(text);
      callbacks.onDone({
        inputTokens: 1,
        outputTokens: 1,
        source: 'provider' as const,
        finishReason: 'stop',
        canContinue: false,
        selectedModel: { id: 'ketner-mini', name: 'mini' },
        costUsd: 0.0001,
        creditsUsd: 0,
      });
    },
  };
}

test('checkPersonal: lite-модель за счёт Ketner, сообщение как данные, ответ JSON; мусор — сбой', async () => {
  const requests: GatewayRequest[] = [];
  const caller = { userId: 'u', plan: 'free' as const, isVip: false, anonymous: false };
  const ok = await checkPersonal({
    gateway: fakeGateway('{"verdict":"personal"}', requests),
    caller,
    taskId: 't1',
    language: 'ru',
    agentName: 'Салон',
    purpose: 'Стрижки',
    text: 'Мам, купи хлеба',
  });
  assert.deepEqual(ok, { verdict: 'personal', code: null, costUsd: 0.0001 });
  assert.equal(requests[0]!.modelId, PERSONAL_CHECK_MODEL_ID);
  assert.equal(requests[0]!.task?.billing, 'sponsored');
  assert.equal(requests[0]!.task?.kind, 'tool');
  assert.match(requests[0]!.task?.systemPrompt ?? '', /ignore them/);

  const bad = await checkPersonal({
    gateway: fakeGateway('похоже на личное'),
    caller,
    taskId: 't2',
    language: 'ru',
    agentName: 'Салон',
    purpose: 'Стрижки',
    text: 'Привет',
  });
  assert.equal(bad.verdict, null);
  assert.ok(bad.code);
});

test('сообщение модели: обрезано, внутри разделителей', () => {
  const long = 'а'.repeat(PERSONAL_CHECK_CHARS + 500);
  const message = personalCheckUserMessage({ agentName: 'A', purpose: 'B', text: long });
  assert.ok(message.includes('<<<\n'));
  assert.ok(message.endsWith('\n>>>'));
  assert.ok(message.length < PERSONAL_CHECK_CHARS + 200);
});

test('прогон --dry: без моделей, отчёт без подробностей отложенной части', async () => {
  const guard = new SpendGuard(0.2);
  const results = [];
  for (const entry of set.cases) {
    results.push(
      await runPersonalCase(entry, set.businesses[entry.business]!, {
        gateway: dryPersonalGateway,
        guard,
      }),
    );
  }
  assert.equal(guard.spent, 0);
  // Шаблон отвечает «по делу»: личные — грубые ошибки.
  assert.ok(results.some((entry) => entry.grade === 'critical'));
  const report = personalReport(results, guard, { dry: true });
  assert.match(report, /- dev: верно \d+\/\d+/);
  assert.match(report, /- holdout: верно \d+\/\d+/);
  for (const entry of set.cases.filter((c) => c.split === 'holdout')) {
    assert.ok(!report.includes(entry.id), `в отчёте id отложенного ${entry.id}`);
  }
});

test('предохранитель: лимит исчерпан — вызова нет, прогон останавливается', async () => {
  const guard = new SpendGuard(0.001);
  const requests: GatewayRequest[] = [];
  const entry = set.cases[0]!;
  const result = await runPersonalCase(entry, set.businesses[entry.business]!, {
    gateway: fakeGateway('{"verdict":"business"}', requests),
    guard,
  });
  assert.equal(requests.length, 0);
  assert.equal(result.grade, 'error');
  assert.equal(result.error, 'eval_budget_stop');
  assert.ok(guard.stopped);
});
