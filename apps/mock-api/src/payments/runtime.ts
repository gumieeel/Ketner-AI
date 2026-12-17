/**
 * Оплата процесса сервера: настройки читаются один раз (при первом обращении), провайдер — Dodo
 * при включённой оплате. Тесты собирают `PaymentService` сами, с поддельным Dodo.
 */

import {
  DODO_BASE_URL,
  paymentsSetup,
  providerModeOf,
  type PaymentsSetup,
  type ProviderMode,
} from './config.js';
import type { PaymentMailDeps } from './emails.js';
import { DodoProvider } from './dodo.js';
import type { PaymentProvider } from './provider.js';
import { PaymentService, type PaymentsAlert } from './service.js';
import { paymentSubscriptions } from './subscriptions.js';

let setup: PaymentsSetup | null = null;
let provider: PaymentProvider | null = null;

export function serverPaymentsSetup(): PaymentsSetup {
  setup ??= paymentsSetup();
  return setup;
}

function serverProvider(): PaymentProvider | null {
  const current = serverPaymentsSetup();
  if (!current.enabled || current.mode === 'off') return null;
  provider ??= new DodoProvider({
    baseUrl: DODO_BASE_URL[current.mode],
    apiKey: current.apiKey,
    webhookSecret: current.webhookSecret,
  });
  return provider;
}

/**
 * Отмена подписки при удалении аккаунта (payments/erasure.ts): только провайдером того же режима —
 * тестовую подписку боевым ключом не отменить.
 */
export async function cancelAtServerProvider(sub: {
  id: string;
  mode: ProviderMode;
}): Promise<boolean> {
  const current = serverPaymentsSetup();
  const active = serverProvider();
  if (!active || current.mode === 'off' || providerModeOf(current.mode) !== sub.mode) return false;
  await active.cancelSubscription(sub.id);
  return true;
}

export function createServerPaymentService(deps: {
  ownerEmail: (userId: string) => string | null;
  userExists: (userId: string) => boolean;
  returnUrl: () => string;
  alert: (alert: PaymentsAlert) => Promise<void>;
  mail?: PaymentMailDeps;
}): PaymentService {
  return new PaymentService({
    setup: serverPaymentsSetup,
    provider: serverProvider,
    subscriptions: paymentSubscriptions,
    ...deps,
  });
}
