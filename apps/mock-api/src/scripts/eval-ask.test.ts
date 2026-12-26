import assert from 'node:assert/strict';
import test from 'node:test';
import {
  askHoldoutLocked,
  askMisses,
  askReport,
  dryAskGateway,
  loadAskEvalSet,
  runAskCase,
} from './eval-ask.js';
import { SpendGuard } from './eval-discovery.js';

/** Набор и скрипт проверки шага «узнать у клиента»; модель — подделка. */
test('набор заперт; сверка строгая; отложенная часть в отчёте — только счёт', async () => {
  const set = loadAskEvalSet();
  assert.ok(askHoldoutLocked());
  const item = set.find(({ id }) => id === 'refuses')!;
  assert.deepEqual(askMisses(item, { values: { need: 'ремонт ванной' }, refused: ['budget'] }), []);
  assert.equal(askMisses(item, { values: { budget: 5 }, refused: [] }).length, 3);
  const guard = new SpendGuard(0.5);
  const run = (id: string, budget = guard) =>
    runAskCase(
      set.find((one) => one.id === id)!,
      { gateway: dryAskGateway, guard: budget },
    );
  const report = askReport([await run('only-question'), await run('hold-a')], guard);
  assert.match(report, /dev: прошло 1\/1\n- holdout: прошло 0\/1/);
  assert.doesNotMatch(report, /hold-a/);
  assert.deepEqual((await run('slang', new SpendGuard(0.00001))).misses, ['лимит расходов']);
});
