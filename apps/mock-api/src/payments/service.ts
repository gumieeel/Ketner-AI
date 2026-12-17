/**
 * Оплата подписок (docs/PAYMENTS_CORE.md, разделы 5, 7, 8): ссылка на оплату, вебхук, кабинет
 * клиента, состояние подписки для владельца. Провайдер — интерфейс (payments/provider.ts); в
 * тестах — поддельный Dodo.
 *
 * Тариф даёт только вебхук с верной подписью: страница возврата ничего не решает. Событие → одна
 * транзакция хранилища (payments/store.ts); подписка в памяти обновляется после фиксации.
 *
 * Письмо владельцу (payments/emails.ts) — после фиксации события, по переходу состояния, вне пути
 * ответа: вебхук отвечает, не дожидаясь SMTP (медленная почта не задерживает ответ Dodo), сбой
 * письма на ответ не влияет. Конец льготного периода и напоминание о нём — обход раз в час
 * (payments/sweep.ts).
 */

import { isTierId, type TierId } from '../services/tiers.js';
import { providerModeOf, type PaymentsSetup } from './config.js';
import { mailAfterEvent, type PaymentMailDeps } from './emails.js';
import { ProviderError, type PaymentProvider, type ProviderEvent } from './provider.js';
import type {
  EventOutcome,
  PaymentSubscription,
  SubscriptionState,
  SubscriptionStatus,
} from './store.js';
import type { PaymentSubscriptions } from './subscriptions.js';

const DAY_MS = 24 * 60 * 60_000;
/** Не больше стольких ссылок на оплату в час на аккаунт (раздел 7). */
export const CHECKOUTS_PER_HOUR = 5;
const USER_ID = /^[A-Za-z0-9_.:@-]{1,200}$/;

/** Обращение к администратору (ops/monitor.ts `payments`). */
export type PaymentsAlert =
  | { kind: 'invalid_signature' }
  | { kind: 'not_durable' }
  | { kind: 'unmatched'; type: string }
  | { kind: 'double_access'; userId: string; count: number };

export interface PaymentServiceDeps {
  setup: () => PaymentsSetup;
  provider: () => PaymentProvider | null;
  subscriptions: PaymentSubscriptions;
  ownerEmail: (userId: string) => string | null;
  /**
   * Есть ли такой аккаунт. Событие по подписке удалённого аккаунта (Dodo пришлёт «отменена» после
   * отмены при удалении) не создаёт подписку заново: оно `ignored`. Без зависимости — есть.
   */
  userExists?: (userId: string) => boolean;
  /** Адрес возврата после оплаты (`/billing/return` нашего сайта). */
  returnUrl: () => string;
  alert?: (alert: PaymentsAlert) => Promise<void> | void;
  /** Письма владельцу (раздел 6); без них — писем нет. */
  mail?: PaymentMailDeps;
  log?: (message: string) => void;
  now?: () => number;
}

export type WebhookResult =
  | { status: 200; outcome: EventOutcome | 'duplicate' }
  | { status: 400 | 401 | 404 | 500 | 503; code: string };

export type CheckoutResult =
  | { ok: true; url: string }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 429 | 502 | 503;
      code:
        | 'payments_off'
        | 'invalid_tier'
        | 'sandbox_only'
        | 'already_subscribed'
        | 'too_many_checkouts'
        | 'checkout_in_progress'
        | 'no_email'
        | 'provider_error'
        | 'storage_unavailable';
    };

/** Подписка в ответе владельцу: без id клиента у провайдера. */
export interface SubscriptionView {
  tier: TierId;
  status: SubscriptionStatus;
  mode: 'test' | 'live';
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  access: boolean;
}

const GRACE_STATUSES: ReadonlySet<SubscriptionStatus> = new Set(['past_due', 'on_hold']);

/**
 * Льготный период (раздел 5): `past_due` / `on_hold` или неудачный платёж по уже оплаченной
 * подписке ставит срок от времени события, если его ещё нет; снова `active` — снимает.
 */
export function nextGraceUntil(
  existing: PaymentSubscription | null,
  status: SubscriptionStatus,
  paymentFailed: boolean,
  occurredAt: string,
  graceDays: number,
): string | null {
  if (status === 'active' && !paymentFailed) return null;
  if (GRACE_STATUSES.has(status) || paymentFailed) {
    return (
      existing?.graceUntil ?? new Date(Date.parse(occurredAt) + graceDays * DAY_MS).toISOString()
    );
  }
  return existing?.graceUntil ?? null;
}

export class PaymentService {
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly checkoutsInFlight = new Set<string>();
  private readonly mailsInFlight = new Set<Promise<void>>();

  constructor(private readonly deps: PaymentServiceDeps) {
    this.log = deps.log ?? ((message) => console.warn(message));
    this.now = deps.now ?? Date.now;
  }

  /** Для сайта: показывать ли кнопки оплаты. */
  publicConfig(): { enabled: boolean; mode: 'off' | 'sandbox' | 'live' } {
    const setup = this.deps.setup();
    return { enabled: setup.enabled, mode: setup.enabled ? setup.mode : 'off' };
  }

  private async alert(alert: PaymentsAlert): Promise<void> {
    try {
      await this.deps.alert?.(alert);
    } catch (error) {
      this.log(`[payments] оповещение не ушло: ${error instanceof Error ? error.message : error}`);
    }
  }

  // --- вебхук --------------------------------------------------------------------------------

  async handleWebhook(
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<WebhookResult> {
    const setup = this.deps.setup();
    const provider = this.deps.provider();
    if (!setup.enabled || !provider) return { status: 404, code: 'not_found' };
    const parsed = provider.parseWebhook(rawBody, headers, this.now());
    if (parsed.kind === 'invalid_signature') {
      await this.alert({ kind: 'invalid_signature' });
      return { status: 401, code: 'invalid_signature' };
    }
    // Журнал не в Postgres — событие потерялось бы при перезапуске: провайдер пусть повторит.
    if (!this.deps.subscriptions.current.durable) {
      await this.alert({ kind: 'not_durable' });
      return { status: 503, code: 'storage_unavailable' };
    }
    if (parsed.kind === 'malformed') {
      this.log('[payments] вебхук с верной подписью, но тело не разобрать');
      return { status: 400, code: 'malformed' };
    }
    try {
      const outcome = await this.applyEvent(parsed.event, setup);
      return { status: 200, outcome };
    } catch (error) {
      this.log(
        `[payments] событие ${parsed.event.type} не применено: ${error instanceof Error ? error.message : error}`,
      );
      return { status: 500, code: 'not_applied' };
    }
  }

  /**
   * Аккаунт события по порядку раздела 8; по почте — никогда. `gone` — в метаданных аккаунт,
   * которого больше нет (удалён).
   */
  private userOf(
    event: ProviderEvent,
    existing: PaymentSubscription | null,
  ): string | null | 'gone' {
    if (existing) return existing.userId;
    const fromMetadata = event.metadata.ketner_user_id;
    if (fromMetadata && USER_ID.test(fromMetadata)) {
      return (this.deps.userExists?.(fromMetadata) ?? true) ? fromMetadata : 'gone';
    }
    if (event.customerId) return this.deps.subscriptions.userOfCustomer(event.customerId);
    return null;
  }

  private tierOf(
    event: ProviderEvent,
    existing: PaymentSubscription | null,
    setup: PaymentsSetup,
  ): TierId | null {
    if (event.productId) {
      const tier = setup.products.get(event.productId);
      if (tier) return tier;
    }
    if (existing) return existing.tier;
    const fromMetadata = event.metadata.ketner_tier;
    return isTierId(fromMetadata) ? fromMetadata : null;
  }

  private async applyEvent(
    event: ProviderEvent,
    setup: PaymentsSetup,
  ): Promise<EventOutcome | 'duplicate'> {
    const subs = this.deps.subscriptions;
    const record = {
      id: event.eventId,
      provider: 'dodo' as const,
      mode: providerModeOf(setup.mode === 'off' ? 'sandbox' : setup.mode),
      type: event.type,
      occurredAt: event.occurredAt,
      subscriptionId: event.subscriptionId,
      summary: {
        status: event.status,
        productId: event.productId,
        currentPeriodEnd: event.nextBillingAt,
      },
    };
    const existing = event.subscriptionId ? subs.get(event.subscriptionId) : null;
    const paymentFailed = event.type === 'payment.failed';
    // Неудачный платёж без оплаченной подписки — первая оплата не прошла: подписки ещё нет.
    const relevant =
      event.subscriptionId !== null &&
      ((event.type.startsWith('subscription.') && event.status !== null) ||
        (paymentFailed && existing !== null));
    if (!relevant) {
      const result = await subs.applyEvent({
        event: record,
        subscription: null,
        outcome: 'ignored',
      });
      return result.kind === 'duplicate' ? 'duplicate' : result.outcome;
    }
    const userId = this.userOf(event, existing);
    if (userId === 'gone') {
      const result = await subs.applyEvent({
        event: record,
        subscription: null,
        outcome: 'ignored',
      });
      if (result.kind === 'duplicate') return 'duplicate';
      this.log(`[payments] событие ${event.type} по подписке удалённого аккаунта — пропущено`);
      return result.outcome;
    }
    const tier = this.tierOf(event, existing, setup);
    const customerId = event.customerId ?? existing?.customerId ?? null;
    if (!userId || !tier || !customerId) {
      const result = await subs.applyEvent({
        event: record,
        subscription: null,
        outcome: 'unmatched',
      });
      if (result.kind === 'duplicate') return 'duplicate';
      this.log(`[payments] событие ${event.type} не сопоставлено с аккаунтом`);
      await this.alert({ kind: 'unmatched', type: event.type });
      return 'unmatched';
    }
    const status = event.status ?? existing!.status;
    const state: SubscriptionState = {
      userId,
      customerId,
      tier,
      status,
      currentPeriodEnd: event.nextBillingAt ?? existing?.currentPeriodEnd ?? null,
      graceUntil: nextGraceUntil(
        existing,
        status,
        paymentFailed,
        event.occurredAt,
        setup.graceDays,
      ),
    };
    const result = await subs.applyEvent({
      event: { ...record, summary: { ...record.summary, tier, graceUntil: state.graceUntil } },
      subscription: state,
    });
    if (result.kind === 'duplicate') return 'duplicate';
    if (result.outcome === 'applied' && result.subscription && this.deps.mail) {
      const mail: Promise<void> = mailAfterEvent(
        this.deps.mail,
        event.eventId,
        existing,
        result.subscription,
      )
        .then(() => undefined)
        .catch((error: unknown) =>
          this.log(
            `[payments] письмо не отправлено: ${error instanceof Error ? error.message : error}`,
          ),
        )
        .finally(() => this.mailsInFlight.delete(mail));
      this.mailsInFlight.add(mail);
    }
    // Одна подписка с доступом на аккаунт: ссылку на вторую не выдаём (409), но если две оплаты
    // всё же прошли (две открытые ссылки) — деньги взяты, тариф лучший, администратору сигнал.
    const owner = result.subscription?.userId ?? userId;
    const access = subs.withAccess(owner);
    if (access.length > 1) {
      this.log(`[payments] у аккаунта ${owner} подписок с доступом: ${access.length}`);
      await this.alert({ kind: 'double_access', userId: owner, count: access.length });
    }
    return result.outcome;
  }

  /** Дождаться писем, начатых вебхуками (тесты и остановка процесса). */
  async idle(): Promise<void> {
    while (this.mailsInFlight.size > 0) await Promise.all([...this.mailsInFlight]);
  }

  // --- владелец ------------------------------------------------------------------------------

  async checkout(userId: string, tierInput: unknown): Promise<CheckoutResult> {
    const setup = this.deps.setup();
    const provider = this.deps.provider();
    if (!setup.enabled || !provider) return { ok: false, status: 404, code: 'payments_off' };
    if (!isTierId(tierInput)) return { ok: false, status: 400, code: 'invalid_tier' };
    if (setup.mode === 'sandbox' && !setup.sandboxUsers.has(userId)) {
      return { ok: false, status: 403, code: 'sandbox_only' };
    }
    const subs = this.deps.subscriptions;
    if (!subs.current.durable) return { ok: false, status: 503, code: 'storage_unavailable' };
    if (subs.withAccess(userId).length > 0) {
      return { ok: false, status: 409, code: 'already_subscribed' };
    }
    // Две ссылки одного аккаунта одновременно не выдаём: проверка и запись — по очереди.
    if (this.checkoutsInFlight.has(userId)) {
      return { ok: false, status: 429, code: 'checkout_in_progress' };
    }
    this.checkoutsInFlight.add(userId);
    try {
      const since = new Date(this.now() - 60 * 60_000).toISOString();
      if ((await subs.current.checkoutsSince(userId, since)) >= CHECKOUTS_PER_HOUR) {
        return { ok: false, status: 429, code: 'too_many_checkouts' };
      }
      const email = this.deps.ownerEmail(userId);
      if (!email) return { ok: false, status: 400, code: 'no_email' };
      let session: { sessionId: string; url: string };
      try {
        session = await provider.createCheckout({
          userId,
          email,
          tier: tierInput,
          productId: setup.productOf[tierInput]!,
          returnUrl: this.deps.returnUrl(),
        });
      } catch (error) {
        this.log(
          `[payments] ссылка на оплату не создана: ${error instanceof ProviderError ? error.message : 'ошибка'}`,
        );
        return { ok: false, status: 502, code: 'provider_error' };
      }
      await subs.current.addCheckout({
        sessionId: session.sessionId,
        provider: 'dodo',
        mode: providerModeOf(setup.mode === 'off' ? 'sandbox' : setup.mode),
        userId,
        tier: tierInput,
      });
      return { ok: true, url: session.url };
    } finally {
      this.checkoutsInFlight.delete(userId);
    }
  }

  /** Подписки владельца, новые сверху; доступ — по правилам раздела 5. */
  subscriptionsOf(userId: string): SubscriptionView[] {
    const subs = this.deps.subscriptions;
    const access = new Set(subs.withAccess(userId).map((sub) => sub.id));
    return subs.subscriptionsOf(userId).map((sub) => ({
      tier: sub.tier,
      status: sub.status,
      mode: sub.mode,
      currentPeriodEnd: sub.currentPeriodEnd,
      graceUntil: sub.graceUntil,
      access: access.has(sub.id),
    }));
  }

  /** Ссылка в кабинет клиента по последней подписке аккаунта. */
  async portal(
    userId: string,
  ): Promise<{ ok: true; url: string } | { ok: false; status: 404 | 502; code: string }> {
    const setup = this.deps.setup();
    const provider = this.deps.provider();
    if (!setup.enabled || !provider) return { ok: false, status: 404, code: 'payments_off' };
    const latest = this.deps.subscriptions.subscriptionsOf(userId)[0];
    if (!latest) return { ok: false, status: 404, code: 'no_subscription' };
    try {
      return { ok: true, url: await provider.portalLink(latest.customerId) };
    } catch (error) {
      this.log(
        `[payments] ссылка в кабинет не создана: ${error instanceof ProviderError ? error.message : 'ошибка'}`,
      );
      return { ok: false, status: 502, code: 'provider_error' };
    }
  }
}
