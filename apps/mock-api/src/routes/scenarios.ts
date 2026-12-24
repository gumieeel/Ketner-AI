/**
 * Сценарии владельца (docs/CORE_V3.md, раздел 3): сборка по описанию. Ничего не сохраняет —
 * сохранение, проба, включение и журнал в routes/scenarios-saved.ts.
 *
 *   GET  /api/scenarios/starters — готовые сценарии словами
 *   GET  /api/scenarios/suggested — что поручить по последнему готовому анализу (или `analysis`)
 *   POST /api/scenarios/draft    — собрать по описанию (`request`) или изменить (`current`)
 *
 * Только вошедшему владельцу, которому сценарии открыты (scenarios/switch.ts). Описание владельца в
 * лог не пишется.
 */

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { AIGateway } from '../ai/gateway.js';
import type { BuilderStore } from '../builder/store.js';
import type { TaskCaller } from '../discovery/run-task.js';
import type { DiscoveryStore } from '../discovery/store.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { REQUEST_CHARS, buildScenario } from '../scenarios/build.js';
import { parseScenario, type ScenarioSpec } from '../scenarios/format.js';
import { suggestedScenarios } from '../scenarios/from-analysis.js';
import { STARTER_IDS, starterScenario } from '../scenarios/starters.js';
import type { Language } from '../types.js';
import { addFormRoutes, type FormRoutesDeps } from './scenario-forms.js';
import {
  addSavedScenarioRoutes,
  scenarioView,
  type SavedScenariosDeps,
} from './scenarios-saved.js';

export const DRAFTS_PER_MINUTE = 6;
export const DRAFTS_PER_DAY = 60;

export interface ScenariosRouterDeps {
  enabledFor: (userId: string) => boolean;
  gateway: () => Pick<AIGateway, 'stream'>;
  solutions: () => Pick<BuilderStore, 'getSolution' | 'getVersion'> | null;
  /** Анализы владельца: по ним предлагаем, что поручить. */
  analyses?: () => Pick<DiscoveryStore, 'get' | 'list' | 'opportunities'> | null;
  /** Открыта ли владельцу amoCRM. */
  crmOpen?: (userId: string) => boolean;
  /** Тариф и почта вызывающего: их проверяет шлюз моделей. */
  callerOf: (userId: string) => TaskCaller | null;
  /** Сохранённые сценарии и журнал. */
  saved?: SavedScenariosDeps;
  /** Адреса для заявок с форм. */
  forms?: FormRoutesDeps;
  now?: () => number;
}

/** Среди скольких последних анализов искать готовый. */
const RECENT_ANALYSES = 10;

const draftSchema = z.strictObject({
  request: z.string().trim().min(3).max(REQUEST_CHARS),
  language: z.enum(['ru', 'en']).default('ru'),
  /** Агент, чьё назначение подскажет, чем занимается бизнес. */
  agentId: z.string().max(100).optional(),
  current: z.unknown().optional(),
});

export function createScenariosRouter(deps: ScenariosRouterDeps): Router {
  const router = Router();
  const base = '/scenarios';
  const perMinute = new RateLimiter(60_000, DRAFTS_PER_MINUTE, deps.now);
  const perDay = new RateLimiter(24 * 60 * 60_000, DRAFTS_PER_DAY, deps.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
      next();
      return;
    }
    response.status(503).json({
      error: {
        code: 'feature_unavailable',
        message: 'Сценарии пока недоступны.',
        details: { feature: 'scenarios' },
      },
    });
  });

  router.get(`${base}/starters`, (request, response) => {
    const language: Language = request.query.language === 'en' ? 'en' : 'ru';
    response.json({
      starters: STARTER_IDS.map((id) => ({
        id,
        ...scenarioView(starterScenario(id, language), language),
      })),
    });
  });

  router.get(`${base}/suggested`, async (request, response, next) => {
    const userId = request.user!.id;
    const language: Language = request.query.language === 'en' ? 'en' : 'ru';
    const { analysis: id } = request.query;
    try {
      const store = deps.analyses?.() ?? null;
      const analysis =
        typeof id === 'string'
          ? await store?.get(userId, id)
          : (await store?.list(userId, RECENT_ANALYSES))?.find((item) => item.status === 'ready');
      const found = analysis
        ? suggestedScenarios(
            await store!.opportunities(userId, analysis.id),
            language,
            deps.crmOpen?.(userId) ?? false,
          )
        : [];
      response.json({
        suggested: found.map(({ opportunityId, spec }) => ({
          id: opportunityId,
          ...scenarioView(spec, language),
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post(`${base}/draft`, async (request, response, next) => {
    const userId = request.user!.id;
    const parsed = draftSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(
        response,
        400,
        'invalid_request',
        `Опишите задачу словами: до ${REQUEST_CHARS} символов.`,
      );
      return;
    }
    const { request: words, language, agentId } = parsed.data;
    let current: ScenarioSpec | undefined;
    if (parsed.data.current !== undefined) {
      const checked = parseScenario(parsed.data.current);
      if (!checked.ok) {
        sendError(
          response,
          400,
          'invalid_scenario',
          'Сценарий, который вы меняете, повреждён. Соберите его заново.',
        );
        return;
      }
      current = checked.spec;
    }
    try {
      let business: string | undefined;
      if (agentId !== undefined) {
        const store = deps.solutions();
        const solution = await store?.getSolution(userId, agentId);
        if (!solution) {
          sendError(response, 404, 'not_found', 'Агент не найден.');
          return;
        }
        const version = await store!.getVersion(userId, agentId, solution.currentVersion);
        const config = version?.config;
        const purpose = config && 'purpose' in config ? config.purpose : '';
        business = [solution.name, purpose].filter(Boolean).join('. ');
      }
      const caller = deps.callerOf(userId);
      if (!caller) {
        sendError(response, 401, 'unauthorized', 'Сессия не найдена или истекла');
        return;
      }
      if (perMinute.isLimited(userId) || perDay.isLimited(userId)) {
        sendError(response, 429, 'too_many_requests', 'Слишком много попыток. Попробуйте позже.');
        return;
      }
      perMinute.record(userId);
      perDay.record(userId);

      // Человек закрыл страницу — модель дальше не нужна.
      const controller = new AbortController();
      response.on('close', () => {
        if (!response.writableEnded) controller.abort();
      });
      const built = await buildScenario({
        gateway: deps.gateway(),
        caller,
        taskId: `scenario-${randomUUID()}`,
        language,
        request: words,
        ...(business ? { business } : {}),
        ...(current ? { current } : {}),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!built.ok) {
        // Причины — коды и имена полей, без слов владельца.
        console.warn(`[scenarios] сборка не удалась: ${built.code}`);
        sendError(
          response,
          502,
          'draft_failed',
          'Не получилось собрать сценарий. Скажите короче или возьмите готовый.',
        );
        return;
      }
      response.json({
        scenario: built.scenario && scenarioView(built.scenario, language),
        cannot: built.cannot,
        question: built.question,
      });
    } catch (error) {
      next(error);
    }
  });

  // Раньше `/:id`: «forms» — не id сценария.
  if (deps.forms) addFormRoutes(router, deps.forms);
  if (deps.saved) addSavedScenarioRoutes(router, deps.saved);
  return router;
}
