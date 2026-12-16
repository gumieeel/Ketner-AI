/**
 * Воронка «время до первой пользы» для /admin (очередь D, шаг D3): сколько новых аккаунтов дошли до
 * каждого шага и за сколько минут от регистрации. Только суммы по когорте — без id, адресов, имён и
 * текстов; медиана времени показывается, лишь когда шаг прошли не меньше MIN_GROUP аккаунтов (по
 * одному-двум аккаунтам медиана выдаёт конкретного человека).
 *
 * Когорта — аккаунты, зарегистрированные за период; шаги считаются за всё время после регистрации.
 * Администраторы не входят (их агенты — проверки и канарейка, а не путь нового человека).
 */

import type { FunnelFact } from '../builder/store.js';

export type FunnelPeriod = '7d' | '30d' | '90d';
export const FUNNEL_PERIODS: readonly FunnelPeriod[] = ['7d', '30d', '90d'];

/** Шаги по порядку; `firstValue` — веха «работающий агент»: запущен и ответил первому собеседнику. */
export type FunnelStep =
  'signedUp' | 'createdAgent' | 'ranCheck' | 'launched' | 'firstConversation' | 'firstLead';

export const FUNNEL_STEPS: readonly FunnelStep[] = [
  'signedUp',
  'createdAgent',
  'ranCheck',
  'launched',
  'firstConversation',
  'firstLead',
];

/** Меньше — медиану не показываем. */
export const MIN_GROUP = 5;
/** Цель очереди D: работающий агент быстрее 15 минут. */
export const TARGET_MINUTES = 15;

const DAY = 24 * 60 * 60 * 1000;
const PERIOD_DAYS: Record<FunnelPeriod, number> = { '7d': 7, '30d': 30, '90d': 90 };

export interface FunnelUser {
  id: string;
  createdAt: string;
}

export interface FunnelStepStats {
  step: FunnelStep;
  count: number;
  /** Медиана минут от регистрации; null — шаг без времени или прошли меньше MIN_GROUP. */
  medianMinutes: number | null;
}

export interface FunnelStats {
  period: FunnelPeriod;
  since: string;
  steps: FunnelStepStats[];
  /** Как созданы первые агенты: заготовка сферы, анализ, иначе (с нуля). */
  origin: { starter: number; analysis: number; other: number };
  /** Дошли до первого разговора не позже TARGET_MINUTES от регистрации. */
  withinTarget: number;
  targetMinutes: number;
  minGroup: number;
}

export function funnelPeriod(raw: unknown): FunnelPeriod {
  return (FUNNEL_PERIODS as readonly unknown[]).includes(raw) ? (raw as FunnelPeriod) : '30d';
}

/** Когорта периода: кто зарегистрировался не раньше `since`. */
export function funnelCohort(users: readonly FunnelUser[], period: FunnelPeriod, now: Date) {
  const since = new Date(now.getTime() - PERIOD_DAYS[period] * DAY).toISOString();
  return {
    since,
    users: users.filter((user) => {
      const at = Date.parse(user.createdAt);
      return Number.isFinite(at) && at >= Date.parse(since) && at <= now.getTime();
    }),
  };
}

function median(values: number[]): number | null {
  if (values.length < MIN_GROUP) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(value);
}

export function computeFunnel(
  cohort: readonly FunnelUser[],
  facts: readonly FunnelFact[],
  options: { period: FunnelPeriod; since: string },
): FunnelStats {
  const byOwner = new Map(facts.map((fact) => [fact.ownerId, fact]));
  const minutes: Record<FunnelStep, number[]> = {
    signedUp: [],
    createdAgent: [],
    ranCheck: [],
    launched: [],
    firstConversation: [],
    firstLead: [],
  };
  const counts: Record<FunnelStep, number> = {
    signedUp: cohort.length,
    createdAgent: 0,
    ranCheck: 0,
    launched: 0,
    firstConversation: 0,
    firstLead: 0,
  };
  const origin = { starter: 0, analysis: 0, other: 0 };
  let withinTarget = 0;

  for (const user of cohort) {
    const fact = byOwner.get(user.id);
    if (!fact) continue;
    const signedUp = Date.parse(user.createdAt);
    // Часы разных машин и старые записи: отрицательное время считаем нулём.
    const after = (at: string) => Math.max(0, (Date.parse(at) - signedUp) / 60_000);
    counts.createdAgent += 1;
    minutes.createdAgent.push(after(fact.firstSolutionAt));
    if (fact.fromStarter) origin.starter += 1;
    else if (fact.fromAnalysis) origin.analysis += 1;
    else origin.other += 1;
    if (fact.firstCheckAt) {
      counts.ranCheck += 1;
      minutes.ranCheck.push(after(fact.firstCheckAt));
    }
    if (fact.launched) counts.launched += 1;
    if (fact.firstConversationAt) {
      counts.firstConversation += 1;
      const value = after(fact.firstConversationAt);
      minutes.firstConversation.push(value);
      if (value <= TARGET_MINUTES) withinTarget += 1;
    }
    if (fact.firstLeadAt) {
      counts.firstLead += 1;
      minutes.firstLead.push(after(fact.firstLeadAt));
    }
  }

  return {
    period: options.period,
    since: options.since,
    steps: FUNNEL_STEPS.map((step) => ({
      step,
      count: counts[step],
      // Запуск без времени: его момент не хранится (только то, что версия включалась).
      medianMinutes: step === 'signedUp' || step === 'launched' ? null : median(minutes[step]),
    })),
    origin,
    withinTarget,
    targetMinutes: TARGET_MINUTES,
    minGroup: MIN_GROUP,
  };
}
