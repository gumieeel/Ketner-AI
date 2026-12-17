import assert from 'node:assert/strict';
import test from 'node:test';
import type { FunnelFact } from '../builder/store.js';
import {
  computeFunnel,
  funnelCohort,
  funnelPeriod,
  MIN_GROUP,
  type FunnelUser,
} from './funnel-stats.js';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const minutesAfter = (base: string, minutes: number) =>
  new Date(Date.parse(base) + minutes * 60_000).toISOString();

function fact(ownerId: string, signedUp: string, over: Partial<FunnelFact> = {}): FunnelFact {
  return {
    ownerId,
    firstSolutionAt: minutesAfter(signedUp, 2),
    fromStarter: false,
    fromAnalysis: false,
    firstCheckAt: null,
    launched: false,
    firstConversationAt: null,
    firstLeadAt: null,
    ...over,
  };
}

test('период: 7d/30d/90d, иное — 30d; когорта — регистрации за период, будущие не входят', () => {
  assert.equal(funnelPeriod('7d'), '7d');
  assert.equal(funnelPeriod('all'), '30d');
  assert.equal(funnelPeriod(undefined), '30d');
  const users: FunnelUser[] = [
    { id: 'old', createdAt: '2026-12-01T11:59:59.000Z' },
    { id: 'edge', createdAt: '2026-12-09T12:00:00.000Z' },
    { id: 'new', createdAt: '2026-12-16T11:00:00.000Z' },
    { id: 'future', createdAt: '2026-12-17T00:00:00.000Z' },
    { id: 'broken', createdAt: 'не дата' },
  ];
  const week = funnelCohort(users, '7d', NOW);
  assert.equal(week.since, '2026-12-09T12:00:00.000Z');
  assert.deepEqual(
    week.users.map((user) => user.id),
    ['edge', 'new'],
  );
  assert.equal(funnelCohort(users, '30d', NOW).users.length, 3);
});

test('воронка: число на каждом шаге, происхождение агента, цель 15 минут; только суммы', () => {
  const cohort: FunnelUser[] = Array.from({ length: 7 }, (_, index) => ({
    id: `u${index}`,
    createdAt: `2026-12-1${index % 5}T09:00:00.000Z`,
  }));
  const at = (index: number, minutes: number) => minutesAfter(cohort[index]!.createdAt, minutes);
  const facts: FunnelFact[] = [
    // Пять дошли до разговора: 5, 9, 14, 15 и 40 минут — четверо уложились в 15.
    ...[5, 9, 14, 15, 40].map((minutes, index) =>
      fact(`u${index}`, cohort[index]!.createdAt, {
        fromStarter: index < 3,
        fromAnalysis: index === 3,
        firstCheckAt: at(index, minutes - 1),
        launched: true,
        firstConversationAt: at(index, minutes),
        firstLeadAt: index === 0 ? at(index, minutes + 1) : null,
      }),
    ),
    // Шестой создал агента и бросил; седьмой ничего не создал. Чужой факт — не из когорты.
    fact('u5', cohort[5]!.createdAt),
    fact('stranger', '2026-12-10T09:00:00.000Z', { launched: true }),
  ];
  const stats = computeFunnel(cohort, facts, { period: '30d', since: '2026-11-16T12:00:00.000Z' });
  assert.deepEqual(
    stats.steps.map((step) => [step.step, step.count]),
    [
      ['signedUp', 7],
      ['createdAgent', 6],
      ['ranCheck', 5],
      ['launched', 5],
      ['firstConversation', 5],
      ['firstLead', 1],
    ],
  );
  assert.deepEqual(stats.origin, { starter: 3, analysis: 1, other: 2 });
  assert.equal(stats.withinTarget, 4);
  assert.equal(stats.targetMinutes, 15);
  const median = Object.fromEntries(stats.steps.map((step) => [step.step, step.medianMinutes]));
  assert.equal(median.createdAgent, 2);
  assert.equal(median.ranCheck, 13);
  assert.equal(median.firstConversation, 14);
  // Регистрация и запуск — без времени; заявка одна (< MIN_GROUP) — медиана скрыта.
  assert.equal(median.signedUp, null);
  assert.equal(median.launched, null);
  assert.equal(median.firstLead, null);
  // В ответе нет id аккаунтов.
  assert.doesNotMatch(JSON.stringify(stats), /"u\d"|stranger/);
});

test('медиана: меньше MIN_GROUP — скрыта; время до регистрации — ноль', () => {
  const cohort: FunnelUser[] = Array.from({ length: MIN_GROUP }, (_, index) => ({
    id: `u${index}`,
    createdAt: '2026-12-15T09:00:00.000Z',
  }));
  const base = cohort[0]!.createdAt;
  const few = computeFunnel(cohort, [fact('u0', base), fact('u1', base)], {
    period: '7d',
    since: base,
  });
  assert.equal(few.steps.find((step) => step.step === 'createdAgent')?.medianMinutes, null);
  const all = computeFunnel(
    cohort,
    cohort.map((user, index) =>
      fact(user.id, base, {
        // Часы разошлись: агент «раньше» регистрации — считается нулём.
        firstSolutionAt: minutesAfter(base, index === 0 ? -10 : index * 2),
      }),
    ),
    { period: '7d', since: base },
  );
  assert.equal(all.steps.find((step) => step.step === 'createdAgent')?.medianMinutes, 4);
  assert.deepEqual(all.origin, { starter: 0, analysis: 0, other: MIN_GROUP });
});
