/**
 * API анализа задач (платформа решений, этап 2; docs/PRODUCT_ARCHITECTURE.md, раздел 5).
 *
 *   GET  /api/analyses/offer          что доступно сейчас: бесплатный анализ, цены за кредиты
 *   POST /api/analyses                создать анализ (Idempotency-Key — повтор вернёт тот же)
 *   GET  /api/analyses                анализы владельца
 *   GET  /api/analyses/:id            статус, контекст, вопросы, отчёт
 *   PATCH /api/analyses/:id           «Сохранить анализ» (`{ saved }`, только после входа)
 *   DELETE /api/analyses/:id          удалить анализ (не во время этапа)
 *   PUT  /api/analyses/:id/answers    черновик ответов (без вызова модели)
 *   POST /api/analyses/:id/continue   ответы на вопросы и поиск возможностей; после отчёта —
 *                                     повторный поиск, только если ответы изменились (за кредиты)
 *   POST /api/analyses/:id/retry      повторить упавший этап
 *   POST /api/analyses/:id/opportunities/:oppId/plan   план внедрения возможности
 *   GET  /api/analyses/:id/plans/:planId               план
 *   PATCH /api/analyses/:id/plans/:planId/steps/:stepId статус шага `{ status }`
 *   POST /api/analyses/:id/plans/:planId/retry         повторить упавший план
 *   PATCH /api/analyses/:id/profile   правка профиля бизнеса (без модели; смета пересчитывается)
 *   POST /api/analyses/:id/requests   «Запросить точную смету»: заявка со снимком сметы (вход)
 *
 * Доступно гостю с `X-Guest-Id` (весь анализ и отчёт, решение владельца) и вошедшему пользователю.
 * Чужой анализ — 404. Без включённого DISCOVERY_ENABLED маршрутов нет (404).
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { AIGateway } from '../ai/gateway.js';
import { config, type AiConfig } from '../config.js';
import { sendError } from '../middleware/errors.js';
import { readGuestId } from '../middleware/guest.js';
import { RateLimiter, clientIp } from '../middleware/rate-limit.js';
import { resolveChatIdentity } from '../services/chat-identity.js';
import { EntitlementService } from '../services/entitlement.js';
import type { CreditService } from '../services/credits.js';
import type { SubscriptionStore } from '../store/subscription-store.js';
import type { UsageStore } from '../store/usage-store.js';
import { usageStore as defaultUsageStore } from '../store/index.js';
import type { UserStore } from '../store/user-store.js';
import type { Language } from '../types.js';
import {
  CREATES_PER_MINUTE,
  GUEST_MISSES_PER_MINUTE_PER_IP,
  hashIp,
  isYoungAccount,
} from '../discovery/limits.js';
import { getDiscoveryStores, type DiscoveryStores } from '../discovery/runtime.js';
import {
  answersBodySchema,
  answersDraftBodySchema,
  createAnalysisBodySchema,
  planStepBodySchema,
} from '../discovery/schemas.js';
import { chargedCredits, DiscoveryService, type DiscoveryCaller } from '../discovery/service.js';
import type { Analysis, Opportunity, Plan } from '../discovery/types.js';
import { CREDITS_PER_USD } from '../services/entitlement.js';
import { businessProfileEditSchema, monthlyVolume } from '../discovery/profile.js';
import { pricingServiceFor } from '../pricing/runtime.js';
import type { PricingService } from '../pricing/service.js';
import { publicRequest } from '../pricing/views.js';
import { deliveryOf } from '../pricing/delivery.js';
import { z } from 'zod';
import { allowanceOver, type BuildAllowance } from '../billing/build-allowance.js';
import {
  accountTiers as defaultAccountTiers,
  type AccountTiers,
} from '../billing/account-tiers.js';
import {
  OWN_SERVICES,
  isOwnService,
  ownServiceOffers,
  withOwnAccess,
} from '../discovery/own-services.js';
import { skillsOpenTo } from '../skills/switch.js';
import { waitlistCapabilityOf, type WaitlistStore } from '../discovery/waitlist.js';
import { RECIPES } from '../discovery/analysis-map.js';
import { siteReview } from '../discovery/site-facts.js';
import { isAdminUser } from '../services/vip.js';

export interface AnalysesRouterDeps {
  ai: AiConfig;
  /** Тарифы аккаунтов (P3): лимит создания по тарифу; по умолчанию — общее хранилище. */
  accountTiers?: AccountTiers;
  /** Общий бесплатный лимит создания и проверки (routes/index.ts); нет — свой над хранилищами. */
  allowance?: BuildAllowance;
  userStore?: UserStore;
  subscriptionStore?: SubscriptionStore;
  usageStore?: UsageStore;
  credits?: CreditService;
  gateway?: AIGateway;
  enabled?: boolean;
  /** Хранилища; по умолчанию — из discovery/runtime.ts. */
  stores?: () => DiscoveryStores | null;
  githubConnected?: (userId: string) => boolean;
  freeDailyUsd?: number;
  budgetTimeZone?: string;
  now?: () => Date;
  /** Готовый сервис (тесты). */
  service?: DiscoveryService;
  /** Лист ожидания «Хочу это»: флаг `wanted` у возможностей «скоро». */
  waitlist?: WaitlistStore;
  /** Открыты ли разделы Ketner тому, кто смотрит; по умолчанию — `SKILLS` (skills/switch.ts). */
  ownServicesOpen?: (caller: DiscoveryCaller) => boolean;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,100}$/;

/** Заявка на точную смету: какая смета (`opp:<id>` или `combined`), контакт и пожелания. */
const requestBodySchema = z.object({
  scopeKey: z.string().regex(/^(combined|opp:[A-Za-z0-9-]{1,64})$/),
  message: z.string().trim().max(2000).default(''),
  contact: z.object({
    name: z.string().trim().min(1).max(100),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9 ()-]{6,24}$/),
  }),
});

/** Публичный вид анализа: без id владельца, хеша адреса и ключа идемпотентности. */
/**
 * Статус возможности для отчёта — один источник правды для счётчика, метки, кнопки и блоков
 * (docs/ANALYSIS_V2.md, раздел 3.3):
 * - `now` — есть готовая автоматизация, которую человек запустит сам;
 * - `team` — работу делает команда Ketner (правила pricing/delivery.ts), без цены;
 * - `soon` — всё остальное: Ketner пока этого не умеет.
 */
export type LaunchStatus = 'now' | 'soon' | 'team';

export function launchOf(
  item: Pick<Opportunity, 'recipe' | 'feasibilityStatus'>,
  team: boolean,
): LaunchStatus {
  // Раздел Ketner работает сам: команда его не настраивает.
  if (isOwnService(item.recipe)) return item.feasibilityStatus === 'not_supported' ? 'soon' : 'now';
  if (item.recipe && RECIPES[item.recipe].available && item.feasibilityStatus !== 'not_supported')
    return 'now';
  return team ? 'team' : 'soon';
}

/**
 * Группы отчёта (docs/ANALYSIS_V2.md, 3.1):
 * - `main` — «Главное, что стоит автоматизировать»: до трёх возможностей по ценности для этого
 *   бизнеса (`valueRank` 1–3), в том числе «скоро»;
 * - `today` — «Можно запустить сегодня»: всё остальное со статусом «сейчас»;
 * - `other` — «Что ещё можно сделать».
 * У анализа без оценки ценности (до B3) групп нет (`null`): отчёт показывает прежний список.
 */
export type ReportGroup = 'main' | 'today' | 'other';

function withGroups<T extends { id: string; valueRank: number | null; launch: LaunchStatus }>(
  items: T[],
): Array<T & { group: ReportGroup | null }> {
  const ranked = items
    .filter((item) => item.valueRank !== null)
    .sort((a, b) => a.valueRank! - b.valueRank!);
  if (ranked.length === 0) return items.map((item) => ({ ...item, group: null }));
  const top = ranked.filter((item) => item.valueRank! <= 3).slice(0, 3);
  const main = new Set((top.length > 0 ? top : ranked.slice(0, 1)).map((item) => item.id));
  return items.map((item) => ({
    ...item,
    group: (main.has(item.id) ? 'main' : item.launch === 'now' ? 'today' : 'other') as ReportGroup,
  }));
}

/**
 * «Разбор сайта»: сначала находки модели с проверенной цитатой (до трёх), затем правила сервера по
 * фактам; всего не больше шести, без повторов одной страницы с одним текстом.
 */
function reviewOf(
  analysis: Analysis,
  pages: string[],
  facts: NonNullable<Extract<NonNullable<Analysis['source']>, { ok: true }>['facts']>,
) {
  const fromModel = (analysis.context?.siteFindings ?? [])
    .slice(0, 3)
    .map((finding) => ({ rule: 'site_finding', text: finding.issue, page: finding.page }));
  const fromRules = siteReview(
    facts,
    pages,
    analysis.context?.profile?.industry ?? null,
    analysis.language,
  ).map(({ rule, text, page }) => ({ rule: rule as string, text, page }));
  const seen = new Set<string>();
  return [...fromModel, ...fromRules]
    .filter((item) => {
      const key = `${item.page}|${item.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 6);
}

export function publicAnalysis(
  analysis: Analysis,
  opportunities: Opportunity[] = [],
  options: {
    teamIds?: ReadonlySet<string>;
    /** Возможности листа ожидания, которые отметил этот аккаунт. */
    wanted?: ReadonlySet<string>;
    /** Смотрит администратор: показать модель поиска возможностей. */
    showModel?: boolean;
    /** Разделы Ketner (CRM, деньги, документы…) открыты тому, кто смотрит. */
    ownServices?: boolean;
  } = {},
) {
  const ownOpen = options.ownServices ?? false;
  const stage = (name: 'context' | 'discovery') => {
    const run = analysis.stages[name];
    if (!run) return null;
    return {
      status: run.status,
      model: run.model ?? null,
      attempts: run.attempts,
      error: run.error ?? null,
      startedAt: run.startedAt ?? null,
      finishedAt: run.finishedAt ?? null,
    };
  };
  return {
    id: analysis.id,
    status: analysis.status,
    mode: analysis.mode,
    /** Строка «какая модель искала возможности» — только администраторам (B7). */
    showModel: options.showModel ?? false,
    language: analysis.language,
    guest: analysis.guest,
    inputText: analysis.inputText,
    context: analysis.context ? { ...analysis.context, questions: undefined } : null,
    questions: analysis.questions,
    answers: analysis.answers,
    summary: analysis.summary,
    /** Карта анализа: пять областей и что в каждой нашлось (null — анализ не готов или старый). */
    coverage: analysis.coverage ?? null,
    /** Прочитанный сайт: адрес и название, без сохранённого текста страницы. */
    source: analysis.source
      ? analysis.source.ok
        ? {
            url: analysis.source.url,
            ok: true,
            title: analysis.source.title,
            // Прочитанные страницы и «Разбор сайта» (правила сервера по фактам, site-facts.ts).
            pages: (analysis.source.pages ?? []).map((page) => page.path),
            review: analysis.source.pages
              ? reviewOf(
                  analysis,
                  analysis.source.pages.map((page) => page.path),
                  analysis.source.facts ?? [],
                )
              : [],
          }
        : { url: analysis.source.url, ok: false, reason: analysis.source.reason }
      : null,
    saved: analysis.saved,
    stages: { context: stage('context'), discovery: stage('discovery') },
    opportunities: withGroups(
      [...opportunities]
        .sort((a, b) => a.priority - b.priority)
        // У возможностей до этапа A области и рецепта нет — отдаём null, а не пропуск поля.
        .map(({ ownerId: _owner, analysisId: _analysis, ...stored }) => {
          const item = withOwnAccess(stored, ownOpen, analysis.language);
          const launch = launchOf(item, options.teamIds?.has(item.id) ?? false);
          // «Хочу это» — только у «скоро» и только для возможности из листа ожидания (4.2).
          const waitlist = launch === 'soon' ? waitlistCapabilityOf(item.requires) : null;
          return {
            ...item,
            area: item.area ?? null,
            // Рецепт, который сейчас недоступен (личный помощник при закрытом чате), не предлагается и
            // в анализах, сохранённых раньше.
            recipe: item.recipe && RECIPES[item.recipe].available ? item.recipe : null,
            /** Раздел Ketner, который решает задачу: название и страница; null — не раздел. */
            section: isOwnService(item.recipe)
              ? {
                  name: OWN_SERVICES[item.recipe].name[analysis.language],
                  path: OWN_SERVICES[item.recipe].path,
                }
              : null,
            launch,
            waitlist,
            wanted: waitlist !== null && (options.wanted?.has(waitlist) ?? false),
            lostNow: item.lostNow ?? null,
            flow: item.flow ?? null,
            valueRank: item.valueRank ?? null,
            valueReason: item.valueReason ?? '',
          };
        }),
    ),
    /** Подходящие разделы Ketner, которых нет среди возможностей, с причиной (own-services.ts). */
    ownServices: ownServiceOffers(analysis, opportunities, ownOpen),
    cost: {
      /** Списано с кредитов пользователя (0 у бесплатного анализа). */
      chargedCredits: chargedCredits(analysis),
      /** Бесплатный анализ оплатил сервис. */
      sponsored: analysis.mode === 'free',
    },
    createdAt: analysis.createdAt,
    updatedAt: analysis.updatedAt,
  };
}

/** Публичный вид плана: без id владельца и служебных полей запуска. */
export function publicPlan(plan: Plan) {
  return {
    id: plan.id,
    analysisId: plan.analysisId,
    opportunityId: plan.opportunityId,
    opportunityTitle: plan.opportunityTitle,
    kind: plan.kind,
    status: plan.status,
    summary: plan.summary,
    steps: plan.steps,
    risks: plan.risks,
    successCriteria: plan.successCriteria,
    model: plan.run.model ?? null,
    error: plan.run.error ?? null,
    cost: {
      chargedCredits: Math.round(plan.run.creditsUsd * CREDITS_PER_USD * 10) / 10,
      sponsored: plan.sponsored,
    },
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

function languageOf(request: Request): Language {
  const fromBody = (request.body as { language?: unknown } | undefined)?.language;
  if (fromBody === 'en' || fromBody === 'ru') return fromBody;
  return String(request.headers['accept-language'] ?? '')
    .toLowerCase()
    .startsWith('en')
    ? 'en'
    : 'ru';
}

export function createAnalysesRouter(deps: AnalysesRouterDeps): Router {
  const router = Router();
  const ownServicesOpen = deps.ownServicesOpen ?? skillsOpenTo;
  const enabled = deps.enabled ?? config.discoveryEnabled;
  const stores = deps.stores ?? getDiscoveryStores;
  const createLimiter = new RateLimiter(60_000, CREATES_PER_MINUTE);
  const actionLimiter = new RateLimiter(60_000, 20);
  const draftLimiter = new RateLimiter(60_000, 60);
  const guestMissLimiter = new RateLimiter(60_000, GUEST_MISSES_PER_MINUTE_PER_IP);

  /**
   * Перебор чужих гостевых id: промахи гостя (чужой или несуществующий анализ, пустой список)
   * считаются по адресу, и после потолка чтение с этого адреса на минуту закрыто. Обычный гость
   * почти не промахивается, поэтому опрос статуса и общий IP мобильного оператора не страдают.
   * false — ответ 429 уже отправлен.
   */
  /** Отметки «Хочу это» аккаунта; у гостя их нет. */
  const wantedOf = (caller: DiscoveryCaller): ReadonlySet<string> =>
    caller.guest || !deps.waitlist ? new Set() : deps.waitlist.wantedBy(caller.userId);
  const missKey = (caller: DiscoveryCaller) =>
    caller.guest && caller.ipHash ? `miss:${caller.ipHash}` : null;
  const allowGuestRead = (
    request: Request,
    response: Response,
    caller: DiscoveryCaller,
  ): boolean => {
    const key = missKey(caller);
    if (!key || !guestMissLimiter.isLimited(key)) return true;
    response.setHeader('Retry-After', String(guestMissLimiter.retryAfterSec(key)));
    sendError(
      response,
      429,
      'too_many_requests',
      languageOf(request) === 'en'
        ? 'Too many requests. Wait a minute.'
        : 'Слишком много запросов. Подождите минуту.',
    );
    return false;
  };
  const recordGuestMiss = (caller: DiscoveryCaller) => {
    const key = missKey(caller);
    if (key) guestMissLimiter.record(key);
  };
  let service: DiscoveryService | null = deps.service ?? null;

  const gateway =
    deps.gateway ??
    new AIGateway({
      usageStore: deps.usageStore ?? defaultUsageStore,
      aiConfig: deps.ai,
      ...(deps.credits ? { credits: deps.credits } : {}),
    });

  /** Сервис создаётся при первом запросе: хранилища появляются после подключения к базе. */
  const getService = (): DiscoveryService | null => {
    if (service) return service;
    const ready = stores();
    if (!ready) return null;
    service = new DiscoveryService({
      store: ready.store,
      budget: ready.budget,
      gateway,
      // Платные анализы платит бесплатный лимит создания и проверки (раздел 4 проекта цен).
      allowance:
        deps.allowance ??
        allowanceOver(stores, {
          tierOf: (userId) => (deps.accountTiers ?? defaultAccountTiers).tierOf(userId),
          onTrial: (userId) => (deps.accountTiers ?? defaultAccountTiers).onTrial(userId),
        }),
      userCapabilities: (caller) => ({
        hasPurchasedCredits: !caller.guest && (deps.credits?.hasPurchased(caller.userId) ?? false),
        githubConnected: !caller.guest && (deps.githubConnected?.(caller.userId) ?? false),
      }),
      ownServicesOpen,
      workCatalog: async (language) => {
        const pricing = pricingServiceFor(ready);
        if (!pricing) throw new Error('pricing unavailable');
        return pricing.catalogPrompt(language);
      },
      freeDailyUsd: deps.freeDailyUsd ?? config.discovery.freeDailyUsd,
      budgetTimeZone: deps.budgetTimeZone ?? config.discovery.budgetTimeZone,
      ...(deps.now ? { now: deps.now } : {}),
    });
    return service;
  };

  router.use((request: Request, response: Response, next: NextFunction) => {
    if (!enabled) {
      sendError(
        response,
        404,
        'not_found',
        `Эндпоинт ${request.method} ${request.originalUrl} не найден`,
      );
      return;
    }
    next();
  });

  /** Личность — только из сессии или гостевого id; поля тела запроса на неё не влияют. */
  const resolveCaller = (
    request: Request,
    response: Response,
  ): { caller: DiscoveryCaller; email: string | null } | null => {
    const sessionUser = request.user;
    const ip = clientIp(request);
    const ipHash = ip ? hashIp(ip, config.betterAuthSecret) : null;
    if (!sessionUser) {
      const guestId = readGuestId(request);
      if (!guestId) {
        sendError(response, 400, 'invalid_guest_id', 'Не передан корректный идентификатор гостя');
        return null;
      }
      return {
        caller: {
          userId: guestId,
          plan: 'free',
          isVip: false,
          anonymous: true,
          guest: true,
          ipHash,
          ipLimited: true,
        },
        email: null,
      };
    }
    const stored = deps.userStore?.findById(sessionUser.id) ?? null;
    const identity = resolveChatIdentity({
      sessionUser,
      storedUser: stored,
      subscription: deps.subscriptionStore?.get(sessionUser.id),
      anonymousUserId: sessionUser.id,
      anonymousPlan: config.demoPlan,
      allowAnonymous: false,
    });
    if (!identity.ok) {
      sendError(response, identity.status, identity.code, identity.message);
      return null;
    }
    return {
      caller: {
        userId: identity.userId,
        plan: EntitlementService.resolveEffectivePlan(
          identity.plan,
          identity.email,
          identity.isVip,
        ),
        ...(identity.email ? { email: identity.email } : {}),
        isVip: identity.isVip,
        anonymous: false,
        guest: false,
        ipHash,
        ipLimited: isYoungAccount(stored?.createdAt ?? sessionUser.createdAt, Date.now()),
      },
      email: identity.email ?? null,
    };
  };

  const withService = (response: Response): DiscoveryService | null => {
    const ready = getService();
    if (!ready) {
      sendError(
        response,
        503,
        'discovery_unavailable',
        'Анализ задач временно недоступен. Чат и остальные разделы работают.',
      );
    }
    return ready;
  };

  const sendServiceError = (
    response: Response,
    error: { status: number; code: string; message: string; details?: Record<string, unknown> },
  ) => {
    response.status(error.status).json({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
  };

  const requestLimiter = new RateLimiter(60 * 60_000, 10);
  const profileLimiter = new RateLimiter(60_000, 30);

  /**
   * Какие возможности делает команда Ketner: по сметам сервера (pricing/), вид поставки `team`.
   * Цены в ответ анализа не попадают (решение владельца от 27.11.2026, docs/ANALYSIS_V2.md, 3.3):
   * сметы считаются и хранятся на сервере, отчёт показывает только статус. Сбой смет не ломает
   * показ анализа — тогда статус `team` не ставится, ошибка — в журнале сервера.
   */
  const teamIdsOf = async (
    analysis: Analysis,
    opportunities: Opportunity[],
  ): Promise<Set<string>> => {
    const team = new Set<string>();
    if (analysis.status !== 'ready') return team;
    const pricing: PricingService | null = pricingServiceFor(stores());
    if (!pricing) return team;
    try {
      const rows = await pricing.estimatesFor(analysis, opportunities);
      const context = {
        catalogPositions: analysis.context?.profile?.catalogPositions ?? null,
        monthlyRequests: monthlyVolume(analysis.context?.profile),
      };
      for (const row of rows ?? []) {
        if (row.scope !== 'opportunity') continue;
        if (deliveryOf(row.result, context, analysis.language).kind !== 'team') continue;
        for (const id of row.opportunityIds) team.add(id);
      }
    } catch (error) {
      console.error('[analyses] сметы для статуса «с командой» не посчитаны', error);
    }
    return team;
  };
  /** Есть ли у вошедшего человека платный тариф: для статуса «С командой Ketner». */
  const paidTierOf = (caller: DiscoveryCaller): boolean =>
    !caller.guest && (deps.accountTiers ?? defaultAccountTiers).tierOf(caller.userId) !== null;
  /** Тариф — пробный период: помощь команды в него не входит, а цена после него важна. */
  const trialOf = (caller: DiscoveryCaller): boolean =>
    !caller.guest && (deps.accountTiers ?? defaultAccountTiers).onTrial(caller.userId);

  router.get('/offer', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    const language = languageOf(request);
    response.json(await ready.offer(resolved.caller, language));
  });

  router.post('/', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    const language = languageOf(request);
    const parsed = createAnalysisBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const tooLong = issue?.message === 'text_too_long';
      const tooShort = issue?.message === 'text_too_short';
      sendError(
        response,
        tooLong ? 413 : 400,
        tooLong ? 'text_too_long' : tooShort ? 'text_too_short' : 'validation_failed',
        tooLong
          ? language === 'en'
            ? 'The description is longer than 8,000 characters.'
            : 'Описание длиннее 8 000 символов.'
          : tooShort
            ? language === 'en'
              ? 'Describe the task in at least a couple of sentences.'
              : 'Опишите задачу хотя бы парой предложений.'
            : language === 'en'
              ? 'Invalid request.'
              : 'Некорректный запрос.',
      );
      return;
    }
    const rawKey = request.headers['idempotency-key'];
    const key = typeof rawKey === 'string' && IDEMPOTENCY_KEY.test(rawKey) ? rawKey : null;
    if (rawKey !== undefined && !key) {
      sendError(
        response,
        400,
        'invalid_idempotency_key',
        'Idempotency-Key: 8–100 символов A-Z, a-z, 0-9, _ и -',
      );
      return;
    }
    const limiterKey = resolved.caller.userId;
    if (createLimiter.hit(limiterKey)) {
      response.setHeader('Retry-After', String(createLimiter.retryAfterSec(limiterKey)));
      sendError(
        response,
        429,
        'too_many_requests',
        parsed.data.language === 'en'
          ? 'Too many analyses in a row. Wait a minute.'
          : 'Слишком много анализов подряд. Подождите минуту.',
      );
      return;
    }
    const result = await ready.create({
      caller: resolved.caller,
      email: resolved.email,
      text: parsed.data.text,
      language: parsed.data.language,
      ...(parsed.data.mode ? { mode: parsed.data.mode } : {}),
      ...(parsed.data.confirm !== undefined ? { confirm: parsed.data.confirm } : {}),
      idempotencyKey: key,
    });
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response
      .status(result.duplicate ? 200 : 202)
      .json({ analysis: publicAnalysis(result.analysis) });
  });

  router.get('/', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (!allowGuestRead(request, response, resolved.caller)) return;
    // Анализы, начатые в этом браузере до входа или регистрации, переходят в аккаунт.
    if (!resolved.caller.guest)
      await ready.claimAllGuest(resolved.caller.userId, readGuestId(request));
    const items = await ready.list(resolved.caller.userId);
    if (items.length === 0) recordGuestMiss(resolved.caller);
    response.json({
      analyses: items.map((item) => ({
        id: item.id,
        status: item.status,
        mode: item.mode,
        title: item.context?.domain ?? item.inputText.slice(0, 80),
        excerpt: item.inputText.slice(0, 160),
        saved: item.saved,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
    });
  });

  router.get('/:id', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (!allowGuestRead(request, response, resolved.caller)) return;
    const id = String(request.params.id);
    // Анализ, начатый гостем в этом браузере до входа, переходит в аккаунт.
    if (!resolved.caller.guest)
      await ready.claimGuest(resolved.caller.userId, readGuestId(request), id);
    const found = await ready.get(resolved.caller.userId, id);
    if (!found) {
      recordGuestMiss(resolved.caller);
      sendError(response, 404, 'analysis_not_found', `Анализ ${id} не найден`);
      return;
    }
    response.json({
      analysis: publicAnalysis(found.analysis, found.opportunities, {
        teamIds: await teamIdsOf(found.analysis, found.opportunities),
        wanted: wantedOf(resolved.caller),
        showModel: isAdminUser(request.user),
        ownServices: ownServicesOpen(resolved.caller),
      }),
      paidTier: paidTierOf(resolved.caller),
      trial: trialOf(resolved.caller),
      // Цена обновления анализа при изменении ответов — до запуска, как у моделей чата.
      rerun:
        found.analysis.status === 'ready' && found.analysis.questions.length > 0
          ? ready.rerunQuote(found.analysis, resolved.caller)
          : null,
      // Цена повтора упавшего этапа.
      retry: ready.retryQuote(found.analysis, resolved.caller),
      // Планы внедрения: что уже составлено и что доступно (бесплатный краткий, цена полного).
      plans:
        found.analysis.status === 'ready'
          ? {
              offer: ready.planOffer(found.analysis, resolved.caller),
              items: (await ready.plansOf(resolved.caller.userId, id)).map((plan) => ({
                id: plan.id,
                opportunityId: plan.opportunityId,
                kind: plan.kind,
                status: plan.status,
              })),
            }
          : null,
    });
  });

  router.patch('/:id/profile', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (profileLimiter.hit(resolved.caller.userId)) {
      sendError(
        response,
        429,
        'too_many_requests',
        'Слишком много запросов подряд. Подождите минуту.',
      );
      return;
    }
    const parsed = z.object({ profile: businessProfileEditSchema }).safeParse(request.body);
    if (!parsed.success) {
      sendError(response, 400, 'validation_failed', 'Профиль заполнен неверно.');
      return;
    }
    const id = String(request.params.id);
    const result = await ready.updateProfile(resolved.caller, id, parsed.data.profile);
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    const opportunities = await ready.get(resolved.caller.userId, id);
    const list = opportunities?.opportunities ?? [];
    response.json({
      analysis: publicAnalysis(result.analysis, list, {
        teamIds: await teamIdsOf(result.analysis, list),
        wanted: wantedOf(resolved.caller),
        showModel: isAdminUser(request.user),
        ownServices: ownServicesOpen(resolved.caller),
      }),
      paidTier: paidTierOf(resolved.caller),
      trial: trialOf(resolved.caller),
    });
  });

  router.post('/:id/requests', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (resolved.caller.guest) {
      sendError(
        response,
        401,
        'login_required',
        'Войдите, чтобы отправить заявку: так вы сможете следить за её статусом.',
      );
      return;
    }
    const pricing = pricingServiceFor(stores());
    if (!pricing) {
      sendError(response, 503, 'pricing_unavailable', 'Заявки временно недоступны.');
      return;
    }
    const key = request.header('Idempotency-Key') ?? null;
    if (key !== null && !IDEMPOTENCY_KEY.test(key)) {
      sendError(response, 400, 'invalid_idempotency_key', 'Некорректный Idempotency-Key');
      return;
    }
    const parsed = requestBodySchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(response, 400, 'validation_failed', 'Укажите имя и телефон для связи.');
      return;
    }
    if (requestLimiter.hit(resolved.caller.userId)) {
      sendError(response, 429, 'too_many_requests', 'Слишком много заявок. Попробуйте позже.');
      return;
    }
    const id = String(request.params.id);
    await ready.claimGuest(resolved.caller.userId, readGuestId(request), id);
    const found = await ready.get(resolved.caller.userId, id);
    if (!found) {
      sendError(response, 404, 'analysis_not_found', `Анализ ${id} не найден`);
      return;
    }
    const result = await pricing.createRequest({
      userId: resolved.caller.userId,
      email: resolved.email,
      analysis: found.analysis,
      opportunities: found.opportunities,
      scopeKey: parsed.data.scopeKey,
      message: parsed.data.message,
      contact: parsed.data.contact,
      idempotencyKey: key,
    });
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    // Анализ, по которому отправлена заявка, сохраняется в аккаунте.
    if (!found.analysis.saved) await ready.setSaved(resolved.caller, id, true);
    response.status(result.duplicate ? 200 : 201).json({ request: publicRequest(result.request) });
  });

  router.patch('/:id', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    const saved = (request.body as { saved?: unknown } | undefined)?.saved;
    if (typeof saved !== 'boolean') {
      sendError(response, 400, 'validation_failed', 'Ожидается { saved: true | false }.');
      return;
    }
    const result = await ready.setSaved(resolved.caller, String(request.params.id), saved);
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response.json({ analysis: publicAnalysis(result.analysis) });
  });

  router.delete('/:id', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (actionLimiter.hit(resolved.caller.userId)) {
      sendError(
        response,
        429,
        'too_many_requests',
        'Слишком много запросов подряд. Подождите минуту.',
      );
      return;
    }
    const result = await ready.remove(resolved.caller, String(request.params.id));
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response.status(204).end();
  });

  router.put('/:id/answers', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    // Черновик сохраняется по мере ввода: лимит выше, чем у действий с моделью.
    if (draftLimiter.hit(resolved.caller.userId)) {
      sendError(
        response,
        429,
        'too_many_requests',
        'Слишком много запросов подряд. Подождите минуту.',
      );
      return;
    }
    const parsed = answersDraftBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      sendError(response, 400, 'validation_failed', 'Некорректные ответы.');
      return;
    }
    const result = await ready.saveAnswers(
      resolved.caller,
      String(request.params.id),
      parsed.data.answers,
    );
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response.json({ analysis: publicAnalysis(result.analysis) });
  });

  router.post('/:id/continue', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (actionLimiter.hit(resolved.caller.userId)) {
      sendError(
        response,
        429,
        'too_many_requests',
        'Слишком много запросов подряд. Подождите минуту.',
      );
      return;
    }
    const parsed = answersBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      sendError(response, 400, 'validation_failed', 'Некорректные ответы.');
      return;
    }
    const result = await ready.continue(resolved.caller, String(request.params.id), parsed.data);
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response
      .status(result.rerun ? 202 : 200)
      .json({ analysis: publicAnalysis(result.analysis), rerun: result.rerun });
  });

  router.post('/:id/retry', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (actionLimiter.hit(resolved.caller.userId)) {
      sendError(
        response,
        429,
        'too_many_requests',
        'Слишком много запросов подряд. Подождите минуту.',
      );
      return;
    }
    const confirm = (request.body as { confirm?: unknown } | undefined)?.confirm === true;
    const result = await ready.retry(resolved.caller, String(request.params.id), confirm);
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response.status(202).json({ analysis: publicAnalysis(result.analysis) });
  });

  const limited = (response: Response, userId: string): boolean => {
    if (!actionLimiter.hit(userId)) return false;
    sendError(
      response,
      429,
      'too_many_requests',
      'Слишком много запросов подряд. Подождите минуту.',
    );
    return true;
  };

  router.post('/:id/opportunities/:oppId/plan', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (limited(response, resolved.caller.userId)) return;
    const confirm = (request.body as { confirm?: unknown } | undefined)?.confirm === true;
    const result = await ready.createPlan({
      caller: resolved.caller,
      analysisId: String(request.params.id),
      opportunityId: String(request.params.oppId),
      confirm,
    });
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response.status(result.created ? 202 : 200).json({ plan: publicPlan(result.plan) });
  });

  /** План этого анализа и этого владельца; иначе 404. */
  const ownPlan = async (
    service: DiscoveryService,
    request: Request,
    response: Response,
    userId: string,
  ): Promise<Plan | null> => {
    const plan = await service.getPlan(userId, String(request.params.planId));
    if (!plan || plan.analysisId !== String(request.params.id)) {
      sendError(response, 404, 'plan_not_found', 'План не найден');
      return null;
    }
    return plan;
  };

  router.get('/:id/plans/:planId', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (!resolved.caller.guest)
      await ready.claimGuest(
        resolved.caller.userId,
        readGuestId(request),
        String(request.params.id),
      );
    const plan = await ownPlan(ready, request, response, resolved.caller.userId);
    if (!plan) return;
    response.json({
      plan: publicPlan(plan),
      retry: ready.planRetryQuote(plan, resolved.caller, languageOf(request)),
    });
  });

  router.patch('/:id/plans/:planId/steps/:stepId', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (draftLimiter.hit(resolved.caller.userId)) {
      sendError(
        response,
        429,
        'too_many_requests',
        'Слишком много запросов подряд. Подождите минуту.',
      );
      return;
    }
    const parsed = planStepBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      sendError(
        response,
        400,
        'validation_failed',
        'Ожидается { status: todo | in_progress | done | skipped }.',
      );
      return;
    }
    const plan = await ownPlan(ready, request, response, resolved.caller.userId);
    if (!plan) return;
    const result = await ready.updatePlanStep(
      resolved.caller,
      plan.id,
      String(request.params.stepId),
      parsed.data.status,
    );
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response.json({ plan: publicPlan(result.plan) });
  });

  router.post('/:id/plans/:planId/retry', async (request: Request, response: Response) => {
    const ready = withService(response);
    if (!ready) return;
    const resolved = resolveCaller(request, response);
    if (!resolved) return;
    if (limited(response, resolved.caller.userId)) return;
    const plan = await ownPlan(ready, request, response, resolved.caller.userId);
    if (!plan) return;
    const confirm = (request.body as { confirm?: unknown } | undefined)?.confirm === true;
    const result = await ready.retryPlan(resolved.caller, plan.id, confirm);
    if (!result.ok) {
      sendServiceError(response, result);
      return;
    }
    response.status(202).json({ plan: publicPlan(result.plan) });
  });

  return router;
}
