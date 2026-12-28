/**
 * Подключение Bitrix24 (docs/BITRIX24.md, 1–2 и 5). Только вошедшему владельцу, которому Bitrix24
 * открыт (bitrix24/switch.ts):
 *
 *   GET    /api/integrations/bitrix24 — состояние подключения и место в тарифе
 *   POST   /api/integrations/bitrix24 `{link}` — подключить или заменить ссылку: сначала проверка
 *   DELETE /api/integrations/bitrix24 — отключить: ссылка стирается сразу
 *
 * Ссылка — это ключ: она не возвращается и не пишется в лог.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { checkServiceConnect } from '../billing/external-services.js';
import {
  Bitrix24Error,
  checkBitrix24,
  parseBitrix24Webhook,
  type Bitrix24ErrorCode,
} from '../bitrix24/api.js';
import type { Bitrix24Store } from '../bitrix24/store.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter, clientIp } from '../middleware/rate-limit.js';
import { tierById, type TierId } from '../services/tiers.js';

const HOUR = 60 * 60_000;
export const CONNECTS_PER_USER = 10;
export const CONNECTS_PER_IP = 30;

export interface Bitrix24RouterDeps {
  store: Bitrix24Store;
  enabledFor: (userId: string) => boolean;
  /** Подключена другая CRM: сценарий не знал бы, куда класть сделку. */
  otherCrm: (userId: string) => boolean;
  tiers: {
    enforced: () => boolean;
    tierOf: (userId: string) => TierId | null;
    servicesUsed: (userId: string) => number;
  };
  fetchImpl?: typeof fetch;
}

const schema = z.object({ link: z.string().min(1).max(500) }).strict();

const REFUSALS: Partial<
  Record<Bitrix24ErrorCode, [status: number, code: string, message: string]>
> = {
  unauthorized: [
    422,
    'bitrix24_link_rejected',
    'Bitrix24 не принял ссылку: она удалена, истекла или скопирована не полностью. Создайте новую и вставьте её целиком.',
  ],
  no_scope: [
    422,
    'bitrix24_no_scope',
    'У ссылки нет права «CRM». Отметьте его в настройках ссылки в Bitrix24 и подключите снова.',
  ],
  no_plan: [
    422,
    'bitrix24_no_plan',
    'Ваш Bitrix24 не разрешает подключать другие сервисы: нужен платный тариф с подпиской «BitrixGPT + Маркетплейс» или пробный режим.',
  ],
  forbidden: [
    422,
    'bitrix24_forbidden',
    'У сотрудника, который создал ссылку, нет доступа к сделкам. Создайте ссылку от имени администратора.',
  ],
  unsupported: [
    422,
    'bitrix24_unsupported',
    'Этот Bitrix24 пока не поддерживает нужный способ подключения. Напишите нам — разберёмся.',
  ],
  rate_limited: [
    502,
    'bitrix24_busy',
    'Bitrix24 просит подождать: слишком много запросов. Попробуйте через несколько минут.',
  ],
};

export function createBitrix24Router(deps: Bitrix24RouterDeps): Router {
  const router = Router();
  const path = '/integrations/bitrix24';
  const { store, tiers } = deps;
  const perUser = new RateLimiter(HOUR, CONNECTS_PER_USER);
  const perIp = new RateLimiter(HOUR, CONNECTS_PER_IP);
  const openFor = (userId: string) => store.durable() && deps.enabledFor(userId);

  router.use(path, requireAuth, (request, response, next) => {
    const userId = request.user!.id;
    // Раздел выключили, а Bitrix24 подключён: увидеть это и отключить можно.
    if (openFor(userId) || (request.method !== 'POST' && store.activeOf(userId))) {
      next();
      return;
    }
    sendError(response, 503, 'feature_unavailable', 'Подключение Bitrix24 пока недоступно.', {
      feature: 'bitrix24',
    });
  });

  const view = (userId: string) => {
    const connection = store.activeOf(userId);
    const tier = tiers.tierOf(userId);
    return {
      available: openFor(userId),
      connected: connection !== undefined,
      status: connection?.status ?? null,
      portal: connection?.host ?? null,
      lastErrorCode: connection?.lastErrorCode ?? null,
      tier: tiers.enforced()
        ? {
            active: tier !== null,
            name: tier ? tierById(tier).name : null,
            servicesUsed: tiers.servicesUsed(userId),
            servicesLimit: tier ? tierById(tier).externalServices : 0,
          }
        : null,
    };
  };

  router.get(path, (request: Request, response: Response) => {
    response.json(view(request.user!.id));
  });

  router.post(path, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const parsed = schema.safeParse(request.body);
    const webhook = parsed.success ? parseBitrix24Webhook(parsed.data.link) : 'invalid';
    if (webhook === 'invalid') {
      sendError(
        response,
        400,
        'invalid_link',
        'Это не похоже на ссылку из Bitrix24. Она начинается с https:// и содержит /rest/ — скопируйте её целиком.',
      );
      return;
    }
    if (webhook === 'not_cloud') {
      sendError(
        response,
        400,
        'not_cloud',
        'Пока подключаем только облачный Bitrix24 — с адресом вида firma.bitrix24.ru или firma.bitrix24.kz.',
      );
      return;
    }
    if (deps.otherCrm(userId)) {
      sendError(
        response,
        409,
        'other_crm_connected',
        'У вас уже подключена amoCRM. Сценарии работают с одной CRM: сначала отключите amoCRM.',
      );
      return;
    }
    if (tiers.enforced()) {
      const check = checkServiceConnect({
        tier: tiers.tierOf(userId),
        used: tiers.servicesUsed(userId),
        alreadyConnected: store.activeOf(userId) !== undefined,
      });
      if (!check.ok) {
        sendError(response, 403, check.code, check.message, { pricingUrl: '/pricing' });
        return;
      }
    }
    const limits: Array<[RateLimiter, string]> = [
      [perUser, userId],
      [perIp, clientIp(request)],
    ];
    const full = limits.find(([limiter, key]) => limiter.isLimited(key));
    if (full) {
      response.setHeader('Retry-After', String(full[0].retryAfterSec(full[1])));
      sendError(response, 429, 'too_many_attempts', 'Слишком много попыток. Попробуйте через час.');
      return;
    }
    for (const [limiter, key] of limits) limiter.record(key);

    try {
      await checkBitrix24(webhook, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {});
    } catch (error) {
      if (!(error instanceof Bitrix24Error)) throw error;
      const [status, code, message] = REFUSALS[error.code] ?? [
        502,
        'bitrix24_unavailable',
        'Bitrix24 не ответил. Проверьте адрес в ссылке и попробуйте через несколько минут.',
      ];
      sendError(response, status, code, message);
      return;
    }
    await store.connect(userId, webhook);
    response.status(201).json(view(userId));
  });

  router.delete(path, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    await store.disconnect(userId);
    response.json(view(userId));
  });

  return router;
}
