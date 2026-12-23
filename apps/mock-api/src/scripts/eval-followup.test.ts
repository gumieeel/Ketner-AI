import assert from 'node:assert/strict';
import test from 'node:test';
import { SpendGuard } from './eval-discovery.js';
import {
  dryFollowupGateway,
  followupHoldoutDigest,
  followupLockedDigest,
  followupReport,
  loadFollowupEvalSet,
  runFollowupCase,
} from './eval-followup.js';

/** Шаг 1e-3b: набор и скрипт проверки текста напоминаний; модель — подделка. */

const set = loadFollowupEvalSet();

test('набор напоминаний: обе части, все шаги, последний говорит клиент или бизнес; отложенная заперта', () => {
  const dev = set.cases.filter((item) => item.split === 'dev');
  assert.ok(dev.length >= 10, `dev: ${dev.length}`);
  assert.ok(set.cases.length - dev.length >= 4);
  assert.deepEqual([...new Set(dev.map((item) => item.step))].sort(), [1, 2, 3]);
  assert.ok(set.cases.every((item) => item.turns.some((turn) => turn.role === 'customer')));
  assert.equal(followupHoldoutDigest(), followupLockedDigest());
});

test('прогон: фраза модели или шаблон; в отчёте отложенной части — только счёт; лимит расходов', async () => {
  const guard = new SpendGuard(0.5);
  const run = (id: string, template = false) => {
    const item = set.cases.find((candidate) => candidate.id === id)!;
    return runFollowupCase(item, set.businesses[item.business]!, {
      gateway: dryFollowupGateway,
      guard,
      template,
    });
  };
  const model = await run('price-manicure');
  assert.equal(model.source, 'model');
  assert.match(model.text, /^Здравствуйте! Остались вопросы\? Если уже не нужно/);
  assert.equal(model.verdict, 'pass');
  const template = await run('price-manicure', true);
  assert.equal(template.source, 'template');
  assert.match(template.text, /Удалось подумать/);

  const holdout = await run('hold-pedicure');
  const report = followupReport([model, holdout], guard);
  assert.match(report, /holdout: прошло 1\/1/);
  assert.doesNotMatch(report, /hold-pedicure/);

  const item = set.cases[0]!;
  const stopped = await runFollowupCase(item, set.businesses[item.business]!, {
    gateway: { stream: async () => assert.fail('лимит исчерпан — вызова нет') },
    guard: new SpendGuard(0.0001),
  });
  assert.equal(stopped.source, 'error');
  assert.equal(stopped.verdict, 'error');
});
