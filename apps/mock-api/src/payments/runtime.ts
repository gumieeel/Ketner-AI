/**
 * Оплата процесса сервера: настройки читаются один раз (при первом обращении), провайдер — Dodo
 * при включённой оплате. Тесты собирают `PaymentService` сами, с поддельным Dodo.
 */

import { DODO_BASE_URL, paymentsSetup, type PaymentsSetup } from './config.js';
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

export function createServerPaymentService(deps: {
  ownerEmail: (userId: string) => string | null;
  returnUrl: () => string;
  alert: (alert: PaymentsAlert) => Promise<void>;
}): PaymentService {
  return new PaymentService({
    setup: serverPaymentsSetup,
    provider: serverProvider,
    subscriptions: paymentSubscriptions,
    ...deps,
  });
}
