/**
 * «Продажи» владельца (docs/SKILLS_V4.md, 2.1): доска сделок, правка, своя сделка, включение.
 *
 *   GET   /api/deals              — настройки, сделки доски и суммы по этапам
 *   PUT   /api/deals/settings     — включить или выключить, утренний список, валюта
 *   POST  /api/deals              — своя сделка
 *   GET   /api/deals/totals       — итоги за период: `?period=week`
 *   GET   /api/deals/crm          — подключена ли CRM и уходят ли туда сделки
 *   GET   /api/deals/crm/stages   — воронки CRM и соответствие этапов
 *   PUT   /api/deals/crm          — включить, выключить, этапы
 *   GET   /api/deals/:id          — сделка и её история
 *   PATCH /api/deals/:id          — правка владельца; `version` — та, что он видел
 *   DELETE /api/deals/:id/customer — стереть данные клиента (skills/customer-erase.ts)
 *
 * Только вошедшему, которому открыты умения (skills/switch.ts). Владелец — в каждом запросе к базе.
 */

import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import type { BuilderStore } from '../builder/store.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { crmUrl } from '../skills/crm-link.js';
import type { CrmSetup } from '../skills/crm-setup.js';
import type { CustomerErase } from '../skills/customer-erase.js';
import type { CustomerStore } from '../skills/customer-store.js';
import type { DealStore } from '../skills/deal-store.js';
import type { DebtCommands } from '../skills/debt-commands.js';
import {
  CUSTOMER_MAX,
  DEAL_STAGES,
  LOST_REASONS,
  NEXT_STEP_MAX,
  TITLE_MAX,
  newDeal,
  ownerEdited,
  type Deal,
} from '../skills/deals.js';
import { readPeriod } from '../skills/ledger.js';
import { CURRENCIES } from '../skills/money.js';
import type { SalesSummary } from '../skills/sales-totals.js';

export const DEAL_EDITS_PER_MINUTE = 60;
/** Больше не бывает и в тенге. */
const AMOUNT_MAX = 100_000_000_000;

export interface DealsRouterDeps {
  enabledFor: (userId: string) => boolean;
  store: () => DealStore | null;
  solutions: () => Pick<BuilderStore, 'getSolution'> | null;
  /** Передача сделок в amoCRM или Bitrix24 (skills/crm-setup.ts). */
  crm?: Pick<CrmSetup, 'view' | 'stages' | 'save'>;
  /** Итоги продаж (skills/sales-totals.ts). */
  totals?: Pick<SalesSummary, 'view'>;
  erase?: () => Pick<CustomerErase, 'byDeal'> | null;
  /** База клиентов: сделка из карточки клиента. */
  customers?: () => Pick<CustomerStore, 'get'> | null;
  /** Оплаченная сделка → приход в «Деньгах». */
  income?: {
    record: DebtCommands['recordDeal'];
    today: (userId: string) => Promise<string>;
  };
  now?: () => number;
}

const line = (max: number) => z.string().trim().min(1).max(max);
const day = z.iso.date();
const amount = z.number().positive().max(AMOUNT_MAX);
const fields = {
  title: line(TITLE_MAX),
  customerName: line(CUSTOMER_MAX).nullable(),
  customerContact: line(CUSTOMER_MAX).nullable(),
  amount: amount.nullable(),
  currency: z.enum(CURRENCIES),
  nextStep: line(NEXT_STEP_MAX).nullable(),
  nextStepOn: day.nullable(),
};
const patchSchema = z
  .strictObject({
    ...z.strictObject(fields).partial().shape,
    version: z.number().int().positive(),
    stage: z.enum(DEAL_STAGES).optional(),
    lostReason: z.enum(LOST_REASONS).optional(),
    /** Вместе с «Оплачено» — записать приход. */
    income: z.literal(true).optional(),
  })
  .refine(({ stage, lostReason }) => !lostReason || stage === 'lost')
  .refine(({ stage, income }) => !income || stage === 'won');
const createSchema = z.strictObject({
  ...z.strictObject(fields).partial().shape,
  title: fields.title,
  stage: z.enum(['new', 'talking', 'offered', 'agreed']).default('new'),
  agentId: z.string().max(100).optional(),
  customerId: z.string().max(100).optional(),
});
const settingsSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    digest: z.boolean().optional(),
    currency: z.enum(CURRENCIES).optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

const stageId = z.string().min(1).max(100);
const crmSchema = z.discriminatedUnion('enabled', [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({
    enabled: z.literal(true),
    pipelineId: z.number().int().min(0),
    stages: z.strictObject({
      new: stageId,
      talking: stageId,
      offered: stageId,
      agreed: stageId,
    }),
  }),
]);
/** Почему CRM не настроить: код → статус и слова. */
const CRM_REFUSALS: Record<string, [number, string]> = {
  disconnected: [409, 'CRM не подключена. Подключите её и вернитесь сюда.'],
  template_on: [
    409,
    'Включён шаблон «Заявка → amoCRM». Сначала выключите его: иначе по одной заявке будет две сделки.',
  ],
  stage_missing: [409, 'Этапы в CRM изменились. Обновите страницу и выберите заново.'],
  no_pipeline: [409, 'В CRM нет воронки с открытыми этапами.'],
};

/** Сделка для владельца: без служебных ключей. */
export function dealView(deal: Deal) {
  return {
    id: deal.id,
    agentId: deal.agentId,
    conversationId: deal.conversationId,
    source: deal.source,
    title: deal.title,
    customerName: deal.customerName,
    customerContact: deal.customerContact,
    customerId: deal.customerId,
    stage: deal.stage,
    stageBy: deal.stageBy,
    stageAt: deal.stageAt,
    amount: deal.amount,
    currency: deal.currency,
    nextStep: deal.nextStep,
    nextStepOn: deal.nextStepOn,
    lostReason: deal.lostReason,
    /** Та же сделка в CRM владельца. */
    crm: deal.crm && deal.crmRef ? { name: deal.crm, url: crmUrl(deal.crm, deal.crmRef) } : null,
    version: deal.version,
    createdAt: deal.createdAt,
  };
}

export function createDealsRouter(deps: DealsRouterDeps): Router {
  const router = Router();
  const base = '/deals';
  const now = deps.now ?? Date.now;
  const edits = new RateLimiter(60_000, DEAL_EDITS_PER_MINUTE, now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
      next();
      return;
    }
    response.status(503).json({
      error: {
        code: 'feature_unavailable',
        message: '«Продажи» пока недоступны.',
        details: { feature: 'skills' },
      },
    });
  });

  const on =
    (
      run: (
        userId: string,
        store: DealStore,
        request: Request,
        response: Response,
      ) => Promise<unknown>,
    ): RequestHandler =>
    (request: Request, response: Response, next: NextFunction) => {
      const store = deps.store();
      if (!store) {
        sendError(response, 503, 'deals_unavailable', '«Продажи» сейчас недоступны.');
        return;
      }
      if (request.method !== 'GET' && edits.hit(request.user!.id)) {
        sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
        return;
      }
      run(request.user!.id, store, request, response).catch(next);
    };
  const invalid = (response: Response) =>
    sendError(response, 400, 'invalid_request', 'Проверьте поля сделки.');
  const missing = (response: Response) =>
    sendError(response, 404, 'not_found', 'Сделка не найдена.');
  const at = () => new Date(now()).toISOString();

  const board = async (userId: string, store: DealStore) => {
    const [settings, { deals, totals }] = await Promise.all([
      store.settings(userId),
      store.board(userId),
    ]);
    return {
      enabled: settings.enabled,
      digest: settings.digest,
      currency: settings.currency,
      /** Прошлое уже разложено по этапам. */
      ready: settings.syncedUntil !== null,
      deals: deals.map(dealView),
      totals,
    };
  };

  router.get(
    base,
    on(async (userId, store, _request, response) => response.json(await board(userId, store))),
  );

  router.put(
    `${base}/settings`,
    on(async (userId, store, request, response) => {
      const body = settingsSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      await store.saveSettings(userId, body.data);
      response.json(await board(userId, store));
    }),
  );

  const { totals } = deps;
  if (totals) {
    router.get(
      `${base}/totals`,
      on(async (userId, _store, request, response) => {
        const period = readPeriod(request.query.period ?? 'week');
        const found = period && (await totals.view(userId, period));
        if (!found) return invalid(response);
        const { today, range } = found;
        response.json({ today, from: range.from, to: range.to, ...found.totals });
      }),
    );
  }

  const refused = (response: Response, code: string) => {
    const [status, message] = CRM_REFUSALS[code] ?? [502, 'CRM не ответила. Попробуйте позже.'];
    sendError(response, status, `crm_${code}`, message);
  };
  const { crm } = deps;
  if (crm) {
    router.get(
      `${base}/crm`,
      on(async (userId, _store, _request, response) => response.json(await crm.view(userId))),
    );
    router.get(
      `${base}/crm/stages`,
      on(async (userId, _store, _request, response) => {
        const result = await crm.stages(userId);
        if (!result.ok) return refused(response, result.code);
        response.json(result.value);
      }),
    );
    router.put(
      `${base}/crm`,
      on(async (userId, _store, request, response) => {
        const body = crmSchema.safeParse(request.body);
        if (!body.success) return invalid(response);
        const result = await crm.save(userId, body.data);
        if (!result.ok) return refused(response, result.code);
        response.json(await crm.view(userId));
      }),
    );
  }

  router.post(
    base,
    on(async (userId, store, request, response) => {
      const body = createSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const { agentId = null, customerId = null, stage, title, ...rest } = body.data;
      if (agentId !== null && !(await deps.solutions()?.getSolution(userId, agentId))) {
        return invalid(response);
      }
      const customer = customerId && (await deps.customers?.()?.get(userId, customerId));
      if (customerId && !customer) return invalid(response);
      if (customer) {
        rest.customerName ??= customer.name;
        rest.customerContact ??= customer.phone ?? customer.email;
      }
      const blank = newDeal(
        userId,
        {
          at: at(),
          agentId,
          conversationId: null,
          sourceKey: null,
          source: 'manual',
          title,
          name: null,
          contact: null,
        },
        stage,
        'owner',
      );
      const { currency } = await store.settings(userId);
      const deal: Deal = {
        ...ownerEdited(blank, rest, at(), currency),
        customerId,
        ownerFields: ['title', 'customer', 'amount', 'next_step'],
      };
      await store.create(deal);
      response.status(201).json({ deal: dealView(deal) });
    }),
  );

  router.get(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const deal = await store.get(userId, String(request.params.id));
      if (!deal) return missing(response);
      response.json({ deal: dealView(deal), history: await store.history(deal) });
    }),
  );

  router.patch(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const body = patchSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const { version, income, ...change } = body.data;
      const result = await store.edit(userId, String(request.params.id), change, version);
      if (result.ok) {
        const { record, today } = deps.income ?? {};
        const entry =
          income && record ? await record(userId, result.deal, await today!(userId)) : null;
        response.json({
          deal: dealView(result.deal),
          ...(income ? { recorded: entry !== null } : {}),
        });
        return;
      }
      if (result.why === 'missing') return missing(response);
      const [code, message] =
        result.why === 'chat_has_deal'
          ? ['chat_has_deal', 'В этом разговоре уже есть новая сделка. Продолжите в ней.']
          : ['deal_changed', 'Сделку уже изменили. Обновите страницу.'];
      sendError(response, 409, code, message);
    }),
  );

  router.delete(
    `${base}/:id/customer`,
    on(async (userId, _store, request, response) => {
      const erase = deps.erase?.();
      if (!erase) {
        return sendError(response, 503, 'deals_unavailable', '«Продажи» сейчас недоступны.');
      }
      const erased = await erase.byDeal(userId, String(request.params.id));
      if (!erased) return missing(response);
      response.json(erased);
    }),
  );

  return router;
}
