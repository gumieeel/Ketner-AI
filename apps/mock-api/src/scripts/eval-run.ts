/**
 * Общий запуск внутренних проверок с моделью (docs/INTERNAL_EVALS.md, раздел 4; решение владельца от
 * 27.12.2026 — проверки дешевле):
 *
 * - бюджет ключа проверок: $0.50 в сутки и $2 в неделю на все `eval:*` вместе — по расходу, который
 *   сообщает сам OpenRouter, поэтому он общий для всех машин;
 * - предел прогона `--max-usd`, по умолчанию $0.05;
 * - кэш ответов модели `.eval-cache/`: тот же запрос (модель, промпт, вход) второй раз стоит $0;
 *   `--fresh` — спросить модель заново (замер шума);
 * - `--failed` — только примеры, упавшие в прошлый раз;
 * - ранняя остановка: провалов больше `--max-fails` (по умолчанию пятая часть примеров).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AIGateway } from '../ai/gateway.js';
import { config } from '../config.js';
import { UsageStore } from '../store/usage-store.js';
import { warnLowEvalBalance } from './eval-balance.js';

/** На все `eval:*` вместе, $. Сутки и неделя — UTC, неделя с понедельника (так считает OpenRouter). */
export const EVAL_BUDGET = { dayUsd: 0.5, weekUsd: 2, runUsd: 0.05 } as const;

/** Доля провалов, после которой прогон дальше не идёт. */
const MAX_FAILED_SHARE = 0.2;

export const EVAL_CACHE_DIR =
  process.env.EVAL_CACHE_DIR?.trim() ||
  join(dirname(fileURLToPath(import.meta.url)), '../../../../.eval-cache');

/** Предохранитель расходов: перед вызовом резервирует его потолок, после — записывает цену. */
export class SpendGuard {
  spent = 0;
  inFlight = 0;
  /** Самый дорогой потолок вызова в этом прогоне. */
  largestCap = 0;
  stopped: string | null = null;
  readonly byConfig: Record<string, number> = {};

  constructor(readonly limitUsd: number) {}

  /** Можно ли сделать вызов с таким потолком; нет — прогон останавливается. */
  reserve(capUsd: number): boolean {
    if (this.stopped) return false;
    if (this.spent + this.inFlight + capUsd > this.limitUsd) {
      this.stopped = `следующий вызов (потолок $${capUsd.toFixed(4)}) превысил бы $${this.limitUsd}: потрачено $${this.spent.toFixed(4)}, в работе $${this.inFlight.toFixed(4)}`;
      return false;
    }
    this.inFlight += capUsd;
    this.largestCap = Math.max(this.largestCap, capUsd);
    return true;
  }

  settle(capUsd: number, actualUsd: number, configName: string): void {
    this.inFlight = Math.max(0, this.inFlight - capUsd);
    this.spent += actualUsd;
    this.byConfig[configName] = (this.byConfig[configName] ?? 0) + actualUsd;
  }

  /** Сколько вызовов сразу помещается в остаток: параллельность не должна обрывать прогон. */
  room(): number {
    return this.largestCap > 0
      ? Math.max(1, Math.floor((this.limitUsd - this.spent) / this.largestCap))
      : 1;
  }
}

export interface EvalKeySpend {
  dayUsd: number;
  weekUsd: number;
}

/** Расход ключа проверок за сутки и неделю; `null` — не узнать. */
export async function evalKeySpend(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<EvalKeySpend | null> {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/key`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const { data } = (await response.json()) as { data?: Record<string, unknown> };
    const { usage_daily: dayUsd, usage_weekly: weekUsd } = data ?? {};
    return typeof dayUsd === 'number' && typeof weekUsd === 'number' ? { dayUsd, weekUsd } : null;
  } catch {
    return null;
  }
}

/** Предел прогона: не больше запрошенного и остатка бюджета за сутки и неделю. */
export function runLimit(askedUsd: number, spend: EvalKeySpend): number {
  const left = Math.min(EVAL_BUDGET.dayUsd - spend.dayUsd, EVAL_BUDGET.weekUsd - spend.weekUsd);
  return Math.max(0, Math.min(askedUsd, left));
}

export interface CacheStats {
  hits: number;
  calls: number;
}

/** Ответ целый: поток дошёл до конца, ошибки провайдера в нём нет. */
const complete = (text: string) =>
  (text.includes('data: [DONE]') || /^\s*\{/.test(text)) &&
  (text.includes('"choices"') || /"text":\s*"/.test(text)) &&
  !/"error":\s*[{"]/.test(text) &&
  !/"finish_reason":\s*"error"/.test(text);

/**
 * Кэш ответов модели поверх `fetch`: отпечаток — адрес и тело запроса целиком (модель, промпт, вход,
 * инструменты). Хранится только целый удачный ответ, цена в нём обнулена: повтор ничего не стоит.
 */
export function cachedModelFetch(options: {
  dir: string;
  stats: CacheStats;
  fresh?: boolean;
  inner?: typeof fetch;
}): typeof fetch {
  const inner = options.inner ?? globalThis.fetch;
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (
      !/\/(chat\/completions|audio\/transcriptions)$/.test(url) ||
      typeof init?.body !== 'string'
    ) {
      return inner(input, init);
    }
    const key = createHash('sha256').update(`${url}\n${init.body}`).digest('hex');
    const file = join(options.dir, `${key}.json`);
    if (!options.fresh && existsSync(file)) {
      const { type, text } = JSON.parse(readFileSync(file, 'utf8')) as {
        type: string;
        text: string;
      };
      options.stats.hits += 1;
      return new Response(text, { headers: { 'content-type': type } });
    }
    options.stats.calls += 1;
    const response = await inner(input, init);
    if (!response.ok || !response.body) return response;
    const [answer, copy] = response.body.tee();
    void new Response(copy)
      .text()
      .then((text) => {
        if (!complete(text)) return;
        mkdirSync(options.dir, { recursive: true });
        writeFileSync(
          file,
          JSON.stringify({
            type: response.headers.get('content-type') ?? 'text/event-stream',
            text: text.replace(/"cost":\s*[\d.eE+-]+/g, '"cost":0'),
          }),
        );
      })
      // Прерванный ответ в кэш не попадает.
      .catch(() => {});
    return new Response(answer, { status: response.status, headers: response.headers });
  };
}

/**
 * Примеры по очереди, не больше `concurrency` сразу. Останавливается, когда кончился предел расхода
 * или провалов больше допустимого. Результаты — в порядке примеров, только у прогнанных.
 */
export async function runCases<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  options: {
    guard: SpendGuard;
    passed: (result: R) => boolean;
    concurrency?: number;
    maxFails?: number;
  },
): Promise<R[]> {
  const { guard, passed } = options;
  const maxFails = options.maxFails ?? Math.max(1, Math.ceil(items.length * MAX_FAILED_SHARE));
  const done = new Map<number, R>();
  const running = new Set<Promise<void>>();
  let failed = 0;
  let next = 0;
  while (next < items.length && !guard.stopped) {
    // Пока цена вызова не известна, пример один.
    if (running.size >= Math.min(options.concurrency ?? 1, guard.room())) {
      await Promise.race(running);
      continue;
    }
    const index = next++;
    const task: Promise<void> = run(items[index]!)
      .then((result) => {
        done.set(index, result);
        if (!passed(result)) failed += 1;
        if (failed > maxFails) {
          guard.stopped ??= `провалов ${failed}, допустимо ${maxFails}`;
        }
      })
      .finally(() => running.delete(task));
    running.add(task);
  }
  await Promise.all(running);
  return [...done].sort(([a], [b]) => a - b).map(([, result]) => result);
}

export type EvalGateway = Pick<AIGateway, 'stream'>;

export interface EvalRun {
  dry: boolean;
  split: 'dev' | 'holdout' | 'all';
  /** `--cases` или `--failed`; `null` — все. */
  only: string[] | null;
  guard: SpendGuard;
  gateway: EvalGateway;
  value(name: string): string | undefined;
  has(name: string): boolean;
  /** Папка отчёта: `--out` или временная. */
  out: string;
  pick<T extends { id: string; split: 'dev' | 'holdout' }>(cases: readonly T[]): T[];
  each<T extends { id: string; split?: string }, R>(
    items: readonly T[],
    run: (item: T) => Promise<R>,
    passed: (result: R) => boolean,
    concurrency?: number,
  ): Promise<R[]>;
}

/** Разбор флагов, бюджет, кэш и шлюз. `null` — прогон не начат, причина напечатана. */
export async function startEval(
  name: string,
  dryGateway: EvalGateway,
  argv: readonly string[] = process.argv.slice(2),
): Promise<EvalRun | null> {
  const has = (flag: string) => argv.includes(`--${flag}`);
  const value = (flag: string) => (has(flag) ? argv[argv.indexOf(`--${flag}`) + 1] : undefined);
  const refuse = (why: string) => {
    console.error(why);
    process.exitCode = 2;
    return null;
  };
  const dry = has('dry');
  const split = value('split') ?? 'all';
  if (split !== 'dev' && split !== 'holdout' && split !== 'all') {
    return refuse(`Неизвестная часть: ${split}`);
  }
  const asked = Number(value('max-usd') ?? EVAL_BUDGET.runUsd);
  if (!(asked > 0)) return refuse('--max-usd — сумма в долларах, больше нуля.');
  const maxFails = value('max-fails') === undefined ? undefined : Number(value('max-fails'));
  if (maxFails !== undefined && !(maxFails >= 0)) return refuse('--max-fails — число провалов.');

  const lastFile = join(EVAL_CACHE_DIR, `last-${name}.json`);
  const failedIds = existsSync(lastFile)
    ? (JSON.parse(readFileSync(lastFile, 'utf8')) as string[])
    : [];
  if (has('failed') && failedIds.length === 0) return refuse('Упавших примеров нет.');
  const only = value('cases')?.split(',') ?? (has('failed') ? failedIds : null);

  const temporary = () => mkdtempSync(join(tmpdir(), `ketner-eval-${name}-`));
  const stats: CacheStats = { hits: 0, calls: 0 };
  let gateway = dryGateway;
  let limit = asked;
  let weekUsd = 0;
  if (!dry) {
    const { openRouterApiKey: apiKey, openRouterBaseUrl: baseUrl } = config;
    if (!apiKey) return refuse('Нужен OPENROUTER_API_KEY (или --dry для прогона без моделей).');
    await warnLowEvalBalance(baseUrl, apiKey);
    const spend = await evalKeySpend(baseUrl, apiKey);
    if (!spend) return refuse('Расход ключа проверок не узнать — прогон не начат.');
    limit = runLimit(asked, spend);
    weekUsd = spend.weekUsd;
    if (limit === 0) {
      return refuse(
        `Бюджет проверок кончился: за сутки $${spend.dayUsd.toFixed(4)} из $${EVAL_BUDGET.dayUsd}, за неделю $${spend.weekUsd.toFixed(4)} из $${EVAL_BUDGET.weekUsd}.`,
      );
    }
    globalThis.fetch = cachedModelFetch({
      dir: join(EVAL_CACHE_DIR, 'answers'),
      stats,
      fresh: has('fresh'),
    });
    gateway = new AIGateway({
      aiConfig: config.ai,
      // Свой бюджет у скрипта: сторож расходов сервиса не нужен.
      costGuard: null,
      usageStore: new UsageStore(join(temporary(), 'u.json')),
      useMockEngine: false,
    });
  }
  const guard = new SpendGuard(limit);
  const run: EvalRun = {
    dry,
    split,
    only,
    guard,
    gateway,
    value,
    has,
    out: value('out') ?? temporary(),
    pick: (cases) =>
      cases.filter(
        (item) => (split === 'all' || item.split === split) && (!only || only.includes(item.id)),
      ),
    async each(items, runCase, passed, concurrency = 1) {
      const bad: string[] = [];
      const results = await runCases(
        items,
        async (item) => {
          const result = await runCase(item);
          // Отложенные примеры по одному не перезапускают: на них не настраивают.
          if (!passed(result) && item.split !== 'holdout') bad.push(item.id);
          return result;
        },
        {
          guard,
          passed,
          concurrency: Math.max(1, Number(value('concurrency') ?? concurrency)),
          // Без моделей провалы ожидаемы: проверяется сам скрипт.
          maxFails: dry ? items.length : maxFails,
        },
      );
      if (dry) return results;
      mkdirSync(EVAL_CACHE_DIR, { recursive: true });
      writeFileSync(lastFile, JSON.stringify(bad));
      if (results.length < items.length) {
        console.log(`Остановлен, успели ${results.length} из ${items.length}: ${guard.stopped}.`);
      }
      console.log(
        `Вызовов модели ${stats.calls}, из кэша ${stats.hits}. Потрачено $${guard.spent.toFixed(4)}; ` +
          `за неделю $${(weekUsd + guard.spent).toFixed(4)} из $${EVAL_BUDGET.weekUsd}.`,
      );
      return results;
    },
  };
  return run;
}
