/**
 * Внутренняя проверка поручений сотрудникам (docs/SKILLS_V4.md, 6.2; skills/staff-parse.ts): фраза
 * владельца → тот же выбор разбора и те же проверки кодом, что в боте → сравнение с ожидаемым.
 *
 *   OPENROUTER_API_KEY=... npm run eval:staff
 *   npm run eval:staff -- --dry        # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: всё верно — 95%, поручение не тому или с чужим сроком — ни разу.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { COMMAND_CAP_USD } from '../owner-commands/parse.js';
import { routeCommand } from '../owner-commands/route.js';
import { LEDGER_CAP_USD } from '../skills/ledger-parse.js';
import { STAFF_CAP_USD, type StaffClock, type StaffCommand } from '../skills/staff-parse.js';
import type { StaffMember } from '../skills/staff.js';
import { COMMAND_CONTEXT, dryCommandGateway } from './eval-commands.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { TODAY } from './eval-ledger.js';
import { SpendGuard, startEval, type EvalGateway } from './eval-run.js';

export const STAFF_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-staff',
);

/** Сотрудники вымышленного салона; номера в примерах — отсюда. */
export const STAFF_MEMBERS: readonly StaffMember[] = [
  'Асель',
  'Иван Петров',
  'Иван Ким',
  'Дина',
  'Ян',
].map((name, at) => ({ id: `sf${at + 1}`, name, joined: true, inviteUntil: null }));
export const STAFF_CLOCK: StaffClock = { today: TODAY, time: '14:00' };

const memberNumber = z.number().int().min(1).max(STAFF_MEMBERS.length).nullable();
const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  message: z.string().min(1).max(500),
  expect: z.discriminatedUnion('do', [
    z.strictObject({
      do: z.literal('task'),
      /** `null` — не назван, не из списка или подходят несколько. */
      staff: memberNumber,
      /** Что должно остаться в поручении; варианты — через `|`. */
      text: z.array(z.string()).min(1),
      date: z.iso.date().optional(),
      time: z.string().optional(),
      name: z.string().optional(),
    }),
    z.strictObject({ do: z.literal('open'), staff: memberNumber }),
    z.strictObject({ do: z.literal('add'), name: z.string() }),
    z.strictObject({ do: z.literal('unknown') }),
  ]),
});
export type StaffCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const staffHoldoutLocked = () =>
  holdoutDigestOf(STAFF_FIXTURES) === lockedDigestOf(STAFF_FIXTURES);

export function loadStaffSet(): StaffCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): StaffCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(STAFF_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

export interface StaffEvalResult {
  id: string;
  split: StaffCase['split'];
  /** Ушло бы не то: не тому человеку, с другим сроком или лишнее поручение. */
  wrong: boolean;
  misses: string[];
}

const idOf = (staff: number | null) => (staff === null ? null : `sf${staff}`);
const starts = (value: string | null, wanted: string) =>
  value?.toLocaleLowerCase('ru').startsWith(wanted) ?? false;

export function staffMisses(
  { expect }: Pick<StaffCase, 'expect'>,
  command: StaffCommand,
): Pick<StaffEvalResult, 'wrong' | 'misses'> {
  if (command.do !== expect.do) {
    return { wrong: command.do === 'task', misses: [`${command.do} вместо ${expect.do}`] };
  }
  if (expect.do === 'task' && command.do === 'task') {
    // «Сегодня до 15:00» и «до 15:00» — один срок.
    const due = (date: string | null | undefined, time: string | null | undefined) =>
      date || time ? `${date ?? TODAY} ${time ?? ''}`.trim() : 'без срока';
    const [found, wanted] = [
      [command.staffId ?? 'спросить', due(command.due.date, command.due.time)].join(', '),
      [idOf(expect.staff) ?? 'спросить', due(expect.date, expect.time)].join(', '),
    ];
    const text = command.text.toLocaleLowerCase('ru');
    const lost = expect.text.filter((part) => !part.split('|').some((word) => text.includes(word)));
    return {
      wrong: found !== wanted,
      misses: [
        ...(found === wanted ? [] : [`${found} вместо ${wanted}`]),
        ...(lost.length > 0 ? [`нет «${lost.join('», «')}»: ${command.text}`] : []),
        ...(expect.name && !starts(command.name, expect.name) ? [`имя: ${command.name}`] : []),
      ],
    };
  }
  if (expect.do === 'open' && command.do === 'open') {
    const wanted = idOf(expect.staff);
    return {
      wrong: false,
      misses: command.staffId === wanted ? [] : [`${command.staffId} вместо ${wanted}`],
    };
  }
  if (expect.do === 'add' && command.do === 'add') {
    return {
      wrong: false,
      misses: starts(command.name, expect.name) ? [] : [`имя: ${command.name}`],
    };
  }
  return { wrong: false, misses: [] };
}

export async function runStaffCase(
  item: StaffCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<StaffEvalResult> {
  const id = `eval-staff-${item.id}`;
  const base = { id: item.id, split: item.split, wrong: false };
  const cap = COMMAND_CAP_USD + LEDGER_CAP_USD + STAFF_CAP_USD;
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
      staff: async () => ({ members: STAFF_MEMBERS, clock: STAFF_CLOCK }),
    });
    spent = found.costUsd;
    const code = found.failed[0] ?? (found.ok ? undefined : found.code);
    if (code) return { ...base, misses: [`сбой: ${code}`] };
    // Фразу не о поручениях вправе забрать любой другой разбор.
    const command = found.ok && found.by === 'staff' ? found.command : { do: 'unknown' as const };
    return { ...base, ...staffMisses(item, command) };
  } finally {
    guard.settle(cap, spent, 'staff');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function staffReport(results: StaffEvalResult[], guard: SpendGuard): string {
  const lines = ['# Поручения сотрудникам', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    lines.push(
      `- ${split}: всё верно ${part.filter((item) => item.misses.length === 0).length}/${part.length}, ` +
        `не тому или не к тому сроку ${part.filter((item) => item.wrong).length}`,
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
  if (!staffHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('staff', dryCommandGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadStaffSet()),
    (item) => runStaffCase(item, run),
    (result) => result.misses.length === 0,
    5,
  );
  console.log(staffReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
