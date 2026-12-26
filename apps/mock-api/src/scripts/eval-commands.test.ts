import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commandHoldoutLocked,
  commandMisses,
  commandReport,
  dryCommandGateway,
  loadCommandEvalSet,
  runCommandCase,
} from './eval-commands.js';
import { SpendGuard } from './eval-discovery.js';

/** Набор и скрипт проверки поручений владельца; модель — подделка. */
test('набор заперт; другая команда или параметр — промах; отложенная часть — только счёт', async () => {
  const set = loadCommandEvalSet();
  assert.ok(commandHoldoutLocked());
  const find = (id: string) => set.find((item) => item.id === id)!;
  assert.deepEqual(commandMisses(find('pause-site'), { do: 'pause', scenario: 1 }), []);
  assert.equal(commandMisses(find('pause-site'), { do: 'pause', scenario: 2 }).length, 1);
  assert.equal(commandMisses(find('pause-site'), { do: 'enable', scenario: 1 }).length, 1);
  assert.equal(commandMisses(find('pause-unknown'), { do: 'pause', scenario: 1 }).length, 1);
  assert.equal(commandMisses(find('leads-today'), { do: 'leads', period: 'week' }).length, 1);
  const guard = new SpendGuard(0.5);
  const run = (id: string, budget = guard) =>
    runCommandCase(find(id), { gateway: dryCommandGateway, guard: budget });
  const report = commandReport([await run('small-talk'), await run('h-leads')], guard);
  assert.match(report, /dev: прошло 1\/1\n- holdout: прошло 0\/1/);
  assert.doesNotMatch(report, /h-leads/);
  assert.deepEqual((await run('small-talk', new SpendGuard(0.00001))).misses, ['лимит расходов']);
});
