/**
 * Ссылки на отзывы (docs/SKILLS_V4.md, 2.5): их бот даёт каждому, кто ответил на «Как всё прошло?».
 *
 *   GET /api/reviews  — `{ links }`
 *   PUT /api/reviews  — `{ links }`: до трёх адресов https, пустой список — без ссылки
 *
 * Только вошедшему, которому открыты умения (skills/switch.ts).
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import type { ReviewStore } from '../skills/review-store.js';
import { REVIEW_LINKS_MAX, reviewLink } from '../skills/reviews.js';

export const REVIEW_EDITS_PER_MINUTE = 20;
const bodySchema = z.strictObject({ links: z.array(z.string()).max(REVIEW_LINKS_MAX) });

export interface ReviewsRouterDeps {
  enabledFor: (userId: string) => boolean;
  store: () => Pick<ReviewStore, 'links' | 'saveLinks'> | null;
  now?: () => number;
}

export function createReviewsRouter(deps: ReviewsRouterDeps): Router {
  const router = Router();
  const base = '/reviews';
  const edits = new RateLimiter(60_000, REVIEW_EDITS_PER_MINUTE, deps.now ?? Date.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id) && deps.store()) return next();
    sendError(response, 503, 'feature_unavailable', 'Отзывы пока недоступны.', {
      feature: 'skills',
    });
  });

  router.get(base, (request, response, next) => {
    deps
      .store()!
      .links(request.user!.id)
      .then((links) => response.json({ links }), next);
  });

  router.put(base, (request: Request, response: Response, next) => {
    const userId = request.user!.id;
    if (edits.hit(userId)) {
      sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
      return;
    }
    const body = bodySchema.safeParse(request.body);
    const links = body.success ? body.data.links.map(reviewLink) : [null];
    if (links.includes(null)) {
      sendError(
        response,
        400,
        'invalid_links',
        `До ${REVIEW_LINKS_MAX} ссылок, каждая — с https://.`,
      );
      return;
    }
    const unique = [...new Set(links as string[])];
    deps
      .store()!
      .saveLinks(userId, unique)
      .then(() => response.json({ links: unique }), next);
  });

  return router;
}
