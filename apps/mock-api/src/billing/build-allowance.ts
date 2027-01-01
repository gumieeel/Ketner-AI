/**
 * Бесплатный лимит на создание и проверку (docs/SUBSCRIPTION_PRICING_DESIGN.md, раздел 4; решения
 * владельца 15.11.2026). Оплачивает черновики, прогоны проверки, пробу бота, платные анализы, чат
 * владельца со своим помощником и запуски своего инструмента. Купленный баланс не используется.
 *
 * - До шага — резерв потолка шага сразу на всех счётчиках (месяц аккаунта; без тарифа ещё сутки
 *   аккаунта и сутки сервиса). Не хватает хотя бы одного — шаг не начинается.
 * - После шага — расчёт по факту: счётчики уменьшаются на неистраченную часть потолка.
 * - Перезапуск посреди шага оставляет резерв по потолку: перерасхода нет (раздел 4.1).
 */

import {
  NO_TIER_BUILD_ALLOWANCE,
  TIER_ANALYSIS_BUDGET_SHARE,
  TRIAL_ANALYSIS_BUDGET_USD,
  tierById,
  type TierId,
} from '../services/tiers.js';
import { MemoryCounterStore, type CounterLimit, type CounterStore } from './cost-counters.js';
import {
  runStructuredTask,
  type StructuredTaskInput,
  type StructuredTaskResult,
} from '../discovery/run-task.js';

/** Суточный бюджет сервиса на бесплатное создание для аккаунтов без тарифа (решение 15.11.2026). */
export const SERVICE_FREE_BUILD_DAILY_USD = 3;

/** Внутренние кредиты в доллары себестоимости: 1 кредит = $0.001. */
const usd = (credits: number): number => credits / 1000;

/**
 * `analyses` — месячный счётчик анализов по тарифу (ANALYSIS_V2 5.5): отдельно от лимита на создание
 * и проверку, не больше доли цены тарифа (TIER_ANALYSIS_BUDGET_SHARE).
 */
export type AllowanceScope = 'month' | 'day' | 'service' | 'analyses';

export interface AllowanceTicket {
  userId: string;
  keys: string[];
  capUsd: number;
}

export type AllowanceReservation =
  | { ok: true; ticket: AllowanceTicket }
  | { ok: false; code: 'build_allowance_exhausted'; scope: AllowanceScope; resetsAt: string }
  | { ok: false; code: 'allowance_unavailable' };

export interface AllowanceStatus {
  tier: TierId | null;
  month: { spentCredits: number; limitCredits: number; resetsAt: string };
  day: { spentCredits: number; limitCredits: number; resetsAt: string } | null;
}

export interface BuildAllowanceDeps {
  counters: () => CounterStore;
  /** Тариф аккаунта (P3); до P3 — у всех «без тарифа». */
  tierOf?: (userId: string) => TierId | null;
  /**
   * Тариф — пробный период (billing/trials.ts): модели платит сервис, поэтому создание и проверка — в
   * пределах бесплатного лимита, а анализы — до `TRIAL_ANALYSIS_BUDGET_USD`.
   */
  onTrial?: (userId: string) => boolean;
  now?: () => Date;
  log?: (message: string, error: unknown) => void;
  /**
   * Сигнал администратору: бюджет сервиса на бесплатное создание за сутки прошёл 80%. Не чаще раза
   * в сутки (отметка в счётчиках переживает перезапуск).
   */
  onServiceBudgetHigh?: (status: ServiceBudgetStatus) => void | Promise<void>;
}

/** Бюджет сервиса на бесплатное создание за текущие сутки UTC. */
export interface ServiceBudgetStatus {
  day: string;
  spentUsd: number;
  limitUsd: number;
  /** Доля потраченного, 0–1. */
  share: number;
  resetsAt: string;
}

/** Порог сигнала администратору: доля суточного бюджета сервиса. */
export const SERVICE_BUDGET_ALERT_SHARE = 0.8;

const monthOf = (date: Date) => date.toISOString().slice(0, 7);
const dayOf = (date: Date) => date.toISOString().slice(0, 10);
const nextMonth = (date: Date) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString();
const nextDay = (date: Date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1),
  ).toISOString();

export class BuildAllowance {
  constructor(private readonly deps: BuildAllowanceDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Счётчики аккаунта с лимитами на текущий момент. */
  private limits(userId: string, at: Date): Array<CounterLimit & { scope: AllowanceScope }> {
    const tier = this.onServiceMoney(userId) ? null : this.tierOf(userId);
    const month = {
      scope: 'month' as const,
      key: `acct:${userId}:${monthOf(at)}`,
      limitUsd: usd(
        tier ? tierById(tier).buildAllowanceCredits : NO_TIER_BUILD_ALLOWANCE.monthlyCredits,
      ),
    };
    if (tier) return [month];
    return [
      month,
      {
        scope: 'day',
        key: `acct-day:${userId}:${dayOf(at)}`,
        limitUsd: usd(NO_TIER_BUILD_ALLOWANCE.dailyCredits),
      },
      { scope: 'service', key: `service-day:${dayOf(at)}`, limitUsd: SERVICE_FREE_BUILD_DAILY_USD },
    ];
  }

  /** Создание и проверку платит сервис: тарифа нет или идёт пробный период. */
  onServiceMoney(userId: string): boolean {
    return this.tierOf(userId) === null || (this.deps.onTrial?.(userId) ?? false);
  }

  /** Тариф аккаунта (P3): без тарифа — null. */
  tierOf(userId: string): TierId | null {
    return this.deps.tierOf?.(userId) ?? null;
  }

  /** Месячный счётчик анализов по тарифу; без тарифа — null. */
  private analysisLimit(
    userId: string,
    at: Date,
  ): (CounterLimit & { scope: AllowanceScope }) | null {
    const tier = this.tierOf(userId);
    if (!tier) return null;
    return {
      scope: 'analyses',
      key: `analyses:${userId}:${monthOf(at)}`,
      limitUsd: this.deps.onTrial?.(userId)
        ? TRIAL_ANALYSIS_BUDGET_USD
        : Math.round(tierById(tier).priceUsd * TIER_ANALYSIS_BUDGET_SHARE * 1e6) / 1e6,
    };
  }

  /**
   * Резерв потолка этапа анализа или плана по тарифу — из месячного счётчика анализов, не из лимита
   * на создание. Без тарифа — отказ (так не вызывается: у такого аккаунта бесплатный анализ).
   */
  async reserveAnalysis(userId: string, capUsd: number): Promise<AllowanceReservation> {
    const at = this.now();
    const limit = this.analysisLimit(userId, at);
    if (!limit) {
      return {
        ok: false,
        code: 'build_allowance_exhausted',
        scope: 'analyses',
        resetsAt: nextMonth(at),
      };
    }
    return this.reserveOn(userId, [limit], capUsd, at);
  }

  /** Потрачено и можно на анализы по тарифу в этом месяце; без тарифа — null. */
  async analysisStatus(
    userId: string,
  ): Promise<{ spentUsd: number; limitUsd: number; resetsAt: string } | null> {
    const at = this.now();
    const limit = this.analysisLimit(userId, at);
    if (!limit) return null;
    const spent = await this.deps.counters().spent([limit.key]);
    return { spentUsd: spent[limit.key] ?? 0, limitUsd: limit.limitUsd, resetsAt: nextMonth(at) };
  }

  /** Резерв потолка шага. Отказ — с причиной и датой, когда лимит обновится. */
  async reserve(userId: string, capUsd: number): Promise<AllowanceReservation> {
    const at = this.now();
    return this.reserveOn(userId, this.limits(userId, at), capUsd, at);
  }

  private async reserveOn(
    userId: string,
    limits: Array<CounterLimit & { scope: AllowanceScope }>,
    capUsd: number,
    at: Date,
  ): Promise<AllowanceReservation> {
    const cap = Math.max(0, capUsd);
    try {
      const ok = await this.deps.counters().reserve(limits, cap);
      if (ok) {
        if (limits.some((l) => l.scope === 'service')) await this.checkServiceBudget(at);
        return { ok: true, ticket: { userId, keys: limits.map((l) => l.key), capUsd: cap } };
      }
      // Какой лимит не пустил: первый по порядку, где не хватает.
      const spent = await this.deps.counters().spent(limits.map((l) => l.key));
      const blocking =
        limits.find((l) => (spent[l.key] ?? 0) + cap > l.limitUsd + 1e-9) ?? limits[0]!;
      return {
        ok: false,
        code: 'build_allowance_exhausted',
        scope: blocking.scope,
        resetsAt:
          blocking.scope === 'month' || blocking.scope === 'analyses' ? nextMonth(at) : nextDay(at),
      };
    } catch (error) {
      this.deps.log?.('[allowance] резерв не записан', error);
      return { ok: false, code: 'allowance_unavailable' };
    }
  }

  /**
   * Расчёт по факту: счётчики получают фактическую стоимость вместо потолка, но не больше потолка —
   * как и списание с баланса раньше: обещанный до шага потолок не превышается, разницу сверх него
   * (редкий повтор при неверном JSON) несёт сервис, а учёт пишет полную себестоимость. Поэтому
   * счётчик никогда не выходит за лимит. Сбой — в лог, резерв остаётся по потолку.
   */
  async settle(ticket: AllowanceTicket, actualUsd: number): Promise<void> {
    const counted = Math.min(Math.max(0, actualUsd), ticket.capUsd);
    const delta = Math.round((counted - ticket.capUsd) * 1e6) / 1e6;
    if (delta === 0) return;
    try {
      await this.deps.counters().adjust(ticket.keys, delta);
    } catch (error) {
      this.deps.log?.('[allowance] расчёт по факту не записан, резерв остался по потолку', error);
    }
  }

  /**
   * Квитанция резерва, сделанного в момент `at` (запуск инструмента выполняется позже, возможно,
   * после перезапуска): те же счётчики, что выбрал `reserve` тогда.
   */
  ticketAt(userId: string, capUsd: number, at: Date): AllowanceTicket {
    return {
      userId,
      keys: this.limits(userId, at).map((limit) => limit.key),
      capUsd: Math.max(0, capUsd),
    };
  }

  /** Бюджет сервиса на бесплатное создание сегодня (карточка администратора). */
  async serviceStatus(): Promise<ServiceBudgetStatus> {
    const at = this.now();
    const key = `service-day:${dayOf(at)}`;
    const spentUsd = (await this.deps.counters().spent([key]))[key] ?? 0;
    return {
      day: dayOf(at),
      spentUsd,
      limitUsd: SERVICE_FREE_BUILD_DAILY_USD,
      share: spentUsd / SERVICE_FREE_BUILD_DAILY_USD,
      resetsAt: nextDay(at),
    };
  }

  /** После резерва без тарифа: бюджет сервиса прошёл 80% — один сигнал в сутки. Сбой — в лог. */
  private async checkServiceBudget(at: Date): Promise<void> {
    if (!this.deps.onServiceBudgetHigh) return;
    try {
      const status = await this.serviceStatus();
      if (status.share < SERVICE_BUDGET_ALERT_SHARE) return;
      if (!(await this.deps.counters().claim(`service-day-alert:${dayOf(at)}`))) return;
      await this.deps.onServiceBudgetHigh(status);
    } catch (error) {
      this.deps.log?.('[allowance] сигнал о бюджете сервиса не отправлен', error);
    }
  }

  /** Сколько потрачено и сколько можно (для кабинета). */
  async status(userId: string): Promise<AllowanceStatus> {
    const at = this.now();
    const limits = this.limits(userId, at);
    const spent = await this.deps.counters().spent(limits.map((l) => l.key));
    const credits = (value: number) => Math.round(value * 1000);
    const month = limits[0]!;
    const day = limits.find((l) => l.scope === 'day');
    return {
      tier: this.deps.tierOf?.(userId) ?? null,
      month: {
        spentCredits: credits(spent[month.key] ?? 0),
        limitCredits: credits(month.limitUsd),
        resetsAt: nextMonth(at),
      },
      day: day
        ? {
            spentCredits: credits(spent[day.key] ?? 0),
            limitCredits: credits(day.limitUsd),
            resetsAt: nextDay(at),
          }
        : null,
    };
  }
}

/** Текст отказа для клиента (402 / 503). */
export function allowanceRefusal(
  language: 'ru' | 'en',
  refusal: Exclude<AllowanceReservation, { ok: true }>,
): { status: number; code: string; message: string; details?: Record<string, unknown> } {
  if (refusal.code === 'allowance_unavailable') {
    return {
      status: 503,
      code: 'allowance_unavailable',
      message:
        language === 'en'
          ? 'Free building is temporarily unavailable. Try again in a minute.'
          : 'Бесплатное создание и проверка временно недоступны. Попробуйте через минуту.',
    };
  }
  const date = new Date(refusal.resetsAt);
  const when = new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'ru-RU', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(date);
  if (refusal.scope === 'analyses') {
    return {
      status: 402,
      code: 'tier_analyses_exhausted',
      message:
        language === 'en'
          ? 'Analyses included in your plan are used up for this month; they renew on the 1st.'
          : 'На этот месяц анализы по тарифу закончились, обновятся 1-го.',
      details: { scope: refusal.scope, resetsAt: refusal.resetsAt },
    };
  }
  // Тексты для клиента без сумм в кредитах (задача 0b): месяц — «обновится 1-го», сутки — завтра.
  const message =
    language === 'en'
      ? refusal.scope === 'service'
        ? `Free building is used up for today across the service. It renews on ${when}.`
        : refusal.scope === 'month'
          ? "This month's free allowance is used up; it renews on the 1st."
          : "Today's free allowance is used up; it renews tomorrow."
      : refusal.scope === 'service'
        ? `Бесплатное создание на сегодня закончилось у всего сервиса. Оно обновится ${when}.`
        : refusal.scope === 'month'
          ? 'Бесплатный лимит на этот месяц исчерпан, обновится 1-го.'
          : 'Бесплатный лимит на сегодня исчерпан, обновится завтра.';
  return {
    status: 402,
    code: 'build_allowance_exhausted',
    message,
    details: { scope: refusal.scope, resetsAt: refusal.resetsAt },
  };
}

/**
 * Лимит поверх хранилищ платформы: в Postgres — общие счётчики, без базы — в памяти. Хранилища не
 * готовы (база ожидается, но не подключена) — резерв не проходит: `allowance_unavailable`.
 */
export function allowanceOver(
  stores: () => { counters?: CounterStore } | null,
  options: Omit<BuildAllowanceDeps, 'counters'> = {},
): BuildAllowance {
  const fallback = new MemoryCounterStore();
  return new BuildAllowance({
    log: (message, error) => console.error(message, error),
    ...options,
    counters: () => {
      const ready = stores();
      if (!ready) throw new Error('хранилища платформы не готовы');
      return ready.counters ?? fallback;
    },
  });
}

/**
 * Одна служебная задача за счёт бесплатного лимита: резерв потолка, вызов без списания баланса,
 * расчёт по факту. Лимит исчерпан — неудачный результат с кодом отказа, модель не вызывается.
 */
export async function runAllowanceTask<T>(
  allowance: BuildAllowance,
  input: StructuredTaskInput<T>,
  /** `analyses` — этап анализа или плана по тарифу: месячный счётчик анализов (ANALYSIS_V2 5.5). */
  counter: 'build' | 'analyses' = 'build',
): Promise<StructuredTaskResult<T>> {
  const reservation =
    counter === 'analyses'
      ? await allowance.reserveAnalysis(input.caller.userId, input.policy.capUsd)
      : await allowance.reserve(input.caller.userId, input.policy.capUsd);
  if (!reservation.ok) {
    const refusal = allowanceRefusal(input.language, reservation);
    return {
      ok: false,
      code: refusal.code,
      message: refusal.message,
      attempts: [],
      costUsd: 0,
      creditsUsd: 0,
    };
  }
  let costUsd = input.policy.capUsd;
  try {
    const result = await runStructuredTask({ ...input, funding: 'allowance' });
    costUsd = result.costUsd;
    return result;
  } finally {
    await allowance.settle(reservation.ticket, costUsd);
  }
}

/**
 * Лимит без ограничений — только для замеров (scripts/benchmark-discovery.ts): там платные анализы
 * запускаются десятками подряд, и бесплатный лимит одного аккаунта не должен их останавливать.
 */
export function unlimitedAllowance(): BuildAllowance {
  const unlimited: CounterStore = {
    reserve: async () => true,
    adjust: async () => undefined,
    spent: async (keys) => Object.fromEntries(keys.map((key) => [key, 0])),
    claim: async () => false,
    release: async () => undefined,
    purge: async () => 0,
  };
  return new BuildAllowance({ counters: () => unlimited });
}

/** Текст сигнала администратору о бюджете сервиса на бесплатное создание. */
export function budgetAlertText(status: ServiceBudgetStatus): string {
  const spent = status.spentUsd.toFixed(2);
  const share = Math.round(status.share * 100);
  return (
    `⚠️ Бесплатное создание: за сутки ${status.day} потрачено ${spent} $ из ${status.limitUsd} $ ` +
    `(${share}%). Когда бюджет кончится, аккаунты без тарифа не смогут создавать и проверять ` +
    'решения до 00:00 UTC.'
  );
}
