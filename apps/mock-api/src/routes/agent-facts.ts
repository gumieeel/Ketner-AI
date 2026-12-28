/**
 * «Что знает агент» (docs/CORE_V3.md, раздел 4): факты и правила, которые подтвердил владелец.
 *
 *   GET    /api/solutions/:id/facts                  — предложения и действующие
 *   POST   /api/solutions/:id/facts                  — добавить самому
 *   PUT    /api/solutions/:id/facts/:factId          — изменить действующий
 *   DELETE /api/solutions/:id/facts/:factId          — забыть
 *   POST   /api/solutions/:id/facts/:factId/decision — «Запомнить» (можно с поправкой) или «Нет»
 *
 * Чужой агент — 404: владелец проверяется до любого обращения к фактам.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { BuilderStore } from '../builder/store.js';
import type { Solution } from '../builder/types.js';
import {
  ACTIVE_FACTS_MAX,
  FACT_MAX,
  factText,
  type FactChange,
  type FactStore,
} from '../knowledge/facts.js';
import { settingsHint } from '../knowledge/learn.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';

export const FACT_CHANGES_PER_MINUTE = 30;

export interface AgentFactsDeps {
  facts: () => FactStore | null;
  solutions: () => Pick<BuilderStore, 'getSolution'> | null;
  /** Открыто вместе со сценариями (scenarios/switch.ts). */
  enabledFor: (userId: string) => boolean;
  now?: () => number;
}

const text = z.string().max(2_000).transform(factText).pipe(z.string().min(1).max(FACT_MAX));
const addSchema = z.strictObject({ kind: z.enum(['fact', 'rule']).default('fact'), text });
const editSchema = z.strictObject({ text });
const decisionSchema = z.discriminatedUnion('remember', [
  z.strictObject({ remember: z.literal(true), text: text.optional() }),
  z.strictObject({ remember: z.literal(false) }),
]);

export function createAgentFactsRouter(deps: AgentFactsDeps): Router {
  const router = Router();
  const base = '/solutions/:id/facts';
  const changes = new RateLimiter(60_000, FACT_CHANGES_PER_MINUTE, deps.now);

  const missing = (response: Response) =>
    sendError(response, 404, 'not_found', 'Не найдено. Обновите страницу.');
  const invalid = (response: Response) =>
    sendError(response, 400, 'invalid_request', `Напишите одну фразу, до ${FACT_MAX} знаков.`);
  const answer = (response: Response, result: FactChange, status = 200) => {
    if (result === 'missing') return missing(response);
    if (result === 'exists') {
      return sendError(response, 409, 'fact_exists', 'Агент это уже знает.');
    }
    if (result === 'full') {
      const message = `Агент помнит до ${ACTIVE_FACTS_MAX} фактов. Удалите ненужные.`;
      return sendError(response, 409, 'too_many_facts', message);
    }
    response.status(status).json({ fact: result });
  };

  type Handler = (
    context: {
      store: FactStore;
      userId: string;
      agent: Solution;
      agentId: string;
      factId: string;
    },
    request: Request,
    response: Response,
  ) => Promise<void>;
  const on = (run: Handler) => (request: Request, response: Response, next: NextFunction) => {
    const handle = async () => {
      const userId = request.user!.id;
      const agentId = String(request.params.id);
      const store = deps.facts();
      const solutions = deps.solutions();
      if (!deps.enabledFor(userId) || !store || !solutions) {
        const message = 'Эта страница пока недоступна.';
        return sendError(response, 503, 'feature_unavailable', message);
      }
      const agent = await solutions.getSolution(userId, agentId);
      if (agent?.type !== 'customer_bot') return missing(response);
      if (request.method !== 'GET' && changes.hit(userId)) {
        return sendError(response, 429, 'rate_limited', 'Слишком часто. Подождите минуту.');
      }
      const factId = String(request.params.factId);
      await run({ store, userId, agent, agentId, factId }, request, response);
    };
    handle().catch(next);
  };

  router.get(
    base,
    requireAuth,
    on(async ({ store, userId, agent }, _request, response) => {
      const facts = await store.list(userId, agent.id);
      response.json({
        // `settings` — за этим следят настройки записи: одного факта мало.
        facts: facts.map((fact) => ({ ...fact, settings: settingsHint(fact.text, agent.bot) })),
        limit: ACTIVE_FACTS_MAX,
      });
    }),
  );
  router.post(
    base,
    requireAuth,
    on(async ({ store, userId, agentId }, request, response) => {
      const body = addSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      answer(response, await store.add({ userId, agentId, ...body.data, source: 'manual' }), 201);
    }),
  );
  router.put(
    `${base}/:factId`,
    requireAuth,
    on(async ({ store, userId, agentId, factId }, request, response) => {
      const body = editSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      answer(response, await store.edit(userId, agentId, factId, body.data.text));
    }),
  );
  router.delete(
    `${base}/:factId`,
    requireAuth,
    on(async ({ store, userId, agentId, factId }, _request, response) => {
      if (!(await store.remove(userId, agentId, factId))) return missing(response);
      response.status(204).end();
    }),
  );
  router.post(
    `${base}/:factId/decision`,
    requireAuth,
    on(async ({ store, userId, agentId, factId }, request, response) => {
      const body = decisionSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      if (body.data.remember) {
        return answer(response, await store.accept(userId, agentId, factId, body.data.text));
      }
      if (!(await store.dismiss(userId, agentId, factId))) return missing(response);
      response.status(204).end();
    }),
  );
  return router;
}
