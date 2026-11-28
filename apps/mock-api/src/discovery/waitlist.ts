/**
 * Лист ожидания «Хочу это» (docs/ANALYSIS_V2.md, раздел 4): у возможности «скоро» человек отмечает,
 * что она ему нужна. По этим отметкам владелец решает, что делать дальше.
 *
 * Хранение — `ketner_docs`, пространство `waitlist`, `id = <capability>:<userId>` (решение владельца
 * 5): одна запись на пару «аккаунт, возможность», повторное нажатие ничего не добавляет. Миграции нет.
 * Удаление аккаунта стирает его записи (platform/account-erasure-setup.ts).
 */

import type { AccountErasure } from '../platform/account-erasure.js';
import { DocStore } from '../store/doc-store.js';
import type { CapabilityId } from './capabilities.js';

export const WAITLIST_NAMESPACE = 'waitlist';
export const WAITLIST_ERASURE_STEP = 'waitlist';

/**
 * Возможности, которые бывают «скоро» (4.2). Порядок — порядок выбора: если возможности нужно
 * несколько из списка, кнопка относится к первой.
 */
export const WAITLIST_CAPABILITIES = [
  'crm',
  'calendar_booking',
  'follow_ups',
  'messengers',
  'email',
  'auto_posting',
] as const satisfies readonly CapabilityId[];

export type WaitlistCapability = (typeof WAITLIST_CAPABILITIES)[number];

export function isWaitlistCapability(value: unknown): value is WaitlistCapability {
  return typeof value === 'string' && (WAITLIST_CAPABILITIES as readonly string[]).includes(value);
}

/** Возможность листа ожидания, которой ждёт возможность анализа; null — кнопки нет. */
export function waitlistCapabilityOf(requires: readonly string[]): WaitlistCapability | null {
  return WAITLIST_CAPABILITIES.find((id) => requires.includes(id)) ?? null;
}

export interface WaitlistDoc {
  /** `<capability>:<userId>`. */
  id: string;
  capability: WaitlistCapability;
  userId: string;
  analysisId: string | null;
  opportunityId: string | null;
  /** Отрасль из профиля анализа на момент отметки — для раздела «Спрос». */
  industry: string | null;
  createdAt: string;
}

export interface WaitlistDemand {
  capability: WaitlistCapability;
  total: number;
  last30Days: number;
  last7Days: number;
}

export interface WaitlistStore {
  readonly docs: DocStore<WaitlistDoc>;
  /** Добавить отметку; уже есть — вернуть прежнюю без изменений. */
  add(input: {
    capability: WaitlistCapability;
    userId: string;
    analysisId?: string | null;
    opportunityId?: string | null;
    industry?: string | null;
    now?: Date;
  }): Promise<{ doc: WaitlistDoc; created: boolean }>;
  remove(capability: WaitlistCapability, userId: string): Promise<boolean>;
  /** Возможности, которые отметил аккаунт. */
  wantedBy(userId: string): Set<WaitlistCapability>;
  /** Все записи аккаунта (для удаления аккаунта). */
  ofUser(userId: string): WaitlistDoc[];
  /** Сколько отметок по каждой возможности: всего, за 30 и за 7 дней. */
  demand(now?: Date): WaitlistDemand[];
  /** Последние записи, новые сначала. */
  recent(limit?: number): WaitlistDoc[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function waitlistDocId(capability: WaitlistCapability, userId: string): string {
  return `${capability}:${userId}`;
}

export function createWaitlistStore(
  docs = new DocStore<WaitlistDoc>(WAITLIST_NAMESPACE),
): WaitlistStore {
  return {
    docs,
    async add({ capability, userId, analysisId, opportunityId, industry, now = new Date() }) {
      const id = waitlistDocId(capability, userId);
      const existing = docs.get(id);
      if (existing) return { doc: existing, created: false };
      const doc: WaitlistDoc = {
        id,
        capability,
        userId,
        analysisId: analysisId ?? null,
        opportunityId: opportunityId ?? null,
        industry: industry ?? null,
        createdAt: now.toISOString(),
      };
      await docs.putDurable(doc);
      return { doc, created: true };
    },
    remove(capability, userId) {
      return docs.removeDurable(waitlistDocId(capability, userId));
    },
    wantedBy(userId) {
      return new Set(this.ofUser(userId).map((doc) => doc.capability));
    },
    ofUser(userId) {
      return docs.filter((doc) => doc.userId === userId);
    },
    demand(now = new Date()) {
      const all = docs.all();
      const since = (days: number) => now.getTime() - days * DAY_MS;
      return WAITLIST_CAPABILITIES.map((capability) => {
        const rows = all.filter((doc) => doc.capability === capability);
        const after = (days: number) =>
          rows.filter((doc) => Date.parse(doc.createdAt) >= since(days)).length;
        return { capability, total: rows.length, last30Days: after(30), last7Days: after(7) };
      });
    },
    recent(limit = 50) {
      return docs
        .all()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit);
    },
  };
}

/** Удаление аккаунта: его отметки в листе ожидания. */
export function registerWaitlistErasure(registry: AccountErasure, store: WaitlistStore): void {
  const what = 'отметки «Хочу это» (waitlist)';
  registry.register({
    name: WAITLIST_ERASURE_STEP,
    preview(userId) {
      return [{ what, count: store.ofUser(userId).length }];
    },
    async erase(userId) {
      let count = 0;
      for (const doc of store.ofUser(userId)) {
        if (await store.docs.removeDurable(doc.id)) count += 1;
      }
      return { items: [{ what, count }] };
    },
  });
}
