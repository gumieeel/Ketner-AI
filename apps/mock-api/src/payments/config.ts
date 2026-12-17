/**
 * Переключатель оплаты и сроки (docs/PAYMENTS_CORE.md, раздел 2). Читается из окружения при каждом
 * вызове: так тесты и «Состояние» видят то же, что сервер. Неизвестное значение — `off`.
 *
 * `paymentsSetup` — всё вместе с ключами Dodo, продуктами и списком песочницы, с проверками при
 * старте: чего-то нет или ключ не того режима — оплата не включается, причина — в журнал и
 * «Состояние».
 */

import { isTierId, TIER_IDS, type TierId } from '../services/tiers.js';

export const PAYMENTS_MODES = ['off', 'sandbox', 'live'] as const;
export type PaymentsMode = (typeof PAYMENTS_MODES)[number];

/** Режим подписки у провайдера: из песочницы или боевой. */
export type ProviderMode = 'test' | 'live';

type Env = Record<string, string | undefined>;

export function paymentsMode(env: Env = process.env): PaymentsMode {
  const value = (env.PAYMENTS ?? '').trim().toLowerCase();
  return (PAYMENTS_MODES as readonly string[]).includes(value) ? (value as PaymentsMode) : 'off';
}

export const DEFAULT_GRACE_DAYS = 7;

/** Льготный период после неудачного платежа, дни (решение владельца 17.12.2026: 7). */
export function paymentsGraceDays(env: Env = process.env): number {
  const raw = (env.PAYMENTS_GRACE_DAYS ?? '').trim();
  if (!/^\d{1,2}$/.test(raw)) return DEFAULT_GRACE_DAYS;
  const days = Number(raw);
  return days >= 1 && days <= 30 ? days : DEFAULT_GRACE_DAYS;
}

/**
 * Сколько дней хранить журнал вебхуков (`payment_events`). Срок подтвердит бухгалтер после
 * регистрации бизнеса (решение владельца 17.12.2026), поэтому по умолчанию — `null`: не удалять.
 * Меньше года не принимаем: это журнал денег, случайный «30» не должен его стереть.
 */
export function paymentEventsRetentionDays(env: Env = process.env): number | null {
  const raw = (env.PAYMENT_EVENTS_RETENTION_DAYS ?? '').trim();
  if (!/^\d{1,5}$/.test(raw)) return null;
  const days = Number(raw);
  return days >= 365 ? days : null;
}

/** Режим подписок у провайдера для режима сервера: песочница — `test`, боевой — `live`. */
export function providerModeOf(mode: Exclude<PaymentsMode, 'off'>): ProviderMode {
  return mode === 'sandbox' ? 'test' : 'live';
}

export const DODO_BASE_URL: Record<Exclude<PaymentsMode, 'off'>, string> = {
  sandbox: 'https://test.dodopayments.com',
  live: 'https://live.dodopayments.com',
};

/** Настройки оплаты, проверенные при старте (раздел 2). Значения секретов наружу не отдаются. */
export interface PaymentsSetup {
  mode: PaymentsMode;
  /** Оплата включена: режим не `off` и все ключи на месте. */
  enabled: boolean;
  /** Почему не включена при режиме не `off` — для журнала и «Состояния», без значений ключей. */
  problems: string[];
  apiKey: string;
  webhookSecret: string;
  /** id продукта Dodo → тариф и обратно. */
  products: Map<string, TierId>;
  productOf: Partial<Record<TierId, string>>;
  /** В `sandbox` оплатить может только этот список. */
  sandboxUsers: Set<string>;
  graceDays: number;
}

const PRODUCT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function paymentsSetup(env: Env = process.env): PaymentsSetup {
  const mode = paymentsMode(env);
  const apiKey = (env.DODO_API_KEY ?? '').trim();
  const webhookSecret = (env.DODO_WEBHOOK_SECRET ?? '').trim();
  const products = new Map<string, TierId>();
  const productOf: Partial<Record<TierId, string>> = {};
  const problems: string[] = [];
  for (const part of (env.DODO_PRODUCTS ?? '').split(',')) {
    const [tier, id] = part.split('=').map((value) => value.trim());
    if (!tier && !id) continue;
    if (!isTierId(tier) || !id || !PRODUCT_ID.test(id) || productOf[tier]) {
      problems.push('DODO_PRODUCTS: неверная запись (нужно start=pdt_…,growth=pdt_…)');
      continue;
    }
    productOf[tier] = id;
    products.set(id, tier);
  }
  const sandboxUsers = new Set(
    (env.PAYMENTS_SANDBOX_USERS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
  if (mode !== 'off') {
    if (!apiKey) problems.push('нет DODO_API_KEY');
    else if (mode === 'sandbox' && !apiKey.startsWith('dodo_test_')) {
      problems.push('DODO_API_KEY не песочницы (нужен dodo_test_…) при PAYMENTS=sandbox');
    } else if (mode === 'live' && apiKey.startsWith('dodo_test_')) {
      problems.push('DODO_API_KEY песочницы при PAYMENTS=live');
    }
    if (!webhookSecret.startsWith('whsec_') || webhookSecret.length < 16) {
      problems.push('нет DODO_WEBHOOK_SECRET (whsec_…)');
    }
    for (const tier of TIER_IDS) {
      if (!productOf[tier]) problems.push(`DODO_PRODUCTS: нет продукта для ${tier}`);
    }
  }
  return {
    mode,
    enabled: mode !== 'off' && problems.length === 0,
    problems,
    apiKey,
    webhookSecret,
    products,
    productOf,
    sandboxUsers,
    graceDays: paymentsGraceDays(env),
  };
}
