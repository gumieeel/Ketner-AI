/**
 * Внутренние проверки шагов «узнать у клиента» (docs/INTERNAL_EVALS.md; V3-5, scenarios/ask.ts) и
 * «решить» (`--set decide`, scenarios/decide.ts; вопрос владельца — поле `choice`):
 * вымышленный разговор → тот же вызов модели и те же проверки кодом, что в сервисе → сравнение
 * полей с ожидаемыми. Судьи нет.
 *
 *   OPENROUTER_API_KEY=... npm run eval:ask -- --max-usd 0.05
 *   npm run eval:ask -- --dry          # без моделей: набор и скрипт
 *   флаги: --set ask|decide  --split dev|holdout|all  --cases id1,id2
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { ASK_CAP_USD, readAnswers, type AskAnswers, type AskField } from '../scenarios/ask.js';
import { DECIDE_CAP_USD, readChoice } from '../scenarios/decide.js';
import { scenarioFieldSchema } from '../scenarios/format.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { SpendGuard, startEval } from './eval-run.js';

export const ASK_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../scenarios/fixtures/eval-ask',
);

export const DECIDE_FIXTURES = join(dirname(ASK_FIXTURES), 'eval-decide');

const caseSchema = z.object({
  /** Шаг «решить»: одно поле с вариантами, реплики — известные факты. */
  decide: z.literal(true).optional(),
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  fields: z.array(scenarioFieldSchema).min(1),
  turns: z.array(z.object({ role: z.enum(['customer', 'business']), text: z.string() })).min(1),
  expect: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  refused: z.array(z.string()),
});
export type AskCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const askHoldoutLocked = (dir = ASK_FIXTURES) =>
  holdoutDigestOf(dir) === lockedDigestOf(dir);

export function loadAskEvalSet(dir = ASK_FIXTURES): AskCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): AskCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(dir, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

/** Чем ответ отличается от ожидаемого; пусто — всё верно. */
export function askMisses(item: AskCase, { values, refused }: AskAnswers): string[] {
  const misses = Object.entries(item.expect).flatMap(([key, expected]) => {
    const found = Object.hasOwn(values, key) ? values[key]! : null;
    const same =
      typeof expected === 'string'
        ? found !== null && new RegExp(expected, 'iu').test(String(found))
        : found === expected;
    return same ? [] : [`${key}: ${found ?? '—'} вместо ${expected ?? '—'}`];
  });
  if ([...refused].sort().join() !== [...item.refused].sort().join()) {
    misses.push(`отказ: ${refused.join(', ') || '—'} вместо ${item.refused.join(', ') || '—'}`);
  }
  return misses;
}

type Gateway = Pick<AIGateway, 'stream'>;

/** Без моделей: ничего не узнали. */
export const dryAskGateway: Gateway = {
  async stream(_request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(JSON.stringify({ values: {}, refused: [] }));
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

export interface AskEvalResult {
  id: string;
  split: AskCase['split'];
  misses: string[];
}

export async function runAskCase(
  item: AskCase,
  { gateway, guard }: { gateway: Gateway; guard: SpendGuard },
): Promise<AskEvalResult> {
  const id = `eval-ask-${item.id}`;
  const base = { id: item.id, split: item.split };
  const cap = item.decide ? DECIDE_CAP_USD : ASK_CAP_USD;
  if (!guard.reserve(cap)) return { ...base, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    const input = {
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false } as const,
      taskId: id,
      language: 'ru' as const,
    };
    if (item.decide) {
      const [field] = item.fields;
      const read = await readChoice({
        ...input,
        step: { question: field!.label, options: field!.options ?? [] },
        facts: item.turns.map(({ text }) => {
          const [label, ...value] = text.split(': ');
          return { label: label!, value: value.join(': ') };
        }),
      });
      spent = read.costUsd;
      const values: AskAnswers['values'] = read.choice === null ? {} : { choice: read.choice };
      return {
        ...base,
        misses: read.code ? [`сбой: ${read.code}`] : askMisses(item, { values, refused: [] }),
      };
    }
    const { answers, code, costUsd } = await readAnswers({
      ...input,
      fields: item.fields as AskField[],
      turns: item.turns,
    });
    spent = costUsd;
    return { ...base, misses: answers ? askMisses(item, answers) : [`сбой: ${code}`] };
  } finally {
    guard.settle(cap, spent, 'ask');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function askReport(results: AskEvalResult[], guard: SpendGuard): string {
  const lines = ['# Чтение текста для сценария', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const passed = part.filter((item) => item.misses.length === 0).length;
    lines.push(`- ${split}: прошло ${passed}/${part.length}`);
  }
  lines.push(`- потрачено $${guard.spent.toFixed(4)}`, '');
  for (const item of results) {
    if (item.split === 'dev' && item.misses.length > 0) {
      lines.push(`- **${item.id}**: ${item.misses.join('; ')}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const decide = process.argv.includes('decide');
  const dir = decide ? DECIDE_FIXTURES : ASK_FIXTURES;
  if (!askHoldoutLocked(dir)) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval(decide ? 'decide' : 'ask', dryAskGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadAskEvalSet(dir)),
    (item) => runAskCase(item, run),
    (result) => result.misses.length === 0,
  );
  console.log(askReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
