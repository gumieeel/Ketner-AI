/**
 * Маршруты оплаты (docs/PAYMENTS_CORE.md, раздел 7). При `PAYMENTS=off` (по умолчанию) ссылка,
 * кабинет и вебхук отвечают 404; `config` и `subscription` работают всегда (кнопок нет, подписок нет).
 *
 * Маршруты владельца — по его сессии и только про его аккаунт; из запроса берётся только `tier` из
 * списка. Вебхук — без входа, с проверкой подписи по сырому телу и пределом частоты по IP.
 */

import { Router, type Request, type Response } from 'express';
import type { AccountTiers } from '../billing/account-tiers.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { clientIp, RateLimiter } from '../middleware/rate-limit.js';
import type { PaymentService } from '../payments/service.js';

export interface PaymentsRouterDeps {
  service: PaymentService;
  tiers: Pick<AccountTiers, 'tierOf' | 'tierSource'>;
  now?: () => number;
}

/** Вебхуков с одного адреса в минуту: Dodo шлёт по событию, повторы — с паузами. */
export const WEBHOOKS_PER_MINUTE = 120;
/** Ссылок в кабинет провайдера на аккаунт в час. */
export const PORTAL_LINKS_PER_HOUR = 10;

const MESSAGES: Record<string, string> = {
  payments_off: 'Оплата пока недоступна.',
  invalid_tier: 'Неизвестный тариф.',
  sandbox_only: 'Тестовая оплата открыта только для списка аккаунтов.',
  already_subscribed: 'У аккаунта уже есть подписка. Сменить тариф можно в кабинете оплаты.',
  too_many_checkouts: 'Слишком много ссылок на оплату за час. Попробуйте позже.',
  checkout_in_progress: 'Ссылка на оплату уже создаётся.',
  no_email: 'У аккаунта нет почты — она нужна для оплаты.',
  provider_error: 'Сервис оплаты не ответил. Попробуйте позже.',
  storage_unavailable: 'Оплата временно недоступна.',
  no_subscription: 'Подписки нет.',
  too_many_requests: 'Слишком много запросов. Попробуйте позже.',
};

export function createPaymentsRouter(deps: PaymentsRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? Date.now;
  const webhookLimit = new RateLimiter(60_000, WEBHOOKS_PER_MINUTE, now);
  const portalLimit = new RateLimiter(60 * 60_000, PORTAL_LINKS_PER_HOUR, now);
  const fail = (response: Response, status: number, code: string) =>
    sendError(response, status, code, MESSAGES[code] ?? 'Ошибка оплаты.');

  router.get('/payments/config', (_request, response) => {
    response.json(deps.service.publicConfig());
  });

  router.post('/payments/dodo/webhook', async (request: Request, response: Response) => {
    if (!deps.service.publicConfig().enabled) {
      fail(response, 404, 'not_found');
      return;
    }
    if (webhookLimit.hit(clientIp(request))) {
      fail(response, 429, 'too_many_requests');
      return;
    }
    const result = await deps.service.handleWebhook(
      (request as Request & { rawBody?: Buffer }).rawBody,
      request.headers,
    );
    if (result.status === 200) {
      response.json({ ok: true });
      return;
    }
    fail(response, result.status, result.code);
  });

  router.post('/payments/checkout', requireAuth, async (request: Request, response: Response) => {
    const result = await deps.service.checkout(request.user!.id, request.body?.tier);
    if (result.ok) {
      response.json({ url: result.url });
      return;
    }
    fail(response, result.status, result.code);
  });

  router.get('/payments/subscription', requireAuth, (request: Request, response: Response) => {
    const userId = request.user!.id;
    response.json({
      tier: deps.tiers.tierOf(userId),
      source: deps.tiers.tierSource(userId),
      subscriptions: deps.service.subscriptionsOf(userId),
      payments: deps.service.publicConfig(),
    });
  });

  router.post('/payments/portal', requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    if (portalLimit.hit(userId)) {
      fail(response, 429, 'too_many_requests');
      return;
    }
    const result = await deps.service.portal(userId);
    if (result.ok) {
      response.json({ url: result.url });
      return;
    }
    fail(response, result.status, result.code);
  });

  return router;
}
