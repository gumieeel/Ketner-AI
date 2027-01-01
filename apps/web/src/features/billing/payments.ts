import { getAuthToken } from '../auth/auth-store';
import { ApiError } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

/**
 * Оплата тарифа через Dodo (docs/PAYMENTS_CORE.md, разделы 7 и 9). Тариф даёт только вебхук
 * Dodo на сервере: страницы здесь лишь показывают состояние и ведут на оплату и в кабинет Dodo.
 */

export type TierId = 'start' | 'growth' | 'business' | 'scale';
export type PaymentsMode = 'off' | 'sandbox' | 'live';

export interface PaymentsConfig {
  enabled: boolean;
  mode: PaymentsMode;
}

export type PaymentSubscriptionStatus =
  'pending' | 'active' | 'on_hold' | 'past_due' | 'paused' | 'cancelled' | 'failed' | 'expired';

export interface PaymentSubscriptionView {
  tier: TierId;
  status: PaymentSubscriptionStatus;
  mode: 'test' | 'live';
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  access: boolean;
}

export interface PaymentSubscriptionState {
  tier: TierId | null;
  source: 'admin' | 'subscription' | 'trial' | null;
  subscriptions: PaymentSubscriptionView[];
  payments: PaymentsConfig;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    credentials: 'include',
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
    };
    throw new ApiError(
      body.error?.code ?? 'unknown_error',
      body.error?.message ?? `HTTP ${response.status}`,
      response.status,
    );
  }
  return (await response.json()) as T;
}

/** Адрес оплаты или кабинета: только https (ответ сервера, но в адресную строку — с проверкой). */
function httpsUrl(value: unknown): string {
  if (typeof value === 'string') {
    try {
      if (new URL(value).protocol === 'https:') return value;
    } catch {
      // не адрес
    }
  }
  throw new ApiError('provider_error', 'bad url', 502);
}

export const paymentsApi = {
  config: (): Promise<PaymentsConfig> => call<PaymentsConfig>('/payments/config'),
  subscription: (): Promise<PaymentSubscriptionState> =>
    call<PaymentSubscriptionState>('/payments/subscription'),
  checkout: async (tier: TierId): Promise<string> =>
    httpsUrl(
      (
        await call<{ url: string }>('/payments/checkout', {
          method: 'POST',
          body: JSON.stringify({ tier }),
        })
      ).url,
    ),
  portal: async (): Promise<string> =>
    httpsUrl((await call<{ url: string }>('/payments/portal', { method: 'POST' })).url),
};

/** Сколько раз и как часто опрашивать состояние после возврата с оплаты (`/billing/return`). */
export const RETURN_POLL = { attempts: 20, intervalMs: 3_000 };

/** Переход на страницу Dodo (вынесено для тестов). */
export const navigation = {
  assign: (url: string) => window.location.assign(url),
};
