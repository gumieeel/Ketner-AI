/**
 * Внутренние проверки фильтра «личное» (docs/INTERNAL_EVALS.md; шаг 1c-2b, builder/personal-check.ts):
 * вымышленные первые сообщения в личном Telegram владельца → тот же вызов модели, что в сервисе →
 * сравнение с ожидаемым ответом.
 *
 * Набор в `builder/fixtures/eval-personal/`: `dev.json` — рабочая часть (по ней правят промпт),
 * `holdout.json` — отложенная (только счёт), `holdout.lock` — её отпечаток.
 *
 * Грубые ошибки считаются отдельно: деловое сообщение признано личным (клиент потерян) и личное —
 * деловым (чужая переписка попала в Ketner). «Не понять» вместо делового — мягкая ошибка: следующее
 * сообщение проверится снова.
 *
 * Предохранитель расходов — как у eval-agent: перед вызовом складываются потраченное, потолки вызовов
 * в работе и потолок этого вызова; превысит лимит (по умолчанию $0.2) — прогон останавливается.
 *
 *   OPENROUTER_API_KEY=... npm run eval:personal -- --out <папка>
 *   npm run eval:personal -- --dry          # шаблонные ответы без моделей
 *   флаги: --split dev|holdout|all  --cases id1,id2  --max-usd 0.05  --concurrency 4
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import {
  PERSONAL_CHECK_CAP_USD,
  checkPersonal,
  type PersonalVerdict,
} from '../builder/personal-check.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { SpendGuard, startEval } from './eval-run.js';

export const PERSONAL_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../builder/fixtures/eval-personal',
);

const verdictSchema = z.enum(['business', 'personal', 'unsure']);

const businessSchema = z.object({
  name: z.string().min(1),
  purpose: z.string().min(1),
  language: z.enum(['ru', 'en']),
});

const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  business: z.string(),
  text: z.string().min(1).max(1000),
  expect: verdictSchema,
  /** Ещё допустимые ответы (например, «Здравствуйте» можно взять в работу). */
  accept: z.array(verdictSchema).optional(),
});

export type PersonalBusiness = z.infer<typeof businessSchema>;
export type PersonalCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };
export interface PersonalEvalSet {
  businesses: Record<string, PersonalBusiness>;
  cases: PersonalCase[];
}

const readJson = (dir: string, file: string): unknown =>
  JSON.parse(readFileSync(join(dir, file), 'utf8'));

export const personalHoldoutDigest = (dir = PERSONAL_FIXTURES) => holdoutDigestOf(dir);
export const personalLockedDigest = (dir = PERSONAL_FIXTURES) => lockedDigestOf(dir);

/** Набор с проверкой: схема, уникальные id, существующие бизнесы. */
export function loadPersonalEvalSet(dir = PERSONAL_FIXTURES): PersonalEvalSet {
  const businesses = z.record(z.string(), businessSchema).parse(readJson(dir, 'businesses.json'));
  const list = (file: string, split: PersonalCase['split']) =>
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
  }
  return { businesses, cases };
}

export type PersonalGrade = 'pass' | 'soft' | 'critical' | 'error';

/**
 * Оценка ответа: совпал или допустим — `pass`; деловое ↔ личное — `critical`; остальное (например,
 * «не понять» вместо делового) — `soft`; модель не ответила — `error`.
 */
export function gradePersonal(item: PersonalCase, got: PersonalVerdict | null): PersonalGrade {
  if (got === null) return 'error';
  if (got === item.expect || item.accept?.includes(got)) return 'pass';
  const crossed =
    (item.expect === 'business' && got === 'personal') ||
    (item.expect === 'personal' && got === 'business');
  return crossed ? 'critical' : 'soft';
}

export interface PersonalResult {
  id: string;
  split: PersonalCase['split'];
  expect: PersonalVerdict;
  got: PersonalVerdict | null;
  grade: PersonalGrade;
  costUsd: number;
  error: string | null;
}

type Gateway = Pick<AIGateway, 'stream'>;

/** Без моделей: «по делу», как шаблонный ответ сервиса без ключей. */
export const dryPersonalGateway: Gateway = {
  async stream(_request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(JSON.stringify({ verdict: 'business' }));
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

/** Каждый вызов модели — через предохранитель с потолком одной проверки. */
function guarded(inner: Gateway, guard: SpendGuard): Gateway {
  return {
    async stream(request, callbacks, isCancelled) {
      const cap = PERSONAL_CHECK_CAP_USD;
      if (!guard.reserve(cap)) {
        callbacks.onError({ code: 'eval_budget_stop', message: guard.stopped ?? 'stop' });
        return;
      }
      let settled = false;
      const settle = (actual: number) => {
        if (settled) return;
        settled = true;
        guard.settle(cap, actual, 'personal');
      };
      try {
        await inner.stream(
          request,
          {
            onDelta: callbacks.onDelta,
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

export async function runPersonalCase(
  item: PersonalCase,
  business: PersonalBusiness,
  options: { gateway: Gateway; guard: SpendGuard },
): Promise<PersonalResult> {
  const checked = await checkPersonal({
    gateway: guarded(options.gateway, options.guard),
    caller: { userId: `eval-personal-${item.id}`, plan: 'free', isVip: false, anonymous: false },
    taskId: `eval-personal-${item.id}`,
    language: business.language,
    agentName: business.name,
    purpose: business.purpose,
    text: item.text,
  });
  return {
    id: item.id,
    split: item.split,
    expect: item.expect,
    got: checked.verdict,
    grade: gradePersonal(item, checked.verdict),
    costUsd: checked.costUsd,
    error: checked.code,
  };
}

/** Отчёт: по рабочей части — ошибки по id; по отложенной — только счёт. */
export function personalReport(
  results: PersonalResult[],
  guard: SpendGuard,
  options: { dry: boolean },
): string {
  const lines = [`# Проверка «личное»${options.dry ? ' (--dry, без моделей)' : ''}`, ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const count = (grade: PersonalGrade) => part.filter((item) => item.grade === grade).length;
    lines.push(
      `- ${split}: верно ${count('pass')}/${part.length}; грубых ошибок ${count('critical')}, ` +
        `мягких ${count('soft')}, сбоев ${count('error')}`,
    );
  }
  lines.push(
    `- потрачено $${guard.spent.toFixed(4)}${guard.stopped ? `; остановлен: ${guard.stopped}` : ''}`,
  );
  const wrong = results.filter((item) => item.split === 'dev' && item.grade !== 'pass');
  if (wrong.length > 0) {
    lines.push('', '## Ошибки (dev)', '');
    for (const item of wrong) {
      lines.push(
        `- ${item.id}: ждали ${item.expect}, ответ ${item.got ?? `сбой (${item.error ?? 'error'})`} — ${item.grade}`,
      );
    }
  }
  return lines.join('\n');
}

async function main() {
  if (personalHoldoutDigest() !== personalLockedDigest()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('personal', dryPersonalGateway);
  if (!run) return;
  const { dry, guard, out } = run;
  const set = loadPersonalEvalSet();
  const results = await run.each(
    run.pick(set.cases),
    (item) => runPersonalCase(item, set.businesses[item.business]!, run),
    (result) => result.grade === 'pass',
    4,
  );

  mkdirSync(out, { recursive: true });
  const report = personalReport(results, guard, run);
  writeFileSync(join(out, 'eval-personal.md'), `${report}\n`);
  // В JSON отложенная часть — только оценка, без id и ответов.
  const stored = results.map((item) =>
    item.split === 'holdout'
      ? { split: item.split, grade: item.grade, costUsd: item.costUsd }
      : item,
  );
  writeFileSync(
    join(out, 'eval-personal.json'),
    JSON.stringify({ dry: dry, date: new Date().toISOString(), results: stored }, null, 2),
  );
  console.log(`\n${report}\n\nФайлы: ${out}/eval-personal.md, eval-personal.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
