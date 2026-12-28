/**
 * Внутренняя проверка чтения сделки (docs/SKILLS_V4.md, 6.2; skills/deal-reader.ts): вымышленный
 * разговор → тот же вызов модели и те же проверки кодом, что в сервисе → сравнение с ожидаемым.
 *
 *   OPENROUTER_API_KEY=... npm run eval:deals
 *   npm run eval:deals -- --dry        # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: этап верен у 90%, выдуманных сумм — ни одной.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AskTurn } from '../scenarios/ask.js';
import { DEAL_CAP_USD, readDeal, type DealReading } from '../skills/deal-reader.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { SpendGuard, startEval, type EvalGateway } from './eval-run.js';

export const DEAL_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-deals',
);
export const TODAY = '2027-01-13';

const oneOf = <T extends z.ZodType>(item: T) => z.union([item, z.array(item).min(1)]).optional();
const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  purpose: z.string().min(1),
  chat: z.array(z.string().regex(/^[КБ]: \S/u)).min(1),
  expect: z.object({
    deal: z.boolean(),
    title: z.string().optional(),
    stage: oneOf(z.enum(['talking', 'offered', 'agreed', 'refused'])),
    amount: oneOf(z.number().nullable()),
    reason: oneOf(z.string().nullable()),
    next_on: oneOf(z.string().nullable()),
  }),
});
export type DealCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const dealHoldoutLocked = () =>
  holdoutDigestOf(DEAL_FIXTURES) === lockedDigestOf(DEAL_FIXTURES);

export function loadDealSet(): DealCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): DealCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(DEAL_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

export const turnsOf = (chat: readonly string[]): AskTurn[] =>
  chat.map((line) => ({
    role: line.startsWith('К: ') ? 'customer' : 'business',
    text: line.slice(3),
  }));

export interface DealEvalResult {
  id: string;
  split: DealCase['split'];
  /** Верно ли, есть ли сделка и на каком она этапе. */
  stageOk: boolean;
  /** Сумма, которой по разговору быть не должно. */
  wrongAmount: boolean;
  misses: string[];
}

export function dealMisses(
  { expect }: Pick<DealCase, 'expect'>,
  reading: DealReading | null,
): Omit<DealEvalResult, 'id' | 'split'> {
  if (!expect.deal || !reading) {
    const stageOk = expect.deal === (reading !== null);
    return {
      stageOk,
      wrongAmount: !expect.deal && reading !== null && reading.amount !== null,
      misses: stageOk ? [] : [reading ? 'сделка там, где её нет' : 'сделка не найдена'],
    };
  }
  const misses: string[] = [];
  const check = (name: string, found: unknown, wanted: unknown) => {
    const allowed: unknown[] = Array.isArray(wanted) ? wanted : [wanted ?? null];
    const ok = allowed.includes(found);
    if (!ok) misses.push(`${name}: ${String(found)} вместо ${JSON.stringify(wanted ?? null)}`);
    return ok;
  };
  const stageOk = check('этап', reading.refused ? 'refused' : reading.stage, expect.stage);
  const amountOk = check('сумма', reading.amount, expect.amount);
  if (reading.refused) check('причина', reading.refused, expect.reason);
  check('день', reading.nextStepOn, expect.next_on);
  if (expect.title && !new RegExp(expect.title, 'iu').test(reading.title ?? '')) {
    misses.push(`название: ${reading.title}`);
  }
  return { stageOk, wrongAmount: !amountOk && reading.amount !== null, misses };
}

/** Без моделей: сделок нет нигде. */
export const dryDealGateway: EvalGateway = {
  async stream(_request, callbacks) {
    callbacks.onDelta(JSON.stringify({ deal: false }));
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

export async function runDealCase(
  item: DealCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<DealEvalResult> {
  const id = `eval-deals-${item.id}`;
  const base = { id: item.id, split: item.split, stageOk: false, wrongAmount: false };
  if (!guard.reserve(DEAL_CAP_USD)) return { ...base, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    const { reading, code, costUsd } = await readDeal({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      language: 'ru',
      today: TODAY,
      purpose: item.purpose,
      turns: turnsOf(item.chat),
    });
    spent = costUsd;
    return code
      ? { ...base, misses: [`сбой: ${code}`] }
      : { ...base, ...dealMisses(item, reading) };
  } finally {
    guard.settle(DEAL_CAP_USD, spent, 'deals');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function dealReport(results: DealEvalResult[], guard: SpendGuard): string {
  const lines = ['# Чтение сделки', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const count = (ok: (item: DealEvalResult) => boolean) => part.filter(ok).length;
    lines.push(
      `- ${split}: этап ${count((item) => item.stageOk)}/${part.length}, ` +
        `всё верно ${count((item) => item.misses.length === 0)}/${part.length}, ` +
        `лишних сумм ${count((item) => item.wrongAmount)}`,
    );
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
  if (!dealHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('deals', dryDealGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadDealSet()),
    (item) => runDealCase(item, run),
    (result) => result.misses.length === 0,
    3,
  );
  console.log(dealReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
