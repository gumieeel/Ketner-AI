import assert from 'node:assert/strict';
import test from 'node:test';
import type { BuildResult } from '../scenarios/build.js';
import type { ScenarioSpec } from '../scenarios/format.js';
import { starterScenario } from '../scenarios/starters.js';
import { SpendGuard } from './eval-discovery.js';
import {
  dryScenarioGateway,
  gradeScenario,
  loadScenarioEvalSet,
  runScenarioCase,
  scenarioHoldoutDigest,
  scenarioLockedDigest,
  scenarioReport,
} from './eval-scenario.js';

/** Набор и оценка сборки сценария; модель — подделка. */

const built = (scenario: ScenarioSpec | null, said = false): BuildResult => ({
  ok: true,
  scenario,
  cannot: said ? [{ asked: 'позвонить', instead: null }] : [],
  question: null,
  costUsd: 0,
  rejected: [],
});
const site = () => starterScenario('site_leads');

test('набор: обе части, оба языка, есть «нечего собирать» и правки; отложенная заперта', () => {
  const { cases } = loadScenarioEvalSet();
  const dev = cases.filter((item) => item.split === 'dev');
  assert.ok(dev.length >= 20);
  assert.ok(cases.length - dev.length >= 6);
  assert.ok(dev.some((item) => item.expect.scenario === false));
  assert.ok(dev.some((item) => item.current));
  assert.deepEqual([...new Set(cases.map((item) => item.language))].sort(), ['en', 'ru']);
  assert.equal(scenarioHoldoutDigest(), scenarioLockedDigest());
});

test('оценка: верно, лишнее, нехватка, порядок, поля', () => {
  const must = ['message.send', 'ask', 'sheet.append_row', 'owner.notify'] as const;
  const events = ['form.submitted'] as const;
  const grade = (patch: Record<string, unknown>, spec: ScenarioSpec | null = site()) =>
    gradeScenario({ events: [...events], must: [...must], ...patch }, built(spec));
  assert.deepEqual(grade({ fields: ['бюджет'], order: ['ask', 'sheet.append_row'] }), []);
  assert.match(grade({ must: ['ask'] }).join(), /лишний шаг/);
  assert.match(grade({ must: [...must, 'booking.create'] }).join(), /нет шага: booking.create/);
  assert.match(grade({ order: ['sheet.append_row', 'ask'] }).join(), /порядок/);
  assert.match(grade({ fields: ['адрес'] }).join(), /не узнаёт/);
  assert.match(grade({ no_fields: ['бюджет'] }).join(), /всё ещё узнаёт/);
  assert.match(grade({ events: ['chat.started'] }).join(), /событие/);
  assert.match(grade({ condition: { is: 'greater' } }).join(), /условия/);
  assert.match(grade({ urgent: true }).join(), /не срочно/);
  assert.deepEqual(grade({}, null), ['сценария нет']);
});

test('оценка: время и честное «не умею»', () => {
  const day = built(starterScenario('day_summary'));
  const base = { events: ['time.scheduled' as const], must: ['owner.notify' as const] };
  assert.deepEqual(gradeScenario({ ...base, at: '19:00', days: [1, 2, 3, 4, 5, 6, 7] }, day), []);
  assert.equal(gradeScenario({ ...base, at: '20:00', days: [1] }, day).length, 2);
  assert.deepEqual(gradeScenario({ scenario: false, cannot: true }, built(null, true)), []);
  assert.equal(gradeScenario({ scenario: false, cannot: true }, built(site())).length, 2);
  assert.deepEqual(gradeScenario({ ...base, cannot: true }, day), ['не сказано «не умею»']);
  const failed: BuildResult = { ok: false, code: 'timeout', costUsd: 0, rejected: [] };
  assert.deepEqual(gradeScenario(base, failed), ['сбой: timeout']);
});

test('прогон без модели и отчёт: об отложенной части — только счёт', async () => {
  const { businesses, cases } = loadScenarioEvalSet();
  const guard = new SpendGuard(0.3);
  const results = [];
  for (const item of cases) {
    results.push(
      await runScenarioCase(item, businesses[item.business]!, {
        gateway: dryScenarioGateway,
        guard,
      }),
    );
  }
  assert.deepEqual(results.find((item) => item.id === 'site-budget')?.wrong, []);
  const report = scenarioReport(results, guard, { dry: true });
  assert.match(report, /holdout: верно \d+\/\d+/);
  for (const item of cases.filter((one) => one.split === 'holdout')) {
    assert.ok(!report.includes(item.id), item.id);
  }
});

test('предохранитель: лимит кончился — модель не вызывается', async () => {
  const { businesses, cases } = loadScenarioEvalSet();
  let calls = 0;
  const result = await runScenarioCase(cases[0]!, businesses[cases[0]!.business]!, {
    gateway: { stream: async () => void (calls += 1) },
    guard: new SpendGuard(0.001),
  });
  assert.equal(calls, 0);
  assert.deepEqual(result.wrong, ['сбой: eval_budget_stop']);
});
