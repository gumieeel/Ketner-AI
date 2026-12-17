/**
 * Тариф из оплаченной подписки (docs/PAYMENTS_CORE.md, раздел 5). Подписки — в памяти процесса:
 * читаются из базы при старте (db/sync.ts) и обновляются после каждой транзакции события, как
 * тарифы от администратора. `tierOf` синхронный: его зовут на каждом обращении к агенту.
 *
 * Тариф от администратора сильнее подписки — это решает `AccountTiers.tierOf`
 * (billing/account-tiers.ts), сюда он не заходит.
 */

import { TIER_IDS, type TierId } from '../services/tiers.js';
import { paymentsMode, type PaymentsMode } from './config.js';
import {
  MemoryPaymentStore,
  type ApplyEventInput,
  type ApplyEventResult,
  type PaymentStore,
  type PaymentSubscription,
} from './store.js';

/**
 * Даёт ли подписка доступ к тарифу сейчас:
 * - `active` — да;
 * - `past_due`, `on_hold` — пока не кончился льготный период (`grace_until`);
 * - `cancelled` — до конца оплаченного периода;
 * - `pending`, `paused`, `failed`, `expired` — нет.
 * Тестовые подписки (`mode = test`) — только при `PAYMENTS=sandbox`; боевые — при любом режиме,
 * даже `off`: выключатель останавливает новые оплаты, а не отнимает оплаченное.
 */
export function grantsAccess(sub: PaymentSubscription, mode: PaymentsMode, now: Date): boolean {
  if (sub.mode === 'test' && mode !== 'sandbox') return false;
  const before = (iso: string | null) => iso !== null && now.getTime() < Date.parse(iso);
  switch (sub.status) {
    case 'active':
      return true;
    case 'past_due':
    case 'on_hold':
      return before(sub.graceUntil);
    case 'cancelled':
      return before(sub.currentPeriodEnd);
    default:
      return false;
  }
}

/** Лучший тариф среди подписок с доступом; null — ни одна не даёт доступа. */
export function bestTier(
  subs: Iterable<PaymentSubscription>,
  mode: PaymentsMode,
  now: Date,
): TierId | null {
  let best = -1;
  for (const sub of subs) {
    if (grantsAccess(sub, mode, now)) best = Math.max(best, TIER_IDS.indexOf(sub.tier));
  }
  return best >= 0 ? TIER_IDS[best]! : null;
}

/** Подписка для владельца и администратора: без id клиента у провайдера. */
export interface SubscriptionView {
  tier: TierId;
  status: PaymentSubscription['status'];
  mode: PaymentSubscription['mode'];
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  /** Даёт ли тариф сейчас (раздел 5). */
  access: boolean;
}

export interface PaymentSubscriptionsDeps {
  mode?: () => PaymentsMode;
  now?: () => Date;
}

export class PaymentSubscriptions {
  private readonly byUser = new Map<string, Map<string, PaymentSubscription>>();
  private readonly mode: () => PaymentsMode;
  private readonly now: () => Date;

  constructor(
    private store: PaymentStore = new MemoryPaymentStore(),
    deps: PaymentSubscriptionsDeps = {},
  ) {
    this.mode = deps.mode ?? (() => paymentsMode());
    this.now = deps.now ?? (() => new Date());
  }

  /** Подключить базу (db/sync.ts после миграций) и прочитать подписки. */
  async attach(store: PaymentStore): Promise<void> {
    const subs = await store.allSubscriptions();
    this.store = store;
    this.byUser.clear();
    for (const sub of subs) this.remember(sub);
  }

  get current(): PaymentStore {
    return this.store;
  }

  /** Применяет событие в базе и обновляет подписку в памяти — только после фиксации. */
  async applyEvent(input: ApplyEventInput): Promise<ApplyEventResult> {
    const result = await this.store.applyEvent(input);
    if (result.kind === 'recorded' && result.subscription) this.remember(result.subscription);
    return result;
  }

  tierOf(userId: string): TierId | null {
    const subs = this.byUser.get(userId);
    return subs ? bestTier(subs.values(), this.mode(), this.now()) : null;
  }

  subscriptionsOf(userId: string): PaymentSubscription[] {
    return [...(this.byUser.get(userId)?.values() ?? [])].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  /** Подписка по id провайдера. */
  get(subscriptionId: string): PaymentSubscription | null {
    for (const subs of this.byUser.values()) {
      const sub = subs.get(subscriptionId);
      if (sub) return sub;
    }
    return null;
  }

  /** Аккаунт по клиенту провайдера: у этого клиента уже есть подписка (раздел 8). */
  userOfCustomer(customerId: string): string | null {
    for (const sub of this.all()) if (sub.customerId === customerId) return sub.userId;
    return null;
  }

  /** Подписки аккаунта, которые сейчас дают доступ к тарифу. */
  withAccess(userId: string): PaymentSubscription[] {
    const mode = this.mode();
    const now = this.now();
    return this.subscriptionsOf(userId).filter((sub) => grantsAccess(sub, mode, now));
  }

  /** Подписки аккаунта для «Тарифа» и /admin, новые сверху. */
  views(userId: string): SubscriptionView[] {
    const access = new Set(this.withAccess(userId).map((sub) => sub.id));
    return this.subscriptionsOf(userId).map((sub) => ({
      tier: sub.tier,
      status: sub.status,
      mode: sub.mode,
      currentPeriodEnd: sub.currentPeriodEnd,
      graceUntil: sub.graceUntil,
      access: access.has(sub.id),
    }));
  }

  /** Все подписки в памяти — обход льготных периодов и «Состояние». */
  all(): PaymentSubscription[] {
    return [...this.byUser.values()].flatMap((subs) => [...subs.values()]);
  }

  /** Удаление аккаунта: подписки аккаунта больше не дают тариф (строки удаляет шаг очистки). */
  forget(userId: string): void {
    this.byUser.delete(userId);
  }

  private remember(sub: PaymentSubscription): void {
    // Подписка могла перейти к другому аккаунту только в базе (вручную) — убираем старую запись.
    for (const [userId, subs] of this.byUser) {
      if (userId !== sub.userId && subs.delete(sub.id) && subs.size === 0) {
        this.byUser.delete(userId);
      }
    }
    const subs = this.byUser.get(sub.userId) ?? new Map<string, PaymentSubscription>();
    subs.set(sub.id, sub);
    this.byUser.set(sub.userId, subs);
  }
}

/** Подписки процесса: память до подключения базы (db/sync.ts). */
export const paymentSubscriptions = new PaymentSubscriptions();
