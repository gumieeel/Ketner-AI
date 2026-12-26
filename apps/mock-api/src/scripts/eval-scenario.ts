/**
 * Внутренние проверки сборки сценария (docs/INTERNAL_EVALS.md; docs/CORE_V3.md, 3.3): вымышленные
 * описания владельцев → тот же вызов модели, что в сервисе (`scenarios/build.ts`) → оценка кодом:
 * событие, шаги, лишнее, порядок, время, честное «не умею». Судьи нет.
 *
 * Набор в `scenarios/fixtures/eval-scenario/`: `dev.json` — рабочая часть, `holdout.json` —
 * отложенная (только счёт), `holdout.lock` — её отпечаток.
 *
 *   OPENROUTER_API_KEY=... npm run eval:scenario -- --out <папка>
 *   npm run eval:scenario -- --dry          # шаблонные ответы без моделей
 *   флаги: --split dev|holdout|all  --cases id1,id2  --limit-usd 0.3  --concurrency 6
 *
 * Каждый прогон с моделью записывается в docs/evals/SPEND.md.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { config } from '../config.js';
import { BUILD_CAP_USD, buildScenario, type BuildResult } from '../scenarios/build.js';
import { EVENT_TYPES } from '../scenarios/catalog.js';
import { STEP_ACTIONS, type ScenarioSpec, type StepKind } from '../scenarios/format.js';
import { STARTER_IDS, starterScenario } from '../scenarios/starters.js';
import { UsageStore } from '../store/usage-store.js';
import { warnLowEvalBalance } from './eval-balance.js';
import { SpendGuard } from './eval-discovery.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';

export const SCENARIO_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../scenarios/fixtures/eval-scenario',
);

const stepKind = z.enum(Object.keys(STEP_ACTIONS) as [StepKind, ...StepKind[]]);
const expectSchema = z.strictObject({
  scenario: z.literal(false).optional(),
  events: z.array(z.enum(EVENT_TYPES)).min(1).optional(),
  must: z.array(stepKind).optional(),
  allow: z.array(stepKind).optional(),
  need_any: z.array(z.array(stepKind)).optional(),
  order: z.array(stepKind).optional(),
  fields: z.array(z.string()).optional(),
  no_fields: z.array(z.string()).optional(),
  condition: z
    .strictObject({ is: z.string(), value: z.union([z.string(), z.number()]).optional() })
    .optional(),
  urgent: z.literal(true).optional(),
  at: z.string().optional(),
  days: z.array(z.number()).optional(),
  hours: z.number().optional(),
  cannot: z.boolean().optional(),
});
const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  business: z.string(),
  language: z.enum(['ru', 'en']),
  request: z.string().min(1).max(2000),
  /** Правка готового сценария словами. */
  current: z.enum(STARTER_IDS).optional(),
  expect: expectSchema,
});
export type ScenarioExpect = z.infer<typeof expectSchema>;
export type ScenarioCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

const readJson = (dir: string, file: string): unknown =>
  JSON.parse(readFileSync(join(dir, file), 'utf8'));

export const scenarioHoldoutDigest = (dir = SCENARIO_FIXTURES) => holdoutDigestOf(dir);
export const scenarioLockedDigest = (dir = SCENARIO_FIXTURES) => lockedDigestOf(dir);

export function loadScenarioEvalSet(dir = SCENARIO_FIXTURES): {
  businesses: Record<string, string>;
  cases: ScenarioCase[];
} {
  const businesses = z.record(z.string(), z.string()).parse(readJson(dir, 'businesses.json'));
  const list = (file: string, split: ScenarioCase['split']) =>
    z
      .array(caseSchema)
      .parse(readJson(dir, file))
      .map((item) => ({ ...item, split }));
  const cases = [...list('dev.json', 'dev'), ...list('holdout.json', 'holdout')];
  const seen = new Set<string>();
  for (const item of cases) {
    if (seen.has(item.id)) throw new Error(`Повтор id: ${item.id}`);
    seen.add(item.id);
    if (!businesses[item.business]) throw new Error(`${item.id}: нет бизнеса «${item.business}»`);
    if (item.expect.scenario !== false && !item.expect.events) {
      throw new Error(`${item.id}: не сказано, какое событие ждём`);
    }
    for (const pattern of [...(item.expect.fields ?? []), ...(item.expect.no_fields ?? [])]) {
      new RegExp(pattern, 'iu');
    }
  }
  return { businesses, cases };
}

const fieldLabels = (spec: ScenarioSpec) =>
  spec.steps.flatMap((step) =>
    step.do === 'ask' || step.do === 'extract' ? step.fields.map((item) => item.label) : [],
  );

/** Что не так; пустой список — верно. */
export function gradeScenario(expected: ScenarioExpect, built: BuildResult): string[] {
  if (!built.ok) return [`сбой: ${built.code}`];
  const wrong: string[] = [];
  const said = built.cannot.length > 0;
  if (expected.cannot !== undefined && expected.cannot !== said) {
    wrong.push(said ? 'лишнее «не умею»' : 'не сказано «не умею»');
  }
  const spec = built.scenario;
  if (expected.scenario === false) {
    if (spec) wrong.push(`собран сценарий, а нечего: ${spec.steps.map((s) => s.do).join(', ')}`);
    return wrong;
  }
  if (!spec) return [...wrong, 'сценария нет'];

  const event = spec.event;
  if (!expected.events!.includes(event.type)) wrong.push(`событие ${event.type}`);
  const kinds = spec.steps.map((step) => step.do);
  const missing = (expected.must ?? []).filter((kind) => !kinds.includes(kind));
  if (missing.length > 0) wrong.push(`нет шага: ${missing.join(', ')}`);
  for (const group of expected.need_any ?? []) {
    if (!group.some((kind) => kinds.includes(kind)))
      wrong.push(`нет ни одного: ${group.join('/')}`);
  }
  const known = new Set([
    ...(expected.must ?? []),
    ...(expected.allow ?? []),
    ...(expected.need_any ?? []).flat(),
  ]);
  const extra = [...new Set(kinds.filter((kind) => !known.has(kind)))];
  if (extra.length > 0) wrong.push(`лишний шаг: ${extra.join(', ')}`);
  const places = (expected.order ?? []).map((kind) => kinds.indexOf(kind));
  if (places.some((place, index) => index > 0 && place < places[index - 1]!)) {
    wrong.push(`порядок: ${kinds.join(' → ')}`);
  }
  const labels = fieldLabels(spec).join(' | ');
  for (const pattern of expected.fields ?? []) {
    if (!new RegExp(pattern, 'iu').test(labels)) wrong.push(`не узнаёт «${pattern}» (${labels})`);
  }
  for (const pattern of expected.no_fields ?? []) {
    if (new RegExp(pattern, 'iu').test(labels)) wrong.push(`всё ещё узнаёт «${pattern}»`);
  }
  if (expected.condition) {
    const { is, value } = expected.condition;
    const found = spec.steps.some(
      (step) => step.when?.is === is && (value === undefined || step.when.value === value),
    );
    if (!found) wrong.push('нет нужного условия');
  }
  if (expected.urgent && !spec.steps.some((s) => s.do === 'owner.notify' && s.urgent)) {
    wrong.push('не срочно');
  }
  if (expected.at && !(event.type === 'time.scheduled' && event.at === expected.at)) {
    wrong.push(`время не ${expected.at}`);
  }
  if (expected.days) {
    const days = event.type === 'time.scheduled' ? [...event.days].sort((a, b) => a - b) : [];
    if (days.join() !== expected.days.join()) wrong.push(`дни: ${days.join() || 'нет'}`);
  }
  if (
    expected.hours &&
    !(event.type === 'booking.upcoming' && event.hoursBefore === expected.hours)
  ) {
    wrong.push(`не за ${expected.hours} ч`);
  }
  return wrong;
}

export interface ScenarioEvalResult {
  id: string;
  split: ScenarioCase['split'];
  wrong: string[];
  ms: number;
  costUsd: number;
  built: BuildResult;
}

type Gateway = Pick<AIGateway, 'stream'>;

/** Без моделей: шаблонный ответ сервиса без ключей. */
export const dryScenarioGateway: Gateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(request.task?.templateOutput ?? '');
    callbacks.onDone({
      inputTokens: 1,
      outputTokens: 1,
      source: 'provider',
      finishReason: 'stop',
      canContinue: false,
      selectedModel: { id: 'dry', name: 'dry' },
      costUsd: 0,
      creditsUsd: 0,
    });
  },
};

/** Каждый вызов модели — через предохранитель с потолком одной сборки. */
function guarded(inner: Gateway, guard: SpendGuard): Gateway {
  return {
    async stream(request, callbacks, isCancelled) {
      if (!guard.reserve(BUILD_CAP_USD)) {
        callbacks.onError({ code: 'eval_budget_stop', message: guard.stopped ?? 'stop' });
        return;
      }
      let settled = false;
      const settle = (actual: number) => {
        if (settled) return;
        settled = true;
        guard.settle(BUILD_CAP_USD, actual, 'scenario');
      };
      try {
        await inner.stream(
          request,
          {
            ...callbacks,
            onDone: (result) => {
              settle(result.costUsd ?? 0);
              callbacks.onDone(result);
            },
            onError: (error) => {
              settle(0);
              callbacks.onError(error);
            },
          },
          isCancelled,
        );
      } finally {
        settle(0);
      }
    },
  };
}

export async function runScenarioCase(
  item: ScenarioCase,
  business: string,
  options: { gateway: Gateway; guard: SpendGuard },
): Promise<ScenarioEvalResult> {
  const started = Date.now();
  const built = await buildScenario({
    gateway: guarded(options.gateway, options.guard),
    caller: { userId: `eval-scenario-${item.id}`, plan: 'free', isVip: false, anonymous: false },
    taskId: `eval-scenario-${item.id}`,
    language: item.language,
    business,
    request: item.request,
    ...(item.current ? { current: starterScenario(item.current, item.language) } : {}),
  });
  return {
    id: item.id,
    split: item.split,
    wrong: gradeScenario(item.expect, built),
    ms: Date.now() - started,
    costUsd: built.costUsd,
    built,
  };
}

/** Отчёт: по рабочей части — ошибки по id; по отложенной — только счёт. */
export function scenarioReport(
  results: ScenarioEvalResult[],
  guard: SpendGuard,
  options: { dry: boolean },
): string {
  const lines = [`# Сборка сценария${options.dry ? ' (--dry, без моделей)' : ''}`, ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const passed = part.filter((item) => item.wrong.length === 0).length;
    const codes = part.flatMap(({ built }) => (built.ok ? [] : [built.code]));
    const failed = `${codes.length}${codes.length > 0 ? ` (${codes.join(', ')})` : ''}`;
    const repaired = part.filter((item) => item.built.ok && item.built.rejected.length > 0).length;
    lines.push(
      `- ${split}: верно ${passed}/${part.length}; сбоев ${failed}; со второй попытки ${repaired}`,
    );
  }
  const times = results.map((item) => item.ms).sort((a, b) => a - b);
  if (times.length > 0) {
    const median = times[Math.floor(times.length / 2)]!;
    lines.push(
      `- время: медиана ${(median / 1000).toFixed(1)} с, самое долгое ${(times.at(-1)! / 1000).toFixed(1)} с`,
    );
  }
  lines.push(
    `- потрачено $${guard.spent.toFixed(4)}${guard.stopped ? `; остановлен: ${guard.stopped}` : ''}`,
  );
  const bad = results.filter((item) => item.split === 'dev' && item.wrong.length > 0);
  if (bad.length > 0) {
    lines.push('', '## Ошибки (dev)', '', ...bad.map((i) => `- ${i.id}: ${i.wrong.join('; ')}`));
  }
  return lines.join('\n');
}

function parseArgs(argv: string[]) {
  const value = (name: string) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const split = value('split') ?? 'all';
  if (!['dev', 'holdout', 'all'].includes(split)) throw new Error(`Неизвестная часть: ${split}`);
  return {
    dry: argv.includes('--dry'),
    out: value('out') ?? mkdtempSync(join(tmpdir(), 'ketner-eval-scenario-')),
    split: split as 'dev' | 'holdout' | 'all',
    cases: value('cases')?.split(',') ?? null,
    limitUsd: Number(value('limit-usd') ?? 0.3),
    concurrency: Math.max(1, Number(value('concurrency') ?? 6)),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dry && !config.openRouterApiKey) {
    console.error('Нужен OPENROUTER_API_KEY (или --dry для проверки прогона без моделей).');
    process.exitCode = 2;
    return;
  }
  if (!args.dry) await warnLowEvalBalance(config.openRouterBaseUrl, config.openRouterApiKey);
  if (scenarioHoldoutDigest() !== scenarioLockedDigest()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: нужен отдельный PR.');
    process.exitCode = 2;
    return;
  }
  const set = loadScenarioEvalSet();
  const items = set.cases.filter(
    (item) =>
      (args.split === 'all' || item.split === args.split) &&
      (!args.cases || args.cases.includes(item.id)),
  );
  const gateway: Gateway = args.dry
    ? dryScenarioGateway
    : new AIGateway({
        aiConfig: config.ai,
        // Свой бюджет у скрипта: сторож расходов сервиса не нужен.
        costGuard: null,
        usageStore: new UsageStore(
          join(mkdtempSync(join(tmpdir(), 'ketner-eval-scenario-')), 'u.json'),
        ),
        useMockEngine: false,
      });
  const guard = new SpendGuard(args.limitUsd);
  const results: ScenarioEvalResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && !guard.stopped) {
      const item = items[next++]!;
      results.push(await runScenarioCase(item, set.businesses[item.business]!, { gateway, guard }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(args.concurrency, items.length) }, worker));
  const order = new Map(items.map((item, index) => [item.id, index]));
  results.sort((a, b) => order.get(a.id)! - order.get(b.id)!);

  mkdirSync(args.out, { recursive: true });
  const report = scenarioReport(results, guard, args);
  writeFileSync(join(args.out, 'eval-scenario.md'), `${report}\n`);
  // В JSON отложенная часть — только «верно или нет», без id и ответов.
  const stored = results.map((item) =>
    item.split === 'holdout'
      ? { split: item.split, passed: item.wrong.length === 0, costUsd: item.costUsd }
      : item,
  );
  writeFileSync(
    join(args.out, 'eval-scenario.json'),
    JSON.stringify({ dry: args.dry, date: new Date().toISOString(), results: stored }, null, 2),
  );
  console.log(`${report}\n\nФайлы: ${args.out}/eval-scenario.md, eval-scenario.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
