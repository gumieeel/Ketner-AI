import assert from 'node:assert/strict';
import test from 'node:test';
import { SpendGuard } from './eval-discovery.js';
import {
  VISIT_FIXTURES,
  dryFirstReplyGateway,
  firstReplyHoldoutLocked,
  firstReplyReport,
  loadFirstReplyEvalSet,
  runFirstReplyCase,
} from './eval-first-reply.js';

/** Набор и скрипт проверки первого ответа; модель — подделка. */
test('набор заперт, прогон без моделей проходит, отложенная часть в отчёте — только счёт', async () => {
  const set = loadFirstReplyEvalSet();
  assert.ok(firstReplyHoldoutLocked());
  const guard = new SpendGuard(0.5);
  const run = (id: string, budget = guard) => {
    const item = set.cases.find((candidate) => candidate.id === id)!;
    const business = set.businesses[item.business]!;
    return runFirstReplyCase(item, business, { gateway: dryFirstReplyGateway, guard: budget });
  };
  const results = [await run('price-hygiene'), await run('hold-kids')];
  assert.deepEqual(
    results.map((item) => [item.source, item.verdict]),
    [
      ['model', 'pass'],
      ['model', 'pass'],
    ],
  );
  const report = firstReplyReport(results, guard);
  assert.match(report, /holdout: прошло 1\/1/);
  assert.doesNotMatch(report, /hold-kids/);
  // Сообщения о визите — тем же скриптом.
  assert.ok(firstReplyHoldoutLocked(VISIT_FIXTURES));
  const visits = loadFirstReplyEvalSet(VISIT_FIXTURES);
  assert.ok(visits.cases.every((item) => item.visit));
  const created = visits.cases.find((item) => item.id === 'created-prepare')!;
  const deps = { gateway: dryFirstReplyGateway, guard };
  const { source } = await runFirstReplyCase(created, visits.businesses.dental!, deps);
  assert.equal(source, 'model');
  const stopped = await run('price-hygiene', new SpendGuard(0.0001));
  assert.equal(stopped.source, 'template');
  assert.equal(stopped.verdict, 'error');
});
