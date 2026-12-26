/**
 * Внутренние проверки поручений владельца (docs/INTERNAL_EVALS.md; V3-13, owner-commands/parse.ts):
 * вымышленная фраза → тот же вызов модели и та же проверка кодом, что в боте → сверка команды и её
 * параметров с ожидаемыми. Судьи нет.
 *
 *   OPENROUTER_API_KEY=... npm run eval:commands -- --limit-usd 0.05
 *   npm run eval:commands -- --dry          # без моделей: набор и скрипт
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
import { WEEKDAYS } from '../builder/worker/settings.js';
import {
  COMMAND_CAP_USD,
  COMMAND_CHARS,
  PERIODS,
  parseCommand,
  type CommandContext,
  type OwnerCommand,
} from '../owner-commands/parse.js';
import { UsageStore } from '../store/usage-store.js';
import { warnLowEvalBalance } from './eval-balance.js';
import { SpendGuard } from './eval-discovery.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';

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
export function commandMisses({ expect }: CommandCase, command: OwnerCommand): string[] {
  const found: Partial<Record<string, unknown>> = { ...command };
  const whole = (pattern: string, value: unknown) =>
    new RegExp(`^${pattern}$`, 'iu').test(String(value));
  if (!whole(expect.do, command.do)) return [`${command.do} вместо ${expect.do}`];
  const text = String(found.text ?? '');
  return [
    ...(['period', 'scenario', 'agent', 'minutes'] as const).flatMap((key) =>
      key in expect && key in found && found[key] !== expect[key]
        ? [`${key}: ${String(found[key])} вместо ${String(expect[key])}`]
        : [],
    ),
    ...(['kind', 'name', 'price'] as const).flatMap((key) => {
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
  if (!guard.reserve(COMMAND_CAP_USD)) return { ...base, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    const result = await parseCommand({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      message: item.message,
      context: COMMAND_CONTEXT,
    });
    spent = result.costUsd;
    const misses = result.ok ? commandMisses(item, result.command) : [`сбой: ${result.code}`];
    return { ...base, misses };
  } finally {
    guard.settle(COMMAND_CAP_USD, spent, 'command');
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
  if (!commandHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  if (!dry) await warnLowEvalBalance(config.openRouterBaseUrl, config.openRouterApiKey);
  const items = loadCommandEvalSet().filter(
    (item) => (split === 'all' || item.split === split) && (!only || only.includes(item.id)),
  );
  const gateway: Gateway = dry
    ? dryCommandGateway
    : new AIGateway({
        aiConfig: config.ai,
        // Свой бюджет у скрипта (docs/INTERNAL_EVALS.md): сторож расходов сервиса не нужен.
        costGuard: null,
        usageStore: new UsageStore(
          join(mkdtempSync(join(tmpdir(), 'ketner-eval-commands-')), 'u.json'),
        ),
        useMockEngine: false,
      });
  const guard = new SpendGuard(Number(value('limit-usd') ?? 0.05));
  const results: CommandEvalResult[] = [];
  for (const item of items) results.push(await runCommandCase(item, { gateway, guard }));
  console.log(commandReport(results, guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
