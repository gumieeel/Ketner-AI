/**
 * Отписка от писем активации по ссылке из письма (очередь J, builder/activation-emails.ts). Без
 * входа: ссылка подписана ключом сервера. Только POST — сканеры почты открывают ссылки GET-запросом,
 * и отписка по GET срабатывала бы сама. Страница сайта `/unsubscribe` показывает кнопку и шлёт POST;
 * почтовая программа шлёт тот же POST по заголовку `List-Unsubscribe-Post` (RFC 8058).
 */

import { Router, type Request, type Response } from 'express';
import { verifyUnsubscribeToken } from '../builder/activation-emails.js';
import { RateLimiter, clientIp } from '../middleware/rate-limit.js';
import { sendError } from '../middleware/errors.js';

export interface EmailRouterDeps {
  secret: string;
  users: { findById(id: string): unknown };
  optOut: (userId: string) => void;
}

const PER_MINUTE = 20;

export function createEmailRouter(deps: EmailRouterDeps): Router {
  const router = Router();
  const limiter = new RateLimiter(60_000, PER_MINUTE);

  router.post('/email/unsubscribe', (request: Request, response: Response) => {
    if (limiter.hit(clientIp(request))) {
      sendError(response, 429, 'too_many_requests', 'Слишком много запросов. Подождите минуту.');
      return;
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const pick = (name: 'u' | 't') => {
      const fromQuery = request.query[name];
      const value = typeof fromQuery === 'string' ? fromQuery : body[name];
      return typeof value === 'string' ? value : '';
    };
    const userId = pick('u');
    if (!verifyUnsubscribeToken(deps.secret, userId, pick('t'))) {
      sendError(response, 400, 'invalid_link', 'Ссылка отписки неверна или повреждена.');
      return;
    }
    // Ссылку выдали мы; аккаунт мог быть удалён — ответ тот же, писать нечего.
    if (deps.users.findById(userId)) deps.optOut(userId);
    response.json({ ok: true });
  });

  return router;
}
