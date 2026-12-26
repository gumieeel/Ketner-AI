import assert from 'node:assert/strict';
import test from 'node:test';
import { SpendGuard } from './eval-discovery.js';
import {
  dryLearnGateway,
  learnHoldoutLocked,
  learnMisses,
  learnReport,
  loadLearnEvalSet,
  runLearnCase,
} from './eval-learn.js';

/** Набор и скрипт проверки «ИИ учится на правках»; модель — подделка. */
test('набор заперт; лишнее предложение — промах; отложенная часть в отчёте — только счёт', async () => {
  const set = loadLearnEvalSet();
  assert.ok(learnHoldoutLocked());
  const find = (id: string) => set.find((item) => item.id === id)!;
  const text = 'Женская стрижка — 5 000 ₸';
  const right = { kind: 'fact', text, replaces: 'known-1' } as const;
  assert.deepEqual(learnMisses(find('new-price'), right), []);
  assert.equal(learnMisses(find('new-price'), { ...right, replaces: null }).length, 1);
  assert.equal(learnMisses(find('new-price'), null).length, 1);
  assert.equal(learnMisses(find('thanks'), right).length, 1);
  const guard = new SpendGuard(0.5);
  const run = (id: string, budget = guard) =>
    runLearnCase(find(id), { gateway: dryLearnGateway, guard: budget });
  const report = learnReport([await run('thanks'), await run('h-warranty')], guard);
  assert.match(report, /dev: прошло 1\/1\n- holdout: прошло 0\/1/);
  assert.doesNotMatch(report, /h-warranty/);
  assert.deepEqual((await run('thanks', new SpendGuard(0.00001))).misses, ['лимит расходов']);
});
