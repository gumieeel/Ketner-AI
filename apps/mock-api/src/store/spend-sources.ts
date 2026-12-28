/**
 * Расход на модели по источникам для «Состояния» в `/admin` (docs/COST_GUARD.md, раздел 6): на что
 * уходят деньги сервиса. Источник виден из записи учёта — отдельного поля в ней нет.
 */
import type { UsageRecord } from '../ai/gateway-types.js';
import { usageCostUsd } from './usage-store.js';

export const SPEND_SOURCES = [
  'guest',
  'demo',
  'analysis',
  'agents',
  'canary',
  'mail',
  'scenarios',
  'skills',
  'setup',
  'chat',
  'other',
] as const;
export type SpendSource = (typeof SPEND_SOURCES)[number];

export interface SourceSpend {
  source: SpendSource;
  usd: number;
  /** Обращения к модели; ответы из кэша и шаблоны не считаются. */
  requests: number;
}

/** Начало `conversationId` у служебных задач (каждая задаёт его сама при вызове шлюза). */
const BY_PREFIX: Readonly<Record<string, SpendSource>> = {
  discovery: 'analysis',
  mail: 'mail',
  scenario: 'scenarios',
  'scenario-build': 'scenarios',
  command: 'scenarios',
  learn: 'scenarios',
  skill: 'skills',
  followup: 'agents',
  'personal-check': 'agents',
  builder: 'setup',
  tool: 'setup',
};

type SourceRecord = Pick<UsageRecord, 'userId' | 'conversationId' | 'kind' | 'runId'>;

export function spendSourceOf(record: SourceRecord, canaryId: string | null): SpendSource {
  if (record.userId.startsWith('guest_demo_')) return 'demo';
  const known = BY_PREFIX[record.conversationId.split(':', 1)[0] ?? ''];
  if (known) return known;
  if (record.kind === 'assistant') return record.runId === canaryId ? 'canary' : 'agents';
  if (record.kind === 'assistant_test') return 'setup';
  if (record.userId.startsWith('guest_')) return 'guest';
  return record.kind === undefined || record.kind === 'chat' ? 'chat' : 'other';
}

/** Все источники в постоянном порядке, в том числе с нулём: видно, что расхода нет. */
export function spendBySource(
  records: readonly UsageRecord[],
  canaryId: string | null,
): SourceSpend[] {
  const total = new Map(SPEND_SOURCES.map((source) => [source, { usd: 0, requests: 0 }]));
  for (const record of records) {
    if (record.source && record.source !== 'provider') continue;
    const sum = total.get(spendSourceOf(record, canaryId))!;
    sum.usd += usageCostUsd(record);
    sum.requests += 1;
  }
  return SPEND_SOURCES.map((source) => {
    const { usd, requests } = total.get(source)!;
    return { source, usd: Number(usd.toFixed(6)), requests };
  });
}
