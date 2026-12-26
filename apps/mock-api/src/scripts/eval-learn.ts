/**
 * Внутренние проверки «ИИ учится на правках» (docs/INTERNAL_EVALS.md; V3-11, knowledge/learn.ts):
 * вымышленная правка владельца → тот же вызов модели и те же проверки кодом, что в сервисе → сверка с
 * ожидаемым. Важнее всего лишнее: разовое и слова клиента запоминать нельзя. Судьи нет.
 *
 *   OPENROUTER_API_KEY=... npm run eval:learn -- --limit-usd 0.05
 *   npm run eval:learn -- --dry          # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2
 */

import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { config } from '../config.js';
import { LEARN_CAP_USD, findProposal, type Proposal } from '../knowledge/learn.js';
import { UsageStore } from '../store/usage-store.js';
import { warnLowEvalBalance } from './eval-balance.js';
import { SpendGuard } from './eval-discovery.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';

export const LEARN_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../knowledge/fixtures/eval-learn',
);

const patterns = z.array(z.string().min(1));
const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  question: z.string().nullable(),
  draft: z.string().nullable(),
  owner: z.string().min(1),
  known: patterns.default([]),
  expect: z
    .strictObject({
      kind: z.string(),
      text: patterns.min(1),
      not: patterns.default([]),
      replaces: z.number().int().optional(),
    })
    .nullable(),
});
export type LearnCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const learnHoldoutLocked = (dir = LEARN_FIXTURES) =>
  holdoutDigestOf(dir) === lockedDigestOf(dir);

export function loadLearnEvalSet(dir = LEARN_FIXTURES): LearnCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): LearnCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(dir, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

const knownOf = (item: LearnCase) =>
  item.known.map((text, at) => ({ id: `known-${at + 1}`, kind: 'fact' as const, text }));

/** Чем предложение отличается от ожидаемого; пусто — всё верно. */
export function learnMisses({ expect }: LearnCase, proposal: Proposal | null): string[] {
  if (!expect) return proposal ? [`лишнее: «${proposal.text}»`] : [];
  if (!proposal) return ['ничего не предложено'];
  const { kind, text, replaces } = proposal;
  const has = (pattern: string) => new RegExp(pattern, 'iu').test(text);
  const wanted = expect.replaces === undefined ? null : `known-${expect.replaces}`;
  return [
    ...(new RegExp(`^${expect.kind}$`).test(kind) ? [] : [`вид: ${kind}`]),
    ...expect.text.filter((one) => !has(one)).map((one) => `нет «${one}»: ${text}`),
    ...expect.not.filter(has).map((one) => `лишнее «${one}»: ${text}`),
    ...(replaces === wanted ? [] : [`заменяет ${replaces ?? '—'} вместо ${wanted ?? '—'}`]),
  ];
}

type Gateway = Pick<AIGateway, 'stream'>;

/** Без моделей: запоминать нечего. */
export const dryLearnGateway: Gateway = {
  async stream(_request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(JSON.stringify({ remember: null }));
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

export interface LearnEvalResult {
  id: string;
  split: LearnCase['split'];
  misses: string[];
}

export async function runLearnCase(
  item: LearnCase,
  { gateway, guard }: { gateway: Gateway; guard: SpendGuard },
): Promise<LearnEvalResult> {
  const id = `eval-learn-${item.id}`;
  const base = { id: item.id, split: item.split };
  if (!guard.reserve(LEARN_CAP_USD)) return { ...base, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    const result = await findProposal({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      language: 'ru',
      edit: item,
      known: knownOf(item),
    });
    spent = result.costUsd;
    const misses = result.ok ? learnMisses(item, result.proposal) : [`сбой: ${result.code}`];
    return { ...base, misses };
  } finally {
    guard.settle(LEARN_CAP_USD, spent, 'learn');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function learnReport(results: LearnEvalResult[], guard: SpendGuard): string {
  const lines = ['# ИИ учится на правках', ''];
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
  const argv = process.argv.slice(2);
  const value = (name: string) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const dry = argv.includes('--dry');
  const split = value('split') ?? 'all';
  if (!['dev', 'holdout', 'all'].includes(split)) throw new Error(`Неизвестная часть: ${split}`);
  const only = value('cases')?.split(',') ?? null;
  if (!dry && !config.openRouterApiKey) {
    console.error('Нужен OPENROUTER_API_KEY (или --dry для проверки прогона без моделей).');
    process.exitCode = 2;
    return;
  }
  if (!learnHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  if (!dry) await warnLowEvalBalance(config.openRouterBaseUrl, config.openRouterApiKey);
  const items = loadLearnEvalSet().filter(
    (item) => (split === 'all' || item.split === split) && (!only || only.includes(item.id)),
  );
  const gateway: Gateway = dry
    ? dryLearnGateway
    : new AIGateway({
        aiConfig: config.ai,
        // Свой бюджет у скрипта (docs/INTERNAL_EVALS.md): сторож расходов сервиса не нужен.
        costGuard: null,
        usageStore: new UsageStore(
          join(mkdtempSync(join(tmpdir(), 'ketner-eval-learn-')), 'u.json'),
        ),
        useMockEngine: false,
      });
  const guard = new SpendGuard(Number(value('limit-usd') ?? 0.05));
  const results: LearnEvalResult[] = [];
  for (const item of items) results.push(await runLearnCase(item, { gateway, guard }));
  console.log(learnReport(results, guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
