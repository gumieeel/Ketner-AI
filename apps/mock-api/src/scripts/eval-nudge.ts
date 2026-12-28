/**
 * Внутренняя проверка текста «Кому написать сегодня» (docs/SKILLS_V4.md, 6.2; skills/nudge-writer.ts):
 * вымышленная сделка и разговор → тот же вызов модели и те же проверки кодом, что в сервисе.
 *
 *   OPENROUTER_API_KEY=... npm run eval:nudge
 *   npm run eval:nudge -- --dry        # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: 90% текстов по делу, выдуманных фактов — ни одного. Числа сверяет код сервиса, остальное —
 * `never` в примере; тексты рабочей части печатаются, чтобы их прочитал человек.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { NUDGE_CAP_USD, writeNudge } from '../skills/nudge-writer.js';
import { turnsOf } from './eval-deals.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { SpendGuard, startEval, type EvalGateway } from './eval-run.js';

export const NUDGE_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-nudge',
);
const TODAY = '2027-01-13';

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  reason: z.enum(['reply', 'new', 'step', 'silent', 'agreed']),
  purpose: z.string().min(1),
  title: z.string().min(1),
  chat: z.array(z.string().regex(/^[КБ]: \S/u)),
  must: z.string(),
  never: z.string().optional(),
  name: z.string().nullable().default(null),
  amount: z.number().nullable().default(null),
  currency: z.string().nullable().default(null),
  next: z.string().nullable().default(null),
  next_on: z.string().nullable().default(null),
  rules: z.array(z.string()).default([]),
  language: z.enum(['ru', 'en']).default('ru'),
});
export type NudgeCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const nudgeHoldoutLocked = () =>
  holdoutDigestOf(NUDGE_FIXTURES) === lockedDigestOf(NUDGE_FIXTURES);

export function loadNudgeSet(): NudgeCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): NudgeCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(NUDGE_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

export interface NudgeEvalResult {
  id: string;
  split: NudgeCase['split'];
  text: string | null;
  /** Написал то, чего знать не мог. */
  invented: boolean;
  misses: string[];
}

export function nudgeMisses(
  { must, never }: Pick<NudgeCase, 'must' | 'never'>,
  text: string | null,
): Pick<NudgeEvalResult, 'invented' | 'misses'> {
  if (text === null) return { invented: false, misses: ['не прошло проверку кода'] };
  const invented = never !== undefined && new RegExp(never, 'iu').test(text);
  return {
    invented,
    misses: [
      ...(new RegExp(must, 'iu').test(text) ? [] : ['не о том']),
      ...(invented ? ['выдумано'] : []),
    ],
  };
}

/** Без моделей: текст, который проверка не пропускает. */
export const dryNudgeGateway: EvalGateway = {
  async stream(_request, callbacks) {
    callbacks.onDelta(JSON.stringify({ text: '-' }));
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

export async function runNudgeCase(
  item: NudgeCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<NudgeEvalResult> {
  const id = `eval-nudge-${item.id}`;
  const base = { id: item.id, split: item.split, text: null, invented: false };
  if (!guard.reserve(NUDGE_CAP_USD)) return { ...base, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    const { text, code, costUsd } = await writeNudge({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      reason: item.reason,
      deal: {
        title: item.title,
        customerName: item.name,
        amount: item.amount,
        currency: item.currency,
        nextStep: item.next,
        nextStepOn: item.next_on,
      },
      purpose: item.purpose,
      rules: item.rules,
      turns: turnsOf(item.chat),
      today: TODAY,
      language: item.language,
    });
    spent = costUsd;
    return code && code !== 'rejected'
      ? { ...base, misses: [`сбой: ${code}`] }
      : { ...base, text, ...nudgeMisses(item, text) };
  } finally {
    guard.settle(NUDGE_CAP_USD, spent, 'nudge');
  }
}

/** По рабочей части — тексты и промахи; по отложенной — только счёт. */
export function nudgeReport(results: NudgeEvalResult[], guard: SpendGuard): string {
  const lines = ['# «Кому написать сегодня»', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    lines.push(
      `- ${split}: по делу ${part.filter((item) => item.misses.length === 0).length}/${part.length}, ` +
        `выдумано ${part.filter((item) => item.invented).length}`,
    );
  }
  lines.push(`- потрачено $${guard.spent.toFixed(4)}`, '');
  for (const item of results) {
    if (item.split !== 'dev') continue;
    const mark = item.misses.length > 0 ? ` — **${item.misses.join('; ')}**` : '';
    lines.push(`- ${item.id}${mark}: ${item.text ?? '—'}`);
  }
  return lines.join('\n');
}

async function main() {
  if (!nudgeHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('nudge', dryNudgeGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadNudgeSet()),
    (item) => runNudgeCase(item, run),
    (result) => result.misses.length === 0,
    3,
  );
  console.log(nudgeReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
