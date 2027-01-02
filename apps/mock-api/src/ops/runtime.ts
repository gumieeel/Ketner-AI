/**
 * Оповещения из продакшена: общий монитор сервера, фоновая проверка и источники замеров
 * (docs/OPS_ALERTS.md). Монитор шлёт сообщения, только когда server.ts подключил отправку
 * (`configureOpsMonitor`): в тестах и локально он лишь считает.
 */

import type { NextFunction, Request, Response } from 'express';
import type { SqlRunner } from '../code/postgres-driver.js';
import { canaryRunner } from './canary.js';
import type { ModelHealth } from './models.js';
import { OpsMonitor, type ModelSpend } from './monitor.js';

export const opsMonitor = new OpsMonitor();

export const OPS_SWEEP_MS = 5 * 60_000;
/** Остаток OpenRouter — раз в 30 минут (каждая шестая проверка). */
const BALANCE_EVERY = 6;
/** Модели у OpenRouter — раз в 6 часов. */
const MODELS_EVERY = 72;
/** Ящик не читается столько — пора вмешаться. */
const MAILBOX_SILENT_MS = 24 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;

/**
 * Считает ответы 5xx. Код ошибки берётся из тела ответа (`{error: {code}}`): закрытая
 * возможность (`feature_unavailable`) — не поломка.
 */
export function opsHttpMiddleware(monitor: OpsMonitor = opsMonitor) {
  return (_request: Request, response: Response, next: NextFunction): void => {
    const json = response.json.bind(response);
    response.json = ((body: unknown) => {
      const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
      if (typeof code === 'string') response.locals.opsErrorCode = code;
      return json(body);
    }) as Response['json'];
    response.on('finish', () => {
      if (response.statusCode < 500) return;
      const code = response.locals.opsErrorCode;
      void monitor.httpResponse(response.statusCode, typeof code === 'string' ? code : null);
    });
    next();
  };
}

/**
 * Окончательные сбои журнала доставок за последний час по видам (`delivery`, `n8n`, `booking` —
 * начало id исполнения). Повторяемые сбои (ещё будут попытки) сюда не попадают: у исполнения
 * статус `running`.
 */
export async function deliveryFailuresSince(
  sql: SqlRunner,
  since: Date,
): Promise<Record<string, number>> {
  const rows = await sql.query<{ kind: string; n: number | string }>(
    `SELECT split_part(id, ':', 1) AS kind, count(*) AS n
       FROM executions
      WHERE kind IN ('delivery', 'booking') AND status = 'failed' AND finished_at >= $1
      GROUP BY 1`,
    [since.toISOString()],
  );
  return Object.fromEntries(rows.map((row) => [row.kind, Number(row.n)]));
}

/**
 * Остаток ключа OpenRouter, $. `GET /key`: `limit_remaining` (у ключа с лимитом) — главный;
 * без лимита у ключа — `GET /credits` (остаток аккаунта). `null` — не узнать.
 */
export async function openRouterRemaining(
  baseUrl: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  if (!apiKey) return null;
  const base = baseUrl.replace(/\/$/, '');
  const get = async (path: string): Promise<Record<string, unknown> | null> => {
    try {
      const response = await fetchImpl(`${base}${path}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { data?: Record<string, unknown> };
      return body.data ?? null;
    } catch {
      return null;
    }
  };
  const key = await get('/key');
  const limitRemaining = key?.limit_remaining;
  if (typeof limitRemaining === 'number' && Number.isFinite(limitRemaining)) return limitRemaining;
  const credits = await get('/credits');
  const total = credits?.total_credits;
  const used = credits?.total_usage;
  if (typeof total === 'number' && typeof used === 'number') return total - used;
  return null;
}

export interface OpsSweepDeps {
  monitor?: OpsMonitor;
  /** SQL журнала (`null` — базы нет). */
  sql: () => SqlRunner | null;
  /** Проверка n8n: `null` — не используется. */
  n8nHealthy: () => Promise<boolean | null>;
  /** Остаток ключа сервиса (`null` — не узнать). */
  serviceKeyRemaining: () => Promise<number | null>;
  /**
   * Расход сервиса на модели за сутки UTC и аварийный общий предел (`null` — предел выключен);
   * `free` — пул аккаунтов без тарифа, если он включён.
   */
  modelSpend?: () => ModelSpend | null;
  /** Все ли модели каталога есть у OpenRouter (`null` — не узнать). */
  models?: () => Promise<ModelHealth | null>;
  /** Коды сбоев ящиков, которые не читаются с этого времени (`null` — почта выключена). */
  unreadMailboxes?: (since: string) => Promise<Array<string | null> | null>;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
}

/** Один проход фоновой проверки. `tick` — номер прохода (остаток OpenRouter — не каждый). */
export async function runOpsSweep(deps: OpsSweepDeps, tick: number): Promise<void> {
  const monitor = deps.monitor ?? opsMonitor;
  const now = (deps.now ?? Date.now)();
  const log = deps.log ?? ((message: string, error?: unknown) => console.warn(message, error));
  const step = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      log(`[ops] проверка «${name}» не удалась`, error);
    }
  };
  await step('n8n', async () => monitor.n8nProbe(await deps.n8nHealthy()));
  await step('доставки', async () => {
    const sql = deps.sql();
    await monitor.deliveryFailures(
      sql ? await deliveryFailuresSince(sql, new Date(now - 60 * 60_000)) : null,
    );
  });
  if (deps.unreadMailboxes) {
    const since = new Date(now - MAILBOX_SILENT_MS).toISOString();
    await step('почта', async () => monitor.mailboxes(await deps.unreadMailboxes!(since)));
  }
  if (deps.modelSpend) {
    await step('расход на модели', async () => monitor.modelSpend(deps.modelSpend!()));
  }
  if (tick % BALANCE_EVERY === 0) {
    await step('OpenRouter', async () => monitor.balance(await deps.serviceKeyRemaining()));
  }
  if (deps.models && tick % MODELS_EVERY === 0) {
    await step('модели', async () => monitor.models(await deps.models!()));
  }
}

let sweepTimer: NodeJS.Timeout | null = null;
let sweepDeps: OpsSweepDeps | null = null;
let lastCheckNowAt = 0;
const CHECK_NOW_EVERY_MS = 60_000;

/**
 * «Проверить сейчас» со страницы «Состояние»: один проход фоновой проверки вместе с остатком
 * OpenRouter. `not_started` — фоновой проверки нет (нет бота для оповещений); `too_soon` — чаще
 * раза в минуту.
 */
export async function checkOpsNow(
  now: () => number = Date.now,
): Promise<'checked' | 'not_started' | 'too_soon'> {
  if (!sweepDeps) return 'not_started';
  if (now() - lastCheckNowAt < CHECK_NOW_EVERY_MS) return 'too_soon';
  lastCheckNowAt = now();
  await runOpsSweep(sweepDeps, 0);
  return 'checked';
}

/** Фоновая проверка раз в 5 минут; первая — сразу. Только когда монитор шлёт оповещения. */
export function startOpsSweep(deps: OpsSweepDeps, intervalMs = OPS_SWEEP_MS): void {
  if (sweepTimer) return;
  sweepDeps = deps;
  let tick = 0;
  const run = () => {
    if (!(deps.monitor ?? opsMonitor).enabled) return;
    void runOpsSweep(deps, tick++);
  };
  run();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref();
}

let canaryTimer: NodeJS.Timeout | null = null;
export const CANARY_EVERY_MS = 30 * 60_000;

/**
 * Канарейка раз в 30 минут (docs/OPS_CANARY.md); первая — через минуту после старта. Без
 * `slug` — сигнал «не задан»; без отправки оповещений канарейка не ходит (модель не тратится).
 */
export function startCanary(
  deps: { slug: string | undefined; baseUrl: string; monitor?: OpsMonitor },
  intervalMs = CANARY_EVERY_MS,
  firstAfterMs = 60_000,
): void {
  const monitor = deps.monitor ?? opsMonitor;
  const slug = deps.slug?.trim().toLowerCase();
  if (!slug) {
    void monitor.canary(null);
    return;
  }
  if (canaryTimer) return;
  const next = canaryRunner({ baseUrl: deps.baseUrl, slug });
  const run = () => {
    if (!monitor.enabled) return;
    void next()
      .then((result) => monitor.canary(result))
      .catch((error: unknown) => console.warn('[ops] канарейка не прошла', error));
  };
  setTimeout(run, firstAfterMs).unref();
  canaryTimer = setInterval(run, intervalMs);
  canaryTimer.unref();
}

export function stopOpsSweepForTests(): void {
  if (canaryTimer) clearInterval(canaryTimer);
  canaryTimer = null;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  sweepDeps = null;
  lastCheckNowAt = 0;
}
