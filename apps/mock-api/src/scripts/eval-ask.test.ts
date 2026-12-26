import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DECIDE_FIXTURES,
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
  // Шаг «решить» — тем же скриптом, свой набор.
  assert.ok(askHoldoutLocked(DECIDE_FIXTURES));
  const decide = loadAskEvalSet(DECIDE_FIXTURES);
  const dry = { gateway: dryAskGateway, guard };
  for (const one of decide.slice(0, 1)) assert.equal((await runAskCase(one, dry)).misses.length, 1);
  assert.ok(decide.every((one) => one.decide && one.fields[0]!.key === 'choice'));
  assert.deepEqual((await run('slang', new SpendGuard(0.00001))).misses, ['лимит расходов']);
});
