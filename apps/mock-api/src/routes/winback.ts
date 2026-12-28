/**
 * Возврат клиентов и допродажа (docs/SKILLS_V4.md, 2.4): выключено, пока владелец не включит и не
 * подтвердит, что клиенты согласны получать такие сообщения.
 *
 *   GET /api/winback  — `{ enabled, days, pairs }`
 *   PUT /api/winback  — то же и `consent: true`, когда включают
 *
 * Только вошедшему, которому открыты умения (skills/switch.ts).
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import type { WinbackStore } from '../skills/winback-store.js';
import { PAIRS_MAX, SERVICE_MAX, WINBACK_DAYS_MAX } from '../skills/winback.js';

export const WINBACK_EDITS_PER_MINUTE = 20;
const service = z
  .string()
  .transform((value) => value.replace(/\s+/gu, ' ').trim())
  .pipe(z.string().min(2).max(SERVICE_MAX));
const bodySchema = z.strictObject({
  enabled: z.boolean(),
  days: z.number().int().min(14).max(WINBACK_DAYS_MAX),
  pairs: z
    .array(
      z.strictObject({
        after: service,
        days: z.number().int().min(1).max(WINBACK_DAYS_MAX),
        offer: service,
      }),
    )
    .max(PAIRS_MAX),
  consent: z.literal(true).optional(),
});

export interface WinbackRouterDeps {
  enabledFor: (userId: string) => boolean;
  store: () => Pick<WinbackStore, 'settings' | 'save'> | null;
  now?: () => number;
}

export function createWinbackRouter(deps: WinbackRouterDeps): Router {
  const router = Router();
  const base = '/winback';
  const edits = new RateLimiter(60_000, WINBACK_EDITS_PER_MINUTE, deps.now ?? Date.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id) && deps.store()) return next();
    sendError(response, 503, 'feature_unavailable', 'Возврат клиентов пока недоступен.', {
      feature: 'skills',
    });
  });

  router.get(base, (request, response, next) => {
    deps
      .store()!
      .settings(request.user!.id)
      .then(({ enabled, days, pairs }) => response.json({ enabled, days, pairs }), next);
  });

  router.put(base, (request: Request, response: Response, next) => {
    const store = deps.store()!;
    const userId = request.user!.id;
    if (edits.hit(userId)) {
      sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
      return;
    }
    const body = bodySchema.safeParse(request.body);
    if (!body.success) {
      sendError(response, 400, 'invalid_winback', 'Проверьте дни и названия услуг.');
      return;
    }
    const { consent, ...input } = body.data;
    void (async () => {
      if (input.enabled && !consent && (await store.settings(userId)).consentAt === null) {
        sendError(response, 400, 'consent_required', 'Подтвердите согласие клиентов.');
        return;
      }
      const { enabled, days, pairs } = await store.save(userId, input);
      response.json({ enabled, days, pairs });
    })().catch(next);
  });

  return router;
}
