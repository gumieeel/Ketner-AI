/**
 * Внутренняя проверка остатков (docs/SKILLS_V4.md, 6.2; skills/stock-parse.ts): вымышленная фраза
 * владельца → тот же выбор разбора и те же проверки кодом, что в боте → сравнение с ожидаемым.
 *
 *   OPENROUTER_API_KEY=... npm run eval:stock
 *   npm run eval:stock -- --dry        # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: всё верно — 95%, чужой товар и чужое количество — ни разу.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { COMMAND_CAP_USD } from '../owner-commands/parse.js';
import { routeCommand } from '../owner-commands/route.js';
import { LEDGER_CAP_USD } from '../skills/ledger-parse.js';
import { STOCK_CAP_USD, type StockCommand } from '../skills/stock-parse.js';
import { STOCK_UNITS, inUnit, type StockItem, type StockUnit } from '../skills/stock.js';
import { COMMAND_CONTEXT, dryCommandGateway } from './eval-commands.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { TODAY } from './eval-ledger.js';
import { SpendGuard, startEval, type EvalGateway } from './eval-run.js';

export const STOCK_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-stock',
);

/** Товары вымышленного салона; номера в примерах — отсюда. */
const PRODUCTS: ReadonlyArray<readonly [string, StockUnit]> = [
  ['Шампунь Estel 1 л', 'pcs'],
  ['Шампунь Kapous 250 мл', 'pcs'],
  ['Краска чёрная', 'pcs'],
  ['Перчатки нитриловые', 'pack'],
  ['Кофе в зёрнах', 'kg'],
  ['Масло массажное', 'l'],
  ['Плитка белая', 'm2'],
  ['Маска для волос', 'pcs'],
];
export const STOCK_ITEMS: readonly StockItem[] = PRODUCTS.map(([name, unit], at) => ({
  id: `si${at + 1}`,
  name,
  unit,
  lowAt: null,
  left: 10,
  lowNotified: false,
  updatedAt: '2027-01-10T00:00:00.000Z',
}));

const itemNumber = z.number().int().min(1).max(PRODUCTS.length);
const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  message: z.string().min(1).max(500),
  expect: z.discriminatedUnion('do', [
    z.strictObject({
      do: z.literal('moves'),
      moves: z
        .array(
          z.strictObject({
            /** `null` — в списке такого нет или подходят несколько. */
            item: itemNumber.nullable(),
            what: z.string(),
            quantity: z.number(),
            unit: z.enum(STOCK_UNITS).optional(),
            /** Начало названия нового товара. */
            name: z.string().optional(),
          }),
        )
        .min(1),
      money: z.boolean().default(false),
    }),
    z.strictObject({ do: z.literal('balance'), items: z.array(itemNumber) }),
    z.strictObject({
      do: z.literal('limit'),
      item: itemNumber,
      quantity: z.number().nullable(),
      unit: z.enum(STOCK_UNITS).optional(),
    }),
    z.strictObject({ do: z.literal('unknown') }),
  ]),
});
export type StockCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const stockHoldoutLocked = () =>
  holdoutDigestOf(STOCK_FIXTURES) === lockedDigestOf(STOCK_FIXTURES);

export function loadStockSet(): StockCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): StockCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(STOCK_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

export interface StockEvalResult {
  id: string;
  split: StockCase['split'];
  /** Записано не то: чужой товар, другое количество, лишнее движение. */
  wrong: boolean;
  misses: string[];
}

export function stockMisses(
  { expect }: Pick<StockCase, 'expect'>,
  command: StockCommand,
): Pick<StockEvalResult, 'wrong' | 'misses'> {
  if (command.do !== expect.do) {
    return { wrong: command.do === 'moves', misses: [`${command.do} вместо ${expect.do}`] };
  }
  const idOf = (item: number | null) => (item === null ? null : `si${item}`);
  /** «300 мл» и «0,3 л» — одно и то же. */
  const key = (id: string | null, quantity: number | null, unit: StockUnit | null) => {
    const own = STOCK_ITEMS.find((item) => item.id === id)?.unit;
    const same = own && quantity !== null ? inUnit(quantity, unit, own) : quantity;
    return `${id ?? 'нет в списке'} ${same}`;
  };
  if (expect.do === 'moves' && command.do === 'moves') {
    const wanted = expect.moves.map((move) =>
      [move.what, key(idOf(move.item), move.quantity, move.unit ?? null)].join(' '),
    );
    const found = command.moves.map((move) =>
      [move.what, key(move.itemId, move.quantity, move.unit)].join(' '),
    );
    const wrong = [...wanted].sort().join() !== [...found].sort().join();
    const name = expect.moves[0]!.name;
    return {
      wrong,
      misses: [
        ...(wrong ? [`${found.join(', ')} вместо ${wanted.join(', ')}`] : []),
        ...(name && !command.moves[0]!.name?.toLocaleLowerCase('ru').startsWith(name)
          ? [`название: ${command.moves[0]!.name}`]
          : []),
        ...(expect.money === command.money ? [] : [`деньги: ${command.money}`]),
      ],
    };
  }
  if (expect.do === 'balance' && command.do === 'balance') {
    const found = command.items.map(({ itemId }) => itemId).join();
    const wanted = expect.items.map(idOf).join();
    return { wrong: false, misses: found === wanted ? [] : [`${found} вместо ${wanted}`] };
  }
  if (expect.do === 'limit' && command.do === 'limit') {
    const found = key(command.itemId, command.quantity, command.unit);
    const wanted = key(idOf(expect.item), expect.quantity, expect.unit ?? null);
    return {
      wrong: found !== wanted,
      misses: found === wanted ? [] : [`${found} вместо ${wanted}`],
    };
  }
  return { wrong: false, misses: [] };
}

export async function runStockCase(
  item: StockCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<StockEvalResult> {
  const id = `eval-stock-${item.id}`;
  const base = { id: item.id, split: item.split, wrong: false };
  const cap = COMMAND_CAP_USD + LEDGER_CAP_USD + STOCK_CAP_USD;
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
      stock: async () => STOCK_ITEMS,
    });
    spent = found.costUsd;
    const code = found.failed[0] ?? (found.ok ? undefined : found.code);
    if (code) return { ...base, misses: [`сбой: ${code}`] };
    // Фразу не о товарах вправе забрать любой другой разбор.
    const command = found.ok && found.by === 'stock' ? found.command : { do: 'unknown' as const };
    const result = { ...base, ...stockMisses(item, command) };
    if (item.expect.do === 'moves' && item.expect.money && found.ok && found.by === 'stock') {
      if (!found.money) result.misses.push('оплата не записана');
    }
    return result;
  } finally {
    guard.settle(cap, spent, 'stock');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function stockReport(results: StockEvalResult[], guard: SpendGuard): string {
  const lines = ['# Остатки словами', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    lines.push(
      `- ${split}: всё верно ${part.filter((item) => item.misses.length === 0).length}/${part.length}, ` +
        `записано не то ${part.filter((item) => item.wrong).length}`,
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
  if (!stockHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('stock', dryCommandGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadStockSet()),
    (item) => runStockCase(item, run),
    (result) => result.misses.length === 0,
    5,
  );
  console.log(stockReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
