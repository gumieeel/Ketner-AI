/**
 * Пробный период (billing/trials.ts):
 *
 *   GET  /api/trial   условия и состояние; гостю — только условия (`state: 'login_required'`)
 *   POST /api/trial   начать; после входа
 *
 * `sections` — открыты ли всем разделы «Клиенты», «Продажи», «Деньги», «Остатки», «Документы» и
 * «Сотрудники» (`SKILLS`, skills/switch.ts): страница тарифов называет их только тогда.
 */

import { Router, type Request, type Response } from 'express';
import type { TrialDesk, TrialState } from '../billing/trials.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { clientIp, RateLimiter } from '../middleware/rate-limit.js';
import { SUBSCRIPTION_TRIAL_DAYS, TRIAL_TIER } from '../services/tiers.js';

/** Начатых пробных периодов с одного адреса в сутки: у мобильных операторов адрес один на многих. */
export const TRIALS_PER_IP_PER_DAY = 10;

const REFUSED: Record<TrialState, string> = {
  available: '',
  active: '',
  ended: 'Пробный период уже был. Чтобы продолжить, выберите тариф.',
  has_plan: 'У аккаунта уже есть тариф.',
  unavailable: 'Пробный период даётся один раз и только новым аккаунтам.',
};

export interface TrialRouterDeps {
  desk: TrialDesk;
  sectionsOpen: (caller: { guest: boolean; userId: string }) => boolean;
  now?: () => number;
}

export function createTrialRouter(deps: TrialRouterDeps): Router {
  const router = Router();
  const perIp = new RateLimiter(24 * 60 * 60_000, TRIALS_PER_IP_PER_DAY, deps.now ?? Date.now);

  router.get('/trial', (request: Request, response: Response) => {
    const userId = request.user?.id;
    if (!userId) {
      response.json({
        trial: {
          state: 'login_required',
          days: SUBSCRIPTION_TRIAL_DAYS,
          tier: TRIAL_TIER,
          startedAt: null,
          endsAt: null,
          daysLeft: 0,
        },
        sections: deps.sectionsOpen({ guest: true, userId: '' }),
      });
      return;
    }
    response.json({
      trial: deps.desk.view(userId),
      sections: deps.sectionsOpen({ guest: false, userId }),
    });
  });

  router.post('/trial', requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const { state } = deps.desk.view(userId);
    if (state !== 'available' && state !== 'active') {
      sendError(response, 409, 'trial_unavailable', REFUSED[state], { state });
      return;
    }
    if (state === 'available' && perIp.hit(clientIp(request))) {
      sendError(
        response,
        429,
        'too_many_requests',
        'С этого адреса сегодня начали уже много пробных периодов. Попробуйте завтра.',
      );
      return;
    }
    try {
      const trial = await deps.desk.start(userId);
      if (!trial) {
        sendError(response, 409, 'trial_unavailable', REFUSED.unavailable);
        return;
      }
      response.status(state === 'available' ? 201 : 200).json({
        trial,
        sections: deps.sectionsOpen({ guest: false, userId }),
      });
    } catch (error) {
      console.error('[trials] пробный период не записан', error);
      sendError(
        response,
        503,
        'storage_unavailable',
        'Не получилось начать пробный период. Попробуйте ещё раз чуть позже.',
      );
    }
  });

  return router;
}
