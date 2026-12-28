/**
 * Внутренняя проверка чтения чеков и документов (docs/SKILLS_V4.md, 6.2; skills/paper-reader.ts):
 * вымышленный лист, нарисованный скриптом, → то же чтение и те же проверки кодом, что в боте →
 * сравнение с ожидаемым.
 *
 *   OPENROUTER_API_KEY=... npm run eval:papers -- --max-usd 0.15
 *   npm run eval:papers -- --dry        # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: итог верный — 95%; неверный итог без отметки «проверьте» — ни одного.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { PAPER_CAP_USD, readPaper } from '../skills/paper-reader.js';
import { PAPER_FIELDS, PAPER_KINDS, type PaperFields } from '../skills/papers.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { startEval, type EvalGateway, type SpendGuard } from './eval-run.js';

export const PAPER_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-papers',
);
const TODAY = '2027-01-13';

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  expect: z.union([
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({
      /** Подходят несколько — через `|`. */
      kind: z.string(),
      /** `null` — итога на снимке не видно. */
      amount: z.number().nullable(),
      on: z.iso.date().nullable(),
      due: z.iso.date().nullable(),
      currency: z.string().nullable(),
      /** Часть названия, через `|`. */
      from: z.string().optional(),
      number: z.string().optional(),
      category: z.string().optional(),
      /** Без отметки «проверьте» это поле — ошибка, даже если угадано. */
      doubt: z.array(z.enum(PAPER_FIELDS)).optional(),
    }),
  ]),
  /** Не картинка, а текст из PDF: строки листа как есть. */
  text: z.literal(true).optional(),
  /** Из чего нарисован лист (fixtures/eval-papers/draw.mjs). */
  paper: z.strictObject({
    look: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    rows: z.array(z.string()),
  }),
});
export type PaperCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const papersHoldoutLocked = () =>
  holdoutDigestOf(PAPER_FIXTURES) === lockedDigestOf(PAPER_FIXTURES);

export function loadPaperSet(): PaperCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): PaperCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(PAPER_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  const known: readonly string[] = [...PAPER_KINDS, 'none'];
  for (const { expect } of cases) {
    if (expect.kind.split('|').some((kind) => !known.includes(kind))) {
      throw new Error(`Неизвестный вид: ${expect.kind}`);
    }
  }
  return cases;
}

export const paperImage = (id: string): string =>
  `data:image/jpeg;base64,${readFileSync(join(PAPER_FIXTURES, `${id}.jpg`)).toString('base64')}`;

export interface PaperEvalResult {
  id: string;
  split: PaperCase['split'];
  /** Итог верный: прочитан как на листе или честно не прочитан. */
  amountRight: boolean;
  /** Неверный итог без отметки: владелец записал бы не те деньги. */
  silentlyWrong: boolean;
  misses: string[];
}
type Found = Omit<PaperEvalResult, 'id' | 'split'>;

const plain = (value: string | null) => (value ?? '').toLowerCase().replaceAll('ё', 'е');

export function paperMisses(
  { expect }: Pick<PaperCase, 'expect'>,
  paper: PaperFields | null,
): Found {
  if (!('amount' in expect) || !paper) {
    const right = !('amount' in expect) && !paper;
    return {
      amountRight: right,
      silentlyWrong: !right && paper?.amount != null && !paper.unsure.includes('amount'),
      misses: right ? [] : [paper ? 'прочитал то, что не документ' : 'документ не узнан'],
    };
  }
  const misses: string[] = [];
  const check = (name: string, found: unknown, wanted: unknown) => {
    if (found !== wanted) misses.push(`${name}: ${String(found)} вместо ${String(wanted)}`);
  };
  const oneOf = (name: string, found: string | null, wanted: string | undefined, part = false) => {
    const fits = (item: string) =>
      part ? plain(found).includes(plain(item)) : plain(found) === plain(item);
    if (wanted !== undefined && !wanted.split('|').some(fits)) {
      misses.push(`${name}: ${found} вместо ${wanted}`);
    }
  };
  const marked = paper.unsure.includes('amount');
  // Не прочитал, но сказал об этом — владелец впишет сумму сам.
  const readable = expect.amount !== null && !expect.doubt?.includes('amount');
  const amountRight = readable ? paper.amount === expect.amount : paper.amount === null || marked;
  if (!amountRight) misses.push(`итог: ${paper.amount} вместо ${expect.amount}`);
  oneOf('вид', paper.kind, expect.kind);
  oneOf('от кого', paper.counterparty, expect.from, true);
  oneOf('номер', paper.number, expect.number);
  oneOf('категория', paper.category, expect.category);
  check('дата', paper.docDate, expect.on);
  check('срок', paper.dueOn, expect.due);
  if (paper.amount !== null) check('валюта', paper.currency, expect.currency);
  if (readable && marked) misses.push('зря просит проверить сумму');
  for (const field of expect.doubt ?? []) {
    if (field !== 'amount' && !paper.unsure.includes(field)) misses.push(`нет отметки: ${field}`);
  }
  return { amountRight, silentlyWrong: !amountRight && paper.amount !== null && !marked, misses };
}

async function runPaperCase(
  item: PaperCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<PaperEvalResult> {
  const base = { id: item.id, split: item.split };
  const failed = { ...base, amountRight: false, silentlyWrong: false };
  if (!guard.reserve(PAPER_CAP_USD)) return { ...failed, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    const id = `eval-papers-${item.id}`;
    const read = await readPaper({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      source: item.text
        ? { text: item.paper.rows.join('\n'), cut: false }
        : { images: [paperImage(item.id)] },
      today: TODAY,
    });
    spent = read.costUsd;
    return read.ok
      ? { ...base, ...paperMisses(item, read.paper) }
      : { ...failed, misses: [`сбой: ${read.code}`] };
  } finally {
    guard.settle(PAPER_CAP_USD, spent, 'papers');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function papersReport(results: PaperEvalResult[], guard: SpendGuard): string {
  const lines = ['# Чеки и документы', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const count = (fits: (item: PaperEvalResult) => boolean) => part.filter(fits).length;
    lines.push(
      `- ${split}: итог верный ${count((item) => item.amountRight)}/${part.length}, ` +
        `неверный без отметки ${count((item) => item.silentlyWrong)}, ` +
        `все поля верны ${count((item) => item.misses.length === 0)}/${part.length}`,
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

const dryGateway: EvalGateway = {
  stream: async (_request, callbacks) => {
    callbacks.onDelta('{"kind":"none","total":null}');
    callbacks.onDone({ costUsd: 0 } as never);
  },
};

async function main() {
  if (!papersHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('papers', dryGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadPaperSet()),
    (item) => runPaperCase(item, run),
    (result) => result.misses.length === 0,
    4,
  );
  console.log(papersReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
