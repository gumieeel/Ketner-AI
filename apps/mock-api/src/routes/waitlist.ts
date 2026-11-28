/**
 * Лист ожидания «Хочу это» (docs/ANALYSIS_V2.md, 4.3):
 *
 *   POST   /api/waitlist               { capability, analysisId?, opportunityId? }  после входа
 *   DELETE /api/waitlist/:capability                                               после входа
 *   GET    /api/admin/waitlist         раздел «Спрос»: счётчики и последние 50 записей (администратор)
 *
 * Повторное нажатие ничего не добавляет. Анализ и возможность запоминаются, только если анализ
 * принадлежит этому аккаунту; отрасль берётся из профиля анализа.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { DiscoveryStores } from '../discovery/runtime.js';
import type { DiscoveryService } from '../discovery/service.js';
import { getDiscoveryStores } from '../discovery/runtime.js';
import {
  WAITLIST_CAPABILITIES,
  isWaitlistCapability,
  type WaitlistStore,
} from '../discovery/waitlist.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import type { UserStore } from '../store/user-store.js';
import { requireAdmin } from './admin.js';

export interface WaitlistRouterDeps {
  waitlist: WaitlistStore;
  /** Сервис анализа (тесты); на сервере анализ читается из хранилищ discovery. */
  service?: DiscoveryService;
  stores?: () => DiscoveryStores | null;
  now?: () => Date;
}

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);

const bodySchema = z.object({
  capability: z.enum(WAITLIST_CAPABILITIES),
  analysisId: ID.nullish(),
  opportunityId: ID.nullish(),
});

/** Отметки аккаунта: на одного человека столько нажатий хватит с запасом. */
const ACTIONS_PER_MINUTE = 30;

export function createWaitlistRouter(deps: WaitlistRouterDeps): Router {
  const router = Router();
  const stores = deps.stores ?? getDiscoveryStores;
  const now = deps.now ?? (() => new Date());
  const limiter = new RateLimiter(60_000, ACTIONS_PER_MINUTE);
  /** Анализ этого аккаунта с возможностями; чужой или несуществующий — null. */
  const analysisOf = async (userId: string, id: string) => {
    if (deps.service) return deps.service.get(userId, id);
    const store = stores()?.store;
    const analysis = store ? await store.get(userId, id) : null;
    return analysis && store
      ? { analysis, opportunities: await store.opportunities(userId, id) }
      : null;
  };

  const limited = (userId: string, response: Response): boolean => {
    if (!limiter.hit(userId)) return false;
    sendError(response, 429, 'too_many_requests', 'Слишком много запросов. Подождите минуту.');
    return true;
  };

  router.post('/', requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    if (limited(userId, response)) return;
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(response, 400, 'validation_failed', 'Неизвестная возможность.');
      return;
    }
    const { capability } = parsed.data;
    let analysisId: string | null = null;
    let opportunityId: string | null = null;
    let industry: string | null = null;
    const found = parsed.data.analysisId ? await analysisOf(userId, parsed.data.analysisId) : null;
    if (found) {
      analysisId = found.analysis.id;
      industry = found.analysis.context?.profile?.industry ?? null;
      opportunityId = found.opportunities.some((item) => item.id === parsed.data.opportunityId)
        ? (parsed.data.opportunityId ?? null)
        : null;
    }
    const result = await deps.waitlist.add({
      capability,
      userId,
      analysisId,
      opportunityId,
      industry,
      now: now(),
    });
    response.status(result.created ? 201 : 200).json({ capability, wanted: true });
  });

  router.delete('/:capability', requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    if (limited(userId, response)) return;
    const capability = String(request.params.capability);
    if (!isWaitlistCapability(capability)) {
      sendError(response, 400, 'validation_failed', 'Неизвестная возможность.');
      return;
    }
    await deps.waitlist.remove(capability, userId);
    response.json({ capability, wanted: false });
  });

  return router;
}

/** Раздел «Спрос» в админке: только администраторы. */
export function createWaitlistAdminRouter(deps: {
  waitlist: WaitlistStore;
  userStore: UserStore;
  now?: () => Date;
}): Router {
  const router = Router();
  router.get('/', requireAdmin, (_request: Request, response: Response) => {
    const now = deps.now?.() ?? new Date();
    response.json({
      demand: deps.waitlist.demand(now),
      recent: deps.waitlist.recent(50).map((doc) => ({
        capability: doc.capability,
        email: deps.userStore.findById(doc.userId)?.email ?? null,
        industry: doc.industry,
        createdAt: doc.createdAt,
      })),
    });
  });
  return router;
}
