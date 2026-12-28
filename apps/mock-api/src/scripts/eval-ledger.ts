/**
 * Внутренняя проверка записей о деньгах (docs/SKILLS_V4.md, 6.2; skills/ledger-parse.ts): вымышленная
 * фраза владельца → тот же выбор разбора и те же проверки кодом, что в боте → сравнение с ожидаемым.
 *
 *   OPENROUTER_API_KEY=... npm run eval:ledger
 *   npm run eval:ledger -- --dry        # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: сумма и знак — все, категория — 90%.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { COMMAND_CAP_USD } from '../owner-commands/parse.js';
import { routeCommand } from '../owner-commands/route.js';
import { LEDGER_KINDS } from '../skills/ledger.js';
import { LEDGER_CAP_USD, type LedgerCommand } from '../skills/ledger-parse.js';
import { COMMAND_CONTEXT, dryCommandGateway } from './eval-commands.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { SpendGuard, startEval, type EvalGateway } from './eval-run.js';

export const LEDGER_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-ledger',
);
export const TODAY = '2027-01-13';

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  message: z.string().min(1).max(500),
  expect: z.discriminatedUnion('do', [
    z.strictObject({
      do: z.literal('entries'),
      entries: z
        .array(
          z.strictObject({
            kind: z.enum(LEDGER_KINDS),
            amount: z.number(),
            /** Подходят несколько — через `|`. */
            category: z.string(),
            on: z.iso.date(),
            currency: z.string().optional(),
            /** Начало имени: падеж не важен. */
            customer: z.string().optional(),
          }),
        )
        .min(1),
    }),
    z.strictObject({
      do: z.literal('totals'),
      period: z.string(),
      kind: z.enum(LEDGER_KINDS).nullable(),
      category: z.string().nullable(),
    }),
    z.strictObject({ do: z.literal('tax') }),
    z.strictObject({ do: z.literal('unknown') }),
  ]),
});
export type LedgerCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const ledgerHoldoutLocked = () =>
  holdoutDigestOf(LEDGER_FIXTURES) === lockedDigestOf(LEDGER_FIXTURES);

export function loadLedgerSet(): LedgerCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): LedgerCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(LEDGER_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

export interface LedgerEvalResult {
  id: string;
  split: LedgerCase['split'];
  /** Записаны не те деньги: сумма, знак, лишняя или потерянная запись. */
  wrongMoney: boolean;
  /** Сколько категорий верно и сколько всего. */
  categories: [number, number];
  misses: string[];
}
type Found = Omit<LedgerEvalResult, 'id' | 'split'>;

export function ledgerMisses(
  { expect }: Pick<LedgerCase, 'expect'>,
  command: LedgerCommand,
): Found {
  const asked = expect.do === 'entries' ? expect.entries.length : 0;
  if (command.do !== expect.do) {
    return {
      wrongMoney: command.do === 'entries' || expect.do === 'entries',
      categories: [0, asked],
      misses: [`${command.do} вместо ${expect.do}`],
    };
  }
  const misses: string[] = [];
  const check = (name: string, found: unknown, wanted: unknown) => {
    if (found !== wanted) misses.push(`${name}: ${String(found)} вместо ${String(wanted)}`);
    return found === wanted;
  };
  if (expect.do === 'totals' && command.do === 'totals') {
    check('период', command.period, expect.period);
    check('знак', command.kind, expect.kind);
    check('категория', command.category, expect.category);
  }
  if (expect.do !== 'entries' || command.do !== 'entries') {
    return { wrongMoney: false, categories: [0, 0], misses };
  }
  const key = (item: { kind: string; amount: number }) => `${item.kind} ${item.amount}`;
  const wrongMoney = !check(
    'деньги',
    command.entries.map(key).sort().join(', '),
    expect.entries.map(key).sort().join(', '),
  );
  let right = 0;
  for (const wanted of expect.entries) {
    const found = command.entries.find((item) => key(item) === key(wanted));
    if (!found) continue;
    if (wanted.category.split('|').includes(found.category)) right += 1;
    else misses.push(`категория ${wanted.amount}: ${found.category} вместо ${wanted.category}`);
    check(`день ${wanted.amount}`, found.occurredOn, wanted.on);
    check(`валюта ${wanted.amount}`, found.currency, wanted.currency ?? null);
    if (!(found.customer ?? '').startsWith(wanted.customer ?? '')) {
      misses.push(`клиент: ${found.customer} вместо ${wanted.customer}`);
    }
  }
  return { wrongMoney, categories: [right, asked], misses };
}

export async function runLedgerCase(
  item: LedgerCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<LedgerEvalResult> {
  const id = `eval-ledger-${item.id}`;
  const base = {
    id: item.id,
    split: item.split,
    wrongMoney: false,
    categories: [0, 0] as [number, number],
  };
  const cap = COMMAND_CAP_USD + LEDGER_CAP_USD;
  if (!guard.reserve(cap)) return { ...base, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    const found = await routeCommand({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      message: item.message,
      context: COMMAND_CONTEXT,
      ledger: TODAY,
      deals: false,
    });
    spent = found.costUsd;
    const code = found.failed[0] ?? (found.ok ? undefined : found.code);
    if (!found.ok || code) return { ...base, misses: [`сбой: ${code}`] };
    if (found.by === 'ledger') return { ...base, ...ledgerMisses(item, found.command) };
    if (found.by === 'offer' || found.by === 'files' || found.by === 'debts')
      return { ...base, misses: ['КП'] };
    // Фразу не о деньгах вправе забрать другой разбор.
    const command = item.expect.do === 'unknown' ? { do: 'unknown' as const } : null;
    return command
      ? { ...base, ...ledgerMisses(item, command) }
      : { ...base, misses: [`${found.command.do} вместо ${item.expect.do}`] };
  } finally {
    guard.settle(cap, spent, 'ledger');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function ledgerReport(results: LedgerEvalResult[], guard: SpendGuard): string {
  const lines = ['# Деньги словами', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const sum = (at: 0 | 1) => part.reduce((all, { categories }) => all + categories[at], 0);
    lines.push(
      `- ${split}: всё верно ${part.filter((item) => item.misses.length === 0).length}/${part.length}, ` +
        `не те деньги ${part.filter((item) => item.wrongMoney).length}, категория ${sum(0)}/${sum(1)}`,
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
  if (!ledgerHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('ledger', dryCommandGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadLedgerSet()),
    (item) => runLedgerCase(item, run),
    (result) => result.misses.length === 0,
    5,
  );
  console.log(ledgerReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
