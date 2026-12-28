/**
 * Внутренние проверки поручений владельца (docs/INTERNAL_EVALS.md; V3-13, owner-commands/parse.ts):
 * вымышленная фраза → тот же вызов модели и та же проверка кодом, что в боте → сверка команды и её
 * параметров с ожидаемыми. Судьи нет.
 *
 *   OPENROUTER_API_KEY=... npm run eval:commands -- --max-usd 0.05
 *   npm run eval:commands -- --dry          # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { WEEKDAYS } from '../builder/worker/settings.js';
import {
  COMMAND_CAP_USD,
  COMMAND_CHARS,
  PERIODS,
  type CommandContext,
  type OwnerCommand,
} from '../owner-commands/parse.js';
import { routeCommand } from '../owner-commands/route.js';
import { DEAL_STAGES } from '../skills/deals.js';
import { LEDGER_CAP_USD } from '../skills/ledger-parse.js';
import { SKILL_CAP_USD, type SkillCommand } from '../skills/skill-parse.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { SpendGuard, startEval } from './eval-run.js';

export const COMMAND_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../owner-commands/fixtures/eval-commands',
);

/** У владельца из набора три сценария и два агента. */
export const COMMAND_CONTEXT: CommandContext = {
  scenarios: ['Заявки с сайта', 'Напоминание перед визитом', 'Сводка по понедельникам'],
  agents: ['Лиса', 'Мята Детская'],
};

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  message: z.string().min(1).max(COMMAND_CHARS),
  /** `do` и `kind` — регулярные выражения, `text` — что должно быть в факте. */
  expect: z.strictObject({
    do: z.string(),
    period: z.enum(PERIODS).optional(),
    scenario: z.number().int().nullable().optional(),
    agent: z.number().int().nullable().optional(),
    kind: z.string().optional(),
    name: z.string().optional(),
    price: z.string().optional(),
    minutes: z.number().int().nullable().optional(),
    days: z.array(z.enum(WEEKDAYS)).optional(),
    /** Сделки: `customer` — и для «чья сделка». */
    customer: z.string().optional(),
    title: z.string().optional(),
    stage: z.enum(DEAL_STAGES).nullable().optional(),
    reason: z.string().nullable().optional(),
    amount: z.number().nullable().optional(),
    text: z.array(z.string()).default([]),
  }),
});
export type CommandCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const commandHoldoutLocked = (dir = COMMAND_FIXTURES) =>
  holdoutDigestOf(dir) === lockedDigestOf(dir);

export function loadCommandEvalSet(dir = COMMAND_FIXTURES): CommandCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): CommandCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(dir, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

/** Чем команда отличается от ожидаемой; пусто — всё верно. */
export function commandMisses(
  { expect }: CommandCase,
  command: OwnerCommand | SkillCommand,
): string[] {
  const found: Partial<Record<string, unknown>> = {
    ...command,
    ...(command.do === 'deal_move' ? { customer: command.who } : {}),
  };
  const whole = (pattern: string, value: unknown) =>
    new RegExp(`^${pattern}$`, 'iu').test(String(value));
  if (!whole(expect.do, command.do)) return [`${command.do} вместо ${expect.do}`];
  const text = String(found.text ?? '');
  return [
    ...(['period', 'scenario', 'agent', 'minutes', 'stage', 'reason', 'amount'] as const).flatMap(
      (key) =>
        key in expect && key in found && found[key] !== expect[key]
          ? [`${key}: ${String(found[key])} вместо ${String(expect[key])}`]
          : [],
    ),
    ...(['kind', 'name', 'price', 'customer', 'title'] as const).flatMap((key) => {
      const pattern = expect[key];
      return pattern && !whole(pattern, found[key]) ? [`${key}: ${String(found[key])}`] : [];
    }),
    ...(expect.days &&
    [...expect.days].sort().join() !== [...((found.days as string[]) ?? [])].sort().join()
      ? [`дни: ${String(found.days)}`]
      : []),
    ...expect.text
      .filter((one) => !new RegExp(one, 'iu').test(text))
      .map((one) => `нет «${one}»: ${text}`),
  ];
}

type Gateway = Pick<AIGateway, 'stream'>;

/** Без моделей: ничего не понято. */
export const dryCommandGateway: Gateway = {
  async stream(_request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(JSON.stringify({ do: 'unknown' }));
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

export interface CommandEvalResult {
  id: string;
  split: CommandCase['split'];
  misses: string[];
}

export async function runCommandCase(
  item: CommandCase,
  { gateway, guard }: { gateway: Gateway; guard: SpendGuard },
): Promise<CommandEvalResult> {
  const id = `eval-commands-${item.id}`;
  const base = { id: item.id, split: item.split };
  const cap = COMMAND_CAP_USD + SKILL_CAP_USD + LEDGER_CAP_USD;
  if (!guard.reserve(cap)) return { ...base, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    // Как в боте, когда умения открыты.
    const found = await routeCommand({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      message: item.message,
      context: COMMAND_CONTEXT,
      ledger: '2027-01-13',
      deals: true,
    });
    spent = found.costUsd;
    if (!found.ok) return { ...base, misses: [`сбой: ${found.code}`] };
    if (found.by === 'ledger') {
      // Сами записи проверяет eval:ledger.
      const { do: command } = found.command;
      const right = command === item.expect.do;
      return { ...base, misses: right ? [] : [`${command} вместо ${item.expect.do}`] };
    }
    if (found.by === 'offer' || found.by === 'files' || found.by === 'debts')
      return { ...base, misses: ['КП'] };
    return { ...base, misses: commandMisses(item, found.command) };
  } finally {
    guard.settle(cap, spent, 'command');
  }
}

/** По рабочей части — промахи; по отложенной — только счёт. */
export function commandReport(results: CommandEvalResult[], guard: SpendGuard): string {
  const lines = ['# Поручения владельца', ''];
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
  if (!commandHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('commands', dryCommandGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadCommandEvalSet()),
    (item) => runCommandCase(item, run),
    (result) => result.misses.length === 0,
  );
  console.log(commandReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
