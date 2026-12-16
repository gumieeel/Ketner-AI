import assert from 'node:assert/strict';
import test from 'node:test';
import { setTierEnforcedForTests } from '../../billing/tier-usage.js';
import type { TierId } from '../../services/tiers.js';
import {
  agentWorkerAccess,
  agentWorkerEnabledFor,
  agentWorkerServiceOn,
  parseAgentWorkerKill,
  setAgentWorkerKilledForTests,
  setAgentWorkerPilotForTests,
  setAgentWorkerSchemaForTests,
} from './worker-switch.js';

function reset() {
  setAgentWorkerKilledForTests(null);
  setAgentWorkerPilotForTests(null);
  setAgentWorkerSchemaForTests(null);
  setTierEnforcedForTests(null);
}

const tierOf =
  (tiers: Record<string, TierId>) =>
  (userId: string): TierId | null =>
    tiers[userId] ?? null;

test('AGENT_WORKER: только «off» выключает; пусто и другое — как без переменной', () => {
  assert.equal(parseAgentWorkerKill('off'), true);
  assert.equal(parseAgentWorkerKill(' OFF '), true);
  for (const value of [undefined, '', 'on', 'all', '0', 'false']) {
    assert.equal(parseAgentWorkerKill(value), false, String(value));
  }
});

test('доступ: пилот — всегда; тарифы Start и Growth — да; Business, Scale и без тарифа — нет', (t) => {
  t.after(reset);
  setAgentWorkerSchemaForTests(true);
  setAgentWorkerKilledForTests(false);
  setAgentWorkerPilotForTests(['pilot']);
  setTierEnforcedForTests(true);
  const tiers = tierOf({ s: 'start', g: 'growth', b: 'business', x: 'scale' });
  assert.equal(agentWorkerAccess('pilot', tiers), 'open');
  assert.equal(agentWorkerAccess('s', tiers), 'open');
  assert.equal(agentWorkerAccess('g', tiers), 'open');
  assert.equal(agentWorkerAccess('b', tiers), 'tier_required');
  assert.equal(agentWorkerAccess('x', tiers), 'tier_required');
  assert.equal(agentWorkerAccess('nobody', tiers), 'tier_required');
  assert.equal(agentWorkerAccess(null, tiers), 'tier_required');
  // Без сведений о тарифе — только пилот.
  assert.equal(agentWorkerEnabledFor('s'), false);
  assert.equal(agentWorkerEnabledFor('pilot'), true);

  // Тарифы выключены — открыто всем.
  setTierEnforcedForTests(false);
  assert.equal(agentWorkerAccess('nobody', tiers), 'open');
});

test('AGENT_WORKER=off и нет таблицы 0022 — выключено у всех, включая пилота', (t) => {
  t.after(reset);
  setAgentWorkerPilotForTests(['pilot']);
  setTierEnforcedForTests(true);
  const tiers = tierOf({ s: 'start' });
  setAgentWorkerSchemaForTests(true);
  setAgentWorkerKilledForTests(true);
  assert.equal(agentWorkerAccess('pilot', tiers), 'off');
  assert.equal(agentWorkerAccess('s', tiers), 'off');
  assert.equal(agentWorkerServiceOn(), false, 'напоминания и обход тоже стоят');

  setAgentWorkerKilledForTests(false);
  setAgentWorkerSchemaForTests(false);
  assert.equal(agentWorkerAccess('pilot', tiers), 'off');
  assert.equal(agentWorkerServiceOn(), false);
});

test('тариф кончился: новых записей нет, а уже созданные (напоминания, обход) работают', (t) => {
  t.after(reset);
  setAgentWorkerSchemaForTests(true);
  setAgentWorkerKilledForTests(false);
  setAgentWorkerPilotForTests([]);
  setTierEnforcedForTests(true);
  assert.equal(
    agentWorkerAccess('lapsed', () => null),
    'tier_required',
  );
  assert.equal(agentWorkerServiceOn(), true);
});
