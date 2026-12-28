/**
 * Внутренняя проверка полей в документе владельца (docs/SKILLS_V4.md, 4.3; skills/template-reader.ts):
 * вымышленный договор, счёт или акт → что в нём меняется от клиента к клиенту.
 *
 *   OPENROUTER_API_KEY=... npm run eval:template
 *   npm run eval:template -- --dry      # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: найдено 85% полей, тронутых постоянных мест (реквизиты бизнеса, проценты) — 0.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  TEMPLATE_CAP_USD,
  markBlanks,
  readTemplate,
  type FoundField,
} from '../skills/template-reader.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { startEval, type EvalGateway, type SpendGuard } from './eval-run.js';

export const TEMPLATE_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-template',
);

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  text: z.string(),
  fields: z.array(z.strictObject({ was: z.string(), field: z.string() })),
  keep: z.array(z.string()),
});
export type TemplateCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const templateHoldoutLocked = () =>
  holdoutDigestOf(TEMPLATE_FIXTURES) === lockedDigestOf(TEMPLATE_FIXTURES);

export function loadTemplateSet(): TemplateCase[] {
  return (['dev', 'holdout'] as const).flatMap((split) =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(TEMPLATE_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
}

export interface TemplateEvalResult {
  id: string;
  split: TemplateCase['split'];
  found: number;
  wanted: number;
  extra: number;
  /** Полем стало то, что меняться не должно. */
  broken: string[];
  misses: string[];
}

const some = (wanted: string, test: (part: string) => boolean) => wanted.split('|').some(test);

export function templateScore(
  item: Pick<TemplateCase, 'text' | 'fields' | 'keep'>,
  got: FoundField[],
) {
  const { blanks } = markBlanks(item.text);
  const rest = got.map((field) => ({ ...field, was: item.text.slice(field.from, field.to) }));
  const misses: string[] = [];
  for (const { was, field } of item.fields) {
    const blank = /^#(\d+)$/u.exec(was);
    const at = rest.findIndex(
      (one) =>
        (blank
          ? one.from === blanks[Number(blank[1]) - 1]?.from
          : some(was, (part) => one.was.includes(part))) &&
        some(field, (part) => one.field.toLowerCase().includes(part)),
    );
    if (at < 0) misses.push(`${was} → ${field}`);
    else rest.splice(at, 1);
  }
  return {
    wanted: item.fields.length,
    found: item.fields.length - misses.length,
    extra: rest.length,
    broken: item.keep.filter((keep) => {
      const from = item.text.indexOf(keep);
      return got.some((one) => one.from < from + keep.length && from < one.to);
    }),
    misses: [...misses, ...rest.map(({ was, field }) => `лишнее: ${was} → ${field}`)],
  };
}

export async function runTemplateCase(
  item: TemplateCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<TemplateEvalResult> {
  const id = `eval-template-${item.id}`;
  const base = { id: item.id, split: item.split };
  const failed = (reason: string) => ({ ...base, ...templateScore(item, []), misses: [reason] });
  if (!guard.reserve(TEMPLATE_CAP_USD)) return failed('лимит расходов');
  let spent = 0;
  try {
    const result = await readTemplate({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      text: item.text,
    });
    spent = result.costUsd;
    return result.ok
      ? { ...base, ...templateScore(item, result.found) }
      : failed(`сбой: ${result.code}`);
  } finally {
    guard.settle(TEMPLATE_CAP_USD, spent, 'template');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function templateReport(results: TemplateEvalResult[], guard: SpendGuard): string {
  const lines = ['# Поля шаблона', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const sum = (of: (item: TemplateEvalResult) => number) =>
      part.reduce((all, item) => all + of(item), 0);
    lines.push(
      `- ${split}: найдено ${sum((item) => item.found)}/${sum((item) => item.wanted)}, ` +
        `лишних ${sum((item) => item.extra)}, тронуто постоянного ${sum((item) => item.broken.length)}`,
    );
  }
  lines.push(`- потрачено $${guard.spent.toFixed(4)}`, '');
  for (const item of results) {
    if (item.split !== 'dev' || item.misses.length + item.broken.length === 0) continue;
    lines.push(
      `- **${item.id}**: ${[...item.broken.map((keep) => `ТРОНУТО ${keep}`), ...item.misses].join('; ')}`,
    );
  }
  return lines.join('\n');
}

/** Прогон без моделей: полей нет. */
const dryGateway: EvalGateway = {
  async stream(_request, callbacks) {
    callbacks.onDelta(JSON.stringify({ fields: [] }));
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
  if (!templateHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('template', dryGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadTemplateSet()),
    (item) => runTemplateCase(item, run),
    ({ found, wanted, broken }) => broken.length === 0 && found >= wanted * 0.8,
    4,
  );
  console.log(templateReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
