import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import {
  FREE_ACTIONS_PER_MONTH,
  actionAllowance,
  activeScenarioLimit,
  freeScenarioEnabled,
  monthlyActionLimit,
} from './limits.js';

test('без тарифа — один сценарий и 100 действий; на тарифе действия не ограничены', () => {
  assert.equal(freeScenarioEnabled(undefined), true);
  assert.equal(freeScenarioEnabled(' Off '), false);
  assert.equal(activeScenarioLimit(null, { enforced: true, free: true }), 1);
  assert.equal(activeScenarioLimit(null, { enforced: true, free: false }), 0);
  assert.equal(activeScenarioLimit('start', { enforced: true, free: false }), 3);
  assert.equal(monthlyActionLimit(null, { enforced: true }), FREE_ACTIONS_PER_MONTH);
  assert.equal(monthlyActionLimit('start', { enforced: true }), null);
  assert.equal(monthlyActionLimit(null, { enforced: false }), null);
});

test('предел кончился: владельцу одно сообщение в месяц, не дошло — ещё раз; база упала — не молча', async () => {
  const state = { used: 99, now: Date.parse('2026-12-26T10:00:00Z'), sends: true, limit: 100 };
  const told: string[] = [];
  const claims = new MemoryCounterStore();
  const allowed = actionAllowance({
    store: () => ({ actionsThisMonth: async () => state.used }),
    limitOf: (userId) => (userId === 'paid' ? null : state.limit),
    claims: () => claims,
    tellOwner: async (userId, _subject, text) => {
      if (state.sends) told.push(`${userId}: ${text}`);
      return state.sends;
    },
    now: () => state.now,
  });
  const ask = async (userId: string) => {
    const answer = await allowed(userId);
    await new Promise((resolve) => setImmediate(resolve));
    return answer;
  };
  assert.equal(await ask('free'), true);
  state.used = 100;
  state.sends = false;
  assert.equal(await ask('free'), false);
  state.sends = true;
  assert.equal(await ask('free'), false);
  assert.equal(await ask('free'), false);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /^free: .*100 действий/);
  assert.equal(await ask('paid'), true);
  state.now = Date.parse('2027-01-31T10:00:00Z');
  assert.equal(await ask('free'), false);
  assert.equal(told.length, 2, 'в новом месяце — снова один раз');
});
