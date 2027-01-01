/**
 * Тариф аккаунта, назначенный администратором (docs/SUBSCRIPTION_PRICING_DESIGN.md, раздел 5).
 * Документ в `ketner_docs` (пространство `account_tiers`), миграции нет. Запись ждёт Postgres:
 * сбой — ошибка администратору, прежний тариф остаётся; после перезапуска тарифы читаются из базы.
 *
 * Пилот (очередь L, docs/PILOTS.md) — тариф с датой окончания `endsAt` (`YYYY-MM-DD`): тариф действует
 * по этот день включительно (до 24:00 UTC), потом `tierOf` отвечает «без тарифа». Документ остаётся,
 * чтобы /admin показал, что пилот закончился; продлить — новая дата.
 *
 * Тариф аккаунта (`tierOf`) — тариф от администратора, а без него — тариф оплаченной подписки
 * (payments/subscriptions.ts, docs/PAYMENTS_CORE.md, раздел 5). Все проверки тарифа на сервере идут
 * через `tierOf`, поэтому подписка действует везде, где действует тариф от администратора.
 *
 * Пробный период (billing/trials.ts) — последний источник: нет ни тарифа, ни подписки — `tierOf` отвечает
 * его тарифом, пока он идёт. Где важно, платит ли аккаунт (кто оплачивает модели), — `paidTierOf`.
 */

import { fileURLToPath } from 'node:url';
import { DocStore } from '../store/doc-store.js';
import { isTierId, type TierId } from '../services/tiers.js';
import { paymentSubscriptions, type SubscriptionView } from '../payments/subscriptions.js';
import { accountTrials, type AccountTrials } from './trials.js';

export interface AccountTier {
  /** id аккаунта. */
  id: string;
  tier: TierId;
  setBy: string;
  setAt: string;
  note?: string;
  /** Последний день пилота, `YYYY-MM-DD` (UTC). Нет — тариф без срока. */
  endsAt?: string;
}

const DAY_MS = 24 * 60 * 60_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Конец пилота: начало дня после `endsAt` (UTC), мс. Неверная дата — null. */
export function pilotEndMs(endsAt: string): number | null {
  if (!DATE.test(endsAt)) return null;
  const start = Date.parse(`${endsAt}T00:00:00.000Z`);
  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== endsAt) return null;
  return start + DAY_MS;
}

/** Самая поздняя дата окончания пилота от сегодняшнего дня (UTC). */
export const PILOT_MAX_DAYS = 366;

/**
 * Проверка `endsAt` из запроса администратора: сегодня или позже, не дальше чем через год.
 * `null` и пустая строка — без срока.
 */
export function parsePilotEnd(
  value: unknown,
  now: Date,
): { ok: true; endsAt: string | null } | { ok: false } {
  if (value === undefined || value === null || value === '') return { ok: true, endsAt: null };
  if (typeof value !== 'string') return { ok: false };
  const end = pilotEndMs(value);
  if (end === null) return { ok: false };
  const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  if (end <= today || end > today + (PILOT_MAX_DAYS + 1) * DAY_MS) return { ok: false };
  return { ok: true, endsAt: value };
}

/** Тариф из оплаченной подписки (payments/subscriptions.ts). */
export interface SubscriptionTierSource {
  tierOf(userId: string): TierId | null;
  /** Подписки аккаунта для /admin (payments/subscriptions.ts `views`). */
  views?(userId: string): SubscriptionView[];
}

export class AccountTiers {
  constructor(
    readonly store: DocStore<AccountTier>,
    private readonly now: () => Date = () => new Date(),
    /** Без источника — только тарифы от администратора (как до платежей). */
    private readonly subscriptions: SubscriptionTierSource | null = null,
    /** Без источника — пробного периода нет. */
    readonly trials: AccountTrials | null = null,
  ) {}

  /** Тариф аккаунта: от администратора (пилот, исключение) сильнее подписки, она — пробного. */
  tierOf(userId: string): TierId | null {
    return this.paidTierOf(userId) ?? this.trialTierOf(userId);
  }

  /** Тариф без пробного периода: от администратора или по подписке. */
  paidTierOf(userId: string): TierId | null {
    return this.adminTierOf(userId) ?? this.subscriptionTierOf(userId);
  }

  /** Пробный период идёт и ничем не перекрыт. */
  onTrial(userId: string): boolean {
    return this.paidTierOf(userId) === null && this.trialTierOf(userId) !== null;
  }

  private trialTierOf(userId: string): TierId | null {
    return this.trials?.tierOf(userId) ?? null;
  }

  /** Откуда тариф: `admin` перекрывает подписку (/admin, «Тариф» — шаг 3 платежей). */
  tierSource(userId: string): 'admin' | 'subscription' | 'trial' | null {
    if (this.adminTierOf(userId)) return 'admin';
    if (this.subscriptionTierOf(userId)) return 'subscription';
    return this.trialTierOf(userId) ? 'trial' : null;
  }

  /** Только тариф оплаченной подписки (без тарифа от администратора). */
  subscriptionTierOf(userId: string): TierId | null {
    return this.subscriptions?.tierOf(userId) ?? null;
  }

  /** Подписки аккаунта (/admin): статус, оплачено до, льготный период, даёт ли тариф. */
  paidSubscriptions(userId: string): SubscriptionView[] {
    return this.subscriptions?.views?.(userId) ?? [];
  }

  /** Только тариф от администратора; пилот после даты окончания — null. */
  adminTierOf(userId: string): TierId | null {
    const doc = this.store.get(userId);
    if (!doc || !isTierId(doc.tier)) return null;
    return this.expired(doc) ? null : doc.tier;
  }

  /** Пилот закончился: дата окончания прошла. У тарифа без срока — никогда. */
  expired(doc: AccountTier): boolean {
    if (!doc.endsAt) return false;
    const end = pilotEndMs(doc.endsAt);
    return end === null || this.now().getTime() >= end;
  }

  /** Тарифы с датой окончания — раздел «Пилоты» в /admin и напоминания. */
  pilots(): AccountTier[] {
    return this.store
      .all()
      .filter((doc) => Boolean(doc.endsAt))
      .sort((a, b) => a.endsAt!.localeCompare(b.endsAt!) || a.id.localeCompare(b.id));
  }

  get(userId: string): AccountTier | null {
    return this.store.get(userId) ?? null;
  }

  all(): AccountTier[] {
    return this.store.all();
  }

  async set(
    userId: string,
    tier: TierId,
    setBy: string,
    note?: string,
    endsAt?: string | null,
  ): Promise<AccountTier> {
    return this.store.putDurable({
      id: userId,
      tier,
      setBy,
      setAt: this.now().toISOString(),
      ...(note ? { note } : {}),
      ...(endsAt ? { endsAt } : {}),
    });
  }

  async remove(userId: string): Promise<boolean> {
    return this.store.removeDurable(userId);
  }
}

/** Рабочее хранилище: файл на диске плюс зеркало в Postgres (см. db/sync.ts). */
export const accountTierStore = new DocStore<AccountTier>(
  'account_tiers',
  process.env.ACCOUNT_TIER_STORE_FILE ??
    fileURLToPath(new URL('../../data/account-tiers.json', import.meta.url)),
);

export const accountTiers = new AccountTiers(
  accountTierStore,
  () => new Date(),
  paymentSubscriptions,
  accountTrials,
);
