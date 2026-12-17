/**
 * Хранилище подписок, журнала вебхуков и выданных ссылок на оплату (миграция 0025,
 * docs/PAYMENTS_CORE.md, разделы 4–5). Postgres — на сервере, память — в тестах и без базы.
 *
 * Событие применяется одной транзакцией: запись в журнал по id события (повтор — `duplicate`, без
 * эффекта), затем подписка — только если событие не старше уже применённого (`stale`). Ошибка —
 * откат всего: провайдер повторит вебхук, событие не потеряется и не применится дважды.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { SqlTransaction } from '../google/delivery-journal.js';
import { isTierId, type TierId } from '../services/tiers.js';
import type { ProviderMode } from './config.js';

export const SUBSCRIPTION_STATUSES = [
  'pending',
  'active',
  'past_due',
  'on_hold',
  'paused',
  'cancelled',
  'failed',
  'expired',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export function isSubscriptionStatus(value: unknown): value is SubscriptionStatus {
  return typeof value === 'string' && (SUBSCRIPTION_STATUSES as readonly string[]).includes(value);
}

export type PaymentProviderName = 'dodo';

export interface PaymentSubscription {
  id: string;
  provider: PaymentProviderName;
  mode: ProviderMode;
  userId: string;
  customerId: string;
  tier: TierId;
  status: SubscriptionStatus;
  /** До какого момента оплачено, ISO. */
  currentPeriodEnd: string | null;
  /** Конец льготного периода, ISO; null — платежи в порядке. */
  graceUntil: string | null;
  /** Время последнего применённого события, ISO. */
  lastEventAt: string;
  createdAt: string;
  updatedAt: string;
}

/** Состояние подписки из события: что записать. id, провайдер и режим — из события. */
export interface SubscriptionState {
  userId: string;
  customerId: string;
  tier: TierId;
  status: SubscriptionStatus;
  currentPeriodEnd: string | null;
  graceUntil: string | null;
}

export type EventOutcome = 'applied' | 'stale' | 'ignored' | 'unmatched';

/**
 * Поля `summary` в журнале — только эти (раздел 4: без почты, имени, адреса и данных карты).
 * Остальное хранилище отбрасывает, даже если адаптер передал.
 */
export const EVENT_SUMMARY_KEYS = [
  'status',
  'tier',
  'productId',
  'currentPeriodEnd',
  'graceUntil',
  'chargeType',
] as const;
export type EventSummaryKey = (typeof EVENT_SUMMARY_KEYS)[number];
export type EventSummary = Partial<Record<EventSummaryKey, string | null>>;

export interface PaymentEventRecord {
  /** id события у провайдера (`webhook-id`) — ключ идемпотентности. */
  id: string;
  provider: PaymentProviderName;
  mode: ProviderMode;
  type: string;
  occurredAt: string;
  subscriptionId: string | null;
  summary: EventSummary;
}

export interface ApplyEventInput {
  event: PaymentEventRecord;
  /** Состояние подписки; null — событие без подписки или не сопоставлено с аккаунтом. */
  subscription: SubscriptionState | null;
  /** Исход для события без состояния подписки. */
  outcome?: 'ignored' | 'unmatched';
}

export type ApplyEventResult =
  /** Событие с этим id уже было: ничего не изменилось. */
  | { kind: 'duplicate' }
  /** Записано в журнал; `subscription` — подписка после события (при `stale` — прежняя). */
  | { kind: 'recorded'; outcome: EventOutcome; subscription: PaymentSubscription | null };

export interface PaymentCheckout {
  sessionId: string;
  provider: PaymentProviderName;
  mode: ProviderMode;
  userId: string;
  tier: TierId;
  createdAt: string;
}

export interface PaymentStore {
  /** Запись переживает перезапуск (Postgres). Вебхук без этого отвечает 503 — провайдер повторит. */
  readonly durable: boolean;
  applyEvent(input: ApplyEventInput): Promise<ApplyEventResult>;
  /** Все подписки — для тарифов в памяти процесса при старте. */
  allSubscriptions(): Promise<PaymentSubscription[]>;
  subscriptionsOf(userId: string): Promise<PaymentSubscription[]>;
  addCheckout(checkout: Omit<PaymentCheckout, 'createdAt'>): Promise<PaymentCheckout>;
  /** Ссылок на оплату у аккаунта с момента `since` — предел частоты (шаг 2). */
  checkoutsSince(userId: string, since: string): Promise<number>;
  checkout(sessionId: string): Promise<PaymentCheckout | null>;
  /** Удаляет журнал событий старше `before` (срок хранения, config.ts). */
  purgeEventsBefore(before: string): Promise<number>;
  /** Удаление аккаунта: подписки и ссылки удаляются, у событий стирается `user_id`. */
  eraseUser(userId: string): Promise<ErasureCounts>;
  countForUser(userId: string): Promise<ErasureCounts>;
}

export interface ErasureCounts {
  subscriptions: number;
  checkouts: number;
  /** Событий аккаунта: при удалении у них стирается `user_id`, сами строки остаются. */
  events: number;
}

/** Только разрешённые поля, только строки (или null) не длиннее 64 символов. */
export function cleanSummary(summary: EventSummary): EventSummary {
  const clean: EventSummary = {};
  for (const key of EVENT_SUMMARY_KEYS) {
    const value = (summary as Record<string, unknown>)[key];
    if (value === null) clean[key] = null;
    else if (typeof value === 'string') clean[key] = value.slice(0, 64);
  }
  return clean;
}

function assertEvent(input: ApplyEventInput): void {
  if (input.subscription && !input.event.subscriptionId) {
    throw new Error('состояние подписки без id подписки в событии');
  }
  if (input.subscription && input.outcome) {
    throw new Error('исход задаётся только для события без состояния подписки');
  }
}

const later = (a: string, b: string) => Date.parse(a) > Date.parse(b);

export class MemoryPaymentStore implements PaymentStore {
  /** Память не переживает перезапуск; `durable: true` — только в тестах маршрутов. */
  readonly durable: boolean;
  readonly subscriptions = new Map<string, PaymentSubscription>();
  readonly events = new Map<
    string,
    PaymentEventRecord & { userId: string | null; outcome: EventOutcome; receivedAt: string }
  >();
  readonly checkouts = new Map<string, PaymentCheckout>();
  /** Для теста отката: бросить ошибку после записи события, до подписки. */
  failAfterEvent = false;

  constructor(
    private readonly now: () => Date = () => new Date(),
    options: { durable?: boolean } = {},
  ) {
    this.durable = options.durable ?? false;
  }

  async applyEvent(input: ApplyEventInput): Promise<ApplyEventResult> {
    assertEvent(input);
    const { event, subscription: state } = input;
    if (this.events.has(event.id)) return { kind: 'duplicate' };
    const at = this.now().toISOString();
    const existing = event.subscriptionId ? this.subscriptions.get(event.subscriptionId) : null;
    let outcome: EventOutcome = input.outcome ?? 'ignored';
    let result: PaymentSubscription | null = existing ?? null;
    if (state) {
      if (existing && later(existing.lastEventAt, event.occurredAt)) {
        outcome = 'stale';
      } else {
        outcome = 'applied';
        result = {
          id: event.subscriptionId!,
          provider: existing?.provider ?? event.provider,
          mode: existing?.mode ?? event.mode,
          userId: existing?.userId ?? state.userId,
          customerId: state.customerId,
          tier: state.tier,
          status: state.status,
          currentPeriodEnd: state.currentPeriodEnd,
          graceUntil: state.graceUntil,
          lastEventAt: event.occurredAt,
          createdAt: existing?.createdAt ?? at,
          updatedAt: at,
        };
      }
    }
    if (this.failAfterEvent) throw new Error('сбой базы (тест)');
    this.events.set(event.id, {
      ...event,
      summary: cleanSummary(event.summary),
      userId: result?.userId ?? state?.userId ?? null,
      outcome,
      receivedAt: at,
    });
    if (outcome === 'applied' && result) this.subscriptions.set(result.id, result);
    return { kind: 'recorded', outcome, subscription: result };
  }

  async allSubscriptions(): Promise<PaymentSubscription[]> {
    return [...this.subscriptions.values()];
  }

  async subscriptionsOf(userId: string): Promise<PaymentSubscription[]> {
    return [...this.subscriptions.values()].filter((sub) => sub.userId === userId);
  }

  async addCheckout(checkout: Omit<PaymentCheckout, 'createdAt'>): Promise<PaymentCheckout> {
    if (this.checkouts.has(checkout.sessionId)) throw new Error('ссылка на оплату уже записана');
    const row = { ...checkout, createdAt: this.now().toISOString() };
    this.checkouts.set(row.sessionId, row);
    return row;
  }

  async checkoutsSince(userId: string, since: string): Promise<number> {
    return [...this.checkouts.values()].filter(
      (row) => row.userId === userId && !later(since, row.createdAt),
    ).length;
  }

  async checkout(sessionId: string): Promise<PaymentCheckout | null> {
    return this.checkouts.get(sessionId) ?? null;
  }

  async purgeEventsBefore(before: string): Promise<number> {
    let removed = 0;
    for (const [id, row] of this.events) {
      if (later(before, row.receivedAt)) {
        this.events.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async eraseUser(userId: string): Promise<ErasureCounts> {
    const counts = await this.countForUser(userId);
    for (const [id, row] of this.subscriptions)
      if (row.userId === userId) this.subscriptions.delete(id);
    for (const [id, row] of this.checkouts) if (row.userId === userId) this.checkouts.delete(id);
    for (const row of this.events.values()) if (row.userId === userId) row.userId = null;
    return counts;
  }

  async countForUser(userId: string): Promise<ErasureCounts> {
    const count = <T extends { userId: string | null }>(rows: Iterable<T>) =>
      [...rows].filter((row) => row.userId === userId).length;
    return {
      subscriptions: count(this.subscriptions.values()),
      checkouts: count(this.checkouts.values()),
      events: count(this.events.values()),
    };
  }
}

type Row = Record<string, unknown>;

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

function subscriptionFromRow(row: Row): PaymentSubscription | null {
  const tier = row.tier;
  const status = row.status;
  const mode = row.mode;
  if (!isTierId(tier) || !isSubscriptionStatus(status) || (mode !== 'test' && mode !== 'live')) {
    return null;
  }
  return {
    id: String(row.id),
    provider: 'dodo',
    mode,
    userId: String(row.user_id),
    customerId: String(row.customer_id),
    tier,
    status,
    currentPeriodEnd: iso(row.current_period_end),
    graceUntil: iso(row.grace_until),
    lastEventAt: iso(row.last_event_at)!,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

function checkoutFromRow(row: Row): PaymentCheckout | null {
  const tier = row.tier;
  const mode = row.mode;
  if (!isTierId(tier) || (mode !== 'test' && mode !== 'live')) return null;
  return {
    sessionId: String(row.session_id),
    provider: 'dodo',
    mode,
    userId: String(row.user_id),
    tier,
    createdAt: iso(row.created_at)!,
  };
}

const SUBSCRIPTION_COLUMNS = `id, provider, mode, user_id, customer_id, tier, status, current_period_end,
  grace_until, last_event_at, created_at, updated_at`;

/** Счётчики данных аккаунта; та же выборка — в шаге удаления аккаунта (payments/erasure.ts). */
export async function countPaymentRows(sql: SqlRunner, userId: string): Promise<ErasureCounts> {
  const [row] = await sql.query<{ subscriptions: number; checkouts: number; events: number }>(
    `SELECT (SELECT count(*)::int FROM payment_subscriptions WHERE user_id = $1) AS subscriptions,
            (SELECT count(*)::int FROM payment_checkouts WHERE user_id = $1) AS checkouts,
            (SELECT count(*)::int FROM payment_events WHERE user_id = $1) AS events`,
    [userId],
  );
  return {
    subscriptions: Number(row?.subscriptions ?? 0),
    checkouts: Number(row?.checkouts ?? 0),
    events: Number(row?.events ?? 0),
  };
}

/** Удаление аккаунта одним запросом (без транзакции: каждая часть сама по себе безопасна). */
export async function erasePaymentRows(sql: SqlRunner, userId: string): Promise<ErasureCounts> {
  const [row] = await sql.query<{ subscriptions: number; checkouts: number; events: number }>(
    `WITH s AS (DELETE FROM payment_subscriptions WHERE user_id = $1 RETURNING 1),
          c AS (DELETE FROM payment_checkouts WHERE user_id = $1 RETURNING 1),
          e AS (UPDATE payment_events SET user_id = NULL WHERE user_id = $1 RETURNING 1)
     SELECT (SELECT count(*)::int FROM s) AS subscriptions,
            (SELECT count(*)::int FROM c) AS checkouts,
            (SELECT count(*)::int FROM e) AS events`,
    [userId],
  );
  return {
    subscriptions: Number(row?.subscriptions ?? 0),
    checkouts: Number(row?.checkouts ?? 0),
    events: Number(row?.events ?? 0),
  };
}

export class PostgresPaymentStore implements PaymentStore {
  readonly durable = true;
  constructor(
    private readonly sql: SqlRunner,
    private readonly transaction: SqlTransaction,
  ) {}

  async applyEvent(input: ApplyEventInput): Promise<ApplyEventResult> {
    assertEvent(input);
    const { event, subscription: state } = input;
    return this.transaction(async (tx) => {
      // 1. Журнал: второе событие с этим id ждёт фиксации первого и не добавляется.
      const inserted = await tx.query(
        `INSERT INTO payment_events
           (id, provider, mode, type, occurred_at, subscription_id, user_id, outcome, summary)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6,
                 COALESCE($7, (SELECT user_id FROM payment_subscriptions WHERE id = $6)), $8, $9::text::jsonb)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          event.id,
          event.provider,
          event.mode,
          event.type,
          event.occurredAt,
          event.subscriptionId,
          state?.userId ?? null,
          state ? 'applied' : (input.outcome ?? 'ignored'),
          JSON.stringify(cleanSummary(event.summary)),
        ],
      );
      if (inserted.length === 0) return { kind: 'duplicate' } as const;
      if (!state) {
        const current = event.subscriptionId
          ? await tx.query<Row>(
              `SELECT ${SUBSCRIPTION_COLUMNS} FROM payment_subscriptions WHERE id = $1`,
              [event.subscriptionId],
            )
          : [];
        return {
          kind: 'recorded',
          outcome: input.outcome ?? 'ignored',
          subscription: current[0] ? subscriptionFromRow(current[0]) : null,
        } as const;
      }
      // 2–3. Подписка: только если событие не старше применённого. Аккаунт, провайдер и режим
      // у существующей подписки не меняются.
      const updated = await tx.query<Row>(
        `INSERT INTO payment_subscriptions
           (id, provider, mode, user_id, customer_id, tier, status, current_period_end, grace_until,
            last_event_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $10::timestamptz)
         ON CONFLICT (id) DO UPDATE SET
           customer_id = EXCLUDED.customer_id,
           tier = EXCLUDED.tier,
           status = EXCLUDED.status,
           current_period_end = EXCLUDED.current_period_end,
           grace_until = EXCLUDED.grace_until,
           last_event_at = EXCLUDED.last_event_at,
           updated_at = now()
         WHERE payment_subscriptions.last_event_at <= EXCLUDED.last_event_at
         RETURNING ${SUBSCRIPTION_COLUMNS}`,
        [
          event.subscriptionId,
          event.provider,
          event.mode,
          state.userId,
          state.customerId,
          state.tier,
          state.status,
          state.currentPeriodEnd,
          state.graceUntil,
          event.occurredAt,
        ],
      );
      if (updated[0]) {
        const subscription = subscriptionFromRow(updated[0]);
        // Журнал — аккаунт подписки (у существующей он мог отличаться от метаданных события).
        if (subscription && subscription.userId !== state.userId) {
          await tx.query('UPDATE payment_events SET user_id = $2 WHERE id = $1', [
            event.id,
            subscription.userId,
          ]);
        }
        return { kind: 'recorded', outcome: 'applied', subscription } as const;
      }
      const [current] = await tx.query<Row>(
        `SELECT ${SUBSCRIPTION_COLUMNS} FROM payment_subscriptions WHERE id = $1`,
        [event.subscriptionId],
      );
      const subscription = current ? subscriptionFromRow(current) : null;
      await tx.query(`UPDATE payment_events SET outcome = 'stale', user_id = $2 WHERE id = $1`, [
        event.id,
        subscription?.userId ?? state.userId,
      ]);
      return { kind: 'recorded', outcome: 'stale', subscription } as const;
    });
  }

  async allSubscriptions(): Promise<PaymentSubscription[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM payment_subscriptions`,
    );
    return rows.map(subscriptionFromRow).filter((sub) => sub !== null);
  }

  async subscriptionsOf(userId: string): Promise<PaymentSubscription[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM payment_subscriptions WHERE user_id = $1`,
      [userId],
    );
    return rows.map(subscriptionFromRow).filter((sub) => sub !== null);
  }

  async addCheckout(checkout: Omit<PaymentCheckout, 'createdAt'>): Promise<PaymentCheckout> {
    const [row] = await this.sql.query<Row>(
      `INSERT INTO payment_checkouts (session_id, provider, mode, user_id, tier)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING session_id, provider, mode, user_id, tier, created_at`,
      [checkout.sessionId, checkout.provider, checkout.mode, checkout.userId, checkout.tier],
    );
    return checkoutFromRow(row!)!;
  }

  async checkoutsSince(userId: string, since: string): Promise<number> {
    const [row] = await this.sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM payment_checkouts
        WHERE user_id = $1 AND created_at >= $2::timestamptz`,
      [userId, since],
    );
    return Number(row?.n ?? 0);
  }

  async checkout(sessionId: string): Promise<PaymentCheckout | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT session_id, provider, mode, user_id, tier, created_at
         FROM payment_checkouts WHERE session_id = $1`,
      [sessionId],
    );
    return row ? checkoutFromRow(row) : null;
  }

  async purgeEventsBefore(before: string): Promise<number> {
    const rows = await this.sql.query(
      'DELETE FROM payment_events WHERE received_at < $1::timestamptz RETURNING 1',
      [before],
    );
    return rows.length;
  }

  eraseUser(userId: string): Promise<ErasureCounts> {
    return erasePaymentRows(this.sql, userId);
  }

  countForUser(userId: string): Promise<ErasureCounts> {
    return countPaymentRows(this.sql, userId);
  }
}
