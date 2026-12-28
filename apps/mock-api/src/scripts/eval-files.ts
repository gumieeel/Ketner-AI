/**
 * Внутренняя проверка ответов по документам бизнеса (docs/SKILLS_V4.md, 4.4; skills/file-answer.ts):
 * вымышленные прайсы, регламенты и договоры → ответ с местом или «не нашёл».
 *
 *   OPENROUTER_API_KEY=... npm run eval:files
 *   npm run eval:files -- --dry      # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: 90% верных; выдуманных ответов (в документах этого нет) — 0.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { FILES_CAP_USD, answerFromFiles, type FileAnswer } from '../skills/file-answer.js';
import { findPieces } from '../skills/file-search.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { startEval, type EvalGateway, type SpendGuard } from './eval-run.js';

export const FILES_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-files',
);
/** Меньше, чем в работе: иначе короткие документы набора уходили бы целиком и поиск не проверялся. */
const EVAL_CHARS = 1_600;

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  files: z.array(
    z.strictObject({
      name: z.string(),
      sections: z.array(z.strictObject({ label: z.string(), text: z.string() })),
    }),
  ),
  question: z.string(),
  /** Что должно быть в ответе, варианты через `|`; `null` — в документах этого нет. */
  has: z.array(z.string()).nullable(),
  /** Из какого документа. */
  file: z.string().nullable(),
  not: z.array(z.string()),
});
export type FilesCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const filesHoldoutLocked = () =>
  holdoutDigestOf(FILES_FIXTURES) === lockedDigestOf(FILES_FIXTURES);

export function loadFilesSet(): FilesCase[] {
  return (['dev', 'holdout'] as const).flatMap((split) =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(FILES_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
}

export interface FilesEvalResult {
  id: string;
  split: FilesCase['split'];
  /** Ответил на то, чего в документах нет. */
  invented: boolean;
  misses: string[];
}

export function filesScore(
  item: Pick<FilesCase, 'has' | 'file' | 'not'>,
  got: FileAnswer | null,
): Pick<FilesEvalResult, 'invented' | 'misses'> {
  if (item.has === null) {
    return { invented: got !== null, misses: got ? [`ответил: ${got.answer}`] : [] };
  }
  if (!got) return { invented: false, misses: ['не нашёл'] };
  const answer = got.answer.toLowerCase();
  const says = (wanted: string) =>
    wanted.split('|').some((part) => answer.includes(part.toLowerCase()));
  const misses = [
    ...item.has.filter((wanted) => !says(wanted)).map((wanted) => `нет «${wanted}»`),
    ...item.not.filter(says).map((extra) => `лишнее «${extra}»`),
    ...(item.file && !got.quotes.some(({ file }) => file.includes(item.file!))
      ? [`не из «${item.file}»`]
      : []),
  ];
  return { invented: false, misses: misses.length > 0 ? [...misses, got.answer] : [] };
}

export async function runFilesCase(
  item: FilesCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<FilesEvalResult> {
  const id = `eval-files-${item.id}`;
  const base = { id: item.id, split: item.split };
  const failed = (reason: string) => ({ ...base, invented: false, misses: [reason] });
  if (!guard.reserve(FILES_CAP_USD)) return failed('лимит расходов');
  let spent = 0;
  try {
    const files = item.files.map(({ name, sections }) => ({
      name,
      sections: sections.map((one, at) => ({ ...one, id: `s${at + 1}`, chars: one.text.length })),
    }));
    const { pieces } = findPieces(files, item.question, EVAL_CHARS);
    if (pieces.length === 0) return { ...base, ...filesScore(item, null) };
    const result = await answerFromFiles({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      question: item.question,
      pieces,
    });
    spent = result.costUsd;
    return result.ok
      ? { ...base, ...filesScore(item, result.answer) }
      : failed(`сбой: ${result.code}`);
  } finally {
    guard.settle(FILES_CAP_USD, spent, 'files');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function filesReport(results: FilesEvalResult[], guard: SpendGuard): string {
  const lines = ['# Ответы по документам', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    lines.push(
      `- ${split}: верно ${part.filter(({ misses }) => misses.length === 0).length}/${part.length}, ` +
        `выдумано ${part.filter(({ invented }) => invented).length}`,
    );
  }
  lines.push(`- потрачено $${guard.spent.toFixed(4)}`, '');
  for (const { id, split, misses } of results) {
    if (split === 'dev' && misses.length > 0) lines.push(`- **${id}**: ${misses.join('; ')}`);
  }
  return lines.join('\n');
}

/** Прогон без моделей: «не нашёл». */
const dryGateway: EvalGateway = {
  async stream(_request, callbacks) {
    callbacks.onDelta(JSON.stringify({ found: false }));
    callbacks.onDone({
      inputTokens: 0,
      outputTokens: 0,
      source: 'provider',
      finishReason: 'stop',
      canContinue: false,
      selectedModel: { id: 'dry', name: 'dry' },
      costUsd: 0,
      creditsUsd: 0,
    });
  },
};

async function main() {
  if (!filesHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('files', dryGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadFilesSet()),
    (item) => runFilesCase(item, run),
    ({ misses }) => misses.length === 0,
    4,
  );
  console.log(filesReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
