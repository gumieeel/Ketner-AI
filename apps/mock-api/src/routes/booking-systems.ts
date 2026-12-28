/**
 * Подключение агента к системе записи бизнеса (docs/ONLINE_BOOKING.md, 2). Только владельцу агента,
 * которому это открыто (booking-systems/switch.ts и тариф с записью клиентов):
 *
 *   GET    /api/solutions/:id/booking-system — состояние подключения
 *   POST   /api/solutions/:id/booking-system `{key, form}` — подключить: сначала проверка у Altegio
 *   DELETE /api/solutions/:id/booking-system — отключить: ключ стирается сразу
 *
 * Чужой агент — 404. Ключ не возвращается и не пишется в лог.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  AltegioError,
  parseAltegioForm,
  parseAltegioKey,
  type AltegioClient,
  type AltegioErrorCode,
} from '../booking-systems/altegio.js';
import type { BookingConnection, BookingConnectionStore } from '../booking-systems/store.js';
import type { BuilderStore } from '../builder/store.js';
import type { AgentWorkerAccess } from '../builder/worker/worker-switch.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter, clientIp } from '../middleware/rate-limit.js';

const HOUR = 60 * 60_000;
export const CONNECTS_PER_USER = 10;
export const CONNECTS_PER_IP = 30;

export interface BookingSystemsDeps {
  store: () => BookingConnectionStore | null;
  solutions: () => Pick<BuilderStore, 'getSolution'> | null;
  client: AltegioClient;
  access: (userId: string) => AgentWorkerAccess;
}

const schema = z.strictObject({
  key: z.string().min(1).max(300),
  form: z.string().min(1).max(300),
});

const REFUSALS: Partial<Record<AltegioErrorCode, [status: number, code: string, message: string]>> =
  {
    unauthorized: [
      422,
      'booking_key_rejected',
      'Altegio не принял ключ: его перевыпустили или скопировали не полностью. Откройте вкладку «API key» в настройках формы и скопируйте ключ ещё раз.',
    ],
    forbidden: [
      422,
      'booking_key_rejected',
      'Altegio не принял ключ для этой формы. Проверьте, что ключ и ссылка — от одной и той же формы.',
    ],
    not_found: [
      422,
      'booking_form_mismatch',
      'Ключ и ссылка — от разных форм. Скопируйте ключ и ссылку из настроек одной формы.',
    ],
    busy: [
      502,
      'booking_system_busy',
      'Altegio просит подождать: слишком много запросов. Попробуйте через минуту.',
    ],
  };

export function createBookingSystemsRouter(deps: BookingSystemsDeps): Router {
  const router = Router();
  const path = '/solutions/:id/booking-system';
  const perUser = new RateLimiter(HOUR, CONNECTS_PER_USER);
  const perIp = new RateLimiter(HOUR, CONNECTS_PER_IP);

  const view = (userId: string, connection: BookingConnection | null) => ({
    available: deps.access(userId) === 'open',
    connected: connection !== null,
    system: connection?.system ?? null,
    status: connection?.status ?? null,
    formId: connection?.formId ?? null,
    lastErrorCode: connection?.lastErrorCode ?? null,
  });

  type Handler = (
    context: { store: BookingConnectionStore; userId: string; agentId: string },
    request: Request,
    response: Response,
  ) => Promise<void>;
  const on = (run: Handler) => (request: Request, response: Response, next: NextFunction) => {
    const handle = async () => {
      const userId = request.user!.id;
      const agentId = String(request.params.id);
      const store = deps.store();
      const solutions = deps.solutions();
      const access = deps.access(userId);
      const unavailable = () =>
        sendError(response, 503, 'feature_unavailable', 'Подключение Altegio пока недоступно.', {
          feature: 'booking_systems',
        });
      if (!store || !solutions) return unavailable();
      // Раздел выключили, а Altegio подключён: увидеть это и отключить можно.
      const closed = access === 'off';
      if (closed && (request.method === 'POST' || !(await store.activeOf(userId, agentId)))) {
        return unavailable();
      }
      const agent = await solutions.getSolution(userId, agentId);
      if (agent?.type !== 'customer_bot') {
        return sendError(response, 404, 'not_found', 'Не найдено. Обновите страницу.');
      }
      await run({ store, userId, agentId }, request, response);
    };
    handle().catch(next);
  };

  router.get(
    path,
    requireAuth,
    on(async ({ store, userId, agentId }, _request, response) => {
      response.json(view(userId, await store.activeOf(userId, agentId)));
    }),
  );

  router.post(
    path,
    requireAuth,
    on(async ({ store, userId, agentId }, request, response) => {
      const body = schema.safeParse(request.body);
      const key = body.success ? parseAltegioKey(body.data.key) : null;
      if (!body.success || !key) {
        const message =
          'Это не похоже на ключ Altegio. Он начинается с ag_bk_pub_ — скопируйте его целиком.';
        return sendError(response, 400, 'invalid_key', message);
      }
      const formId = parseAltegioForm(body.data.form);
      if (!formId) {
        const message =
          'Это не похоже на ссылку на форму записи. Нужен адрес вида https://n123.alteg.io.';
        return sendError(response, 400, 'invalid_form', message);
      }
      if (deps.access(userId) === 'tier_required') {
        const message = 'Запись клиентов входит в тарифы от Start.';
        return sendError(response, 403, 'tier_required', message, { pricingUrl: '/pricing' });
      }
      const limits: Array<[RateLimiter, string]> = [
        [perUser, userId],
        [perIp, clientIp(request)],
      ];
      const full = limits.find(([limiter, who]) => limiter.isLimited(who));
      if (full) {
        response.setHeader('Retry-After', String(full[0].retryAfterSec(full[1])));
        const message = 'Слишком много попыток. Попробуйте через час.';
        return sendError(response, 429, 'too_many_attempts', message);
      }
      for (const [limiter, who] of limits) limiter.record(who);

      try {
        const form = await deps.client.form(key, formId);
        if (form.chain) {
          const message =
            'Это форма сети с несколькими филиалами. Создайте в Altegio форму для одного филиала и подключите её.';
          return sendError(response, 422, 'booking_form_chain', message);
        }
        const target = { key, locationId: form.locationId };
        const services = await deps.client.services(target);
        const staff = await deps.client.staff(target);
        if (services.length === 0) {
          const message =
            'В Altegio нет услуг, открытых для онлайн-записи. Откройте хотя бы одну и подключите снова.';
          return sendError(response, 422, 'booking_no_services', message);
        }
        const connection = await store.connect(userId, agentId, { ...target, formId });
        if (!connection) {
          return sendError(response, 404, 'not_found', 'Не найдено. Обновите страницу.');
        }
        response.status(201).json({
          ...view(userId, connection),
          services: services.length,
          staff: staff.length,
          // Такому бизнесу агент сам не запишет: код из SMS клиент вводит в форме (раздел 3).
          phoneConfirmation: form.phoneConfirmation,
        });
      } catch (error) {
        if (!(error instanceof AltegioError)) throw error;
        const [status, code, message] = REFUSALS[error.code] ?? [
          502,
          'booking_system_unavailable',
          'Altegio не ответил. Попробуйте через несколько минут.',
        ];
        sendError(response, status, code, message);
      }
    }),
  );

  router.delete(
    path,
    requireAuth,
    on(async ({ store, userId, agentId }, _request, response) => {
      await store.disconnect(userId, agentId);
      response.json(view(userId, null));
    }),
  );

  return router;
}
