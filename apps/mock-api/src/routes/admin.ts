/**
 * Admin Router — управление моделями, провайдерами, мониторинг использования и рентабельности.
 *
 * Доступ защищён:
 * 1. Заголовком `x-admin-key: <ADMIN_API_KEY>`
 * 2. Или авторизацией под администраторским email из config.adminEmails (ADMIN_EMAILS)
 */

import { safeEqualStrings } from '../auth/safe-equal.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { config } from '../config.js';
import { sendError } from '../middleware/errors.js';
import { modelRegistry, type ModelRegistry } from '../ai/model-registry.js';
import {
  usageStore as defaultUsageStore,
  subscriptionStore as defaultSubscriptionStore,
  userStore as defaultUserStore,
  feedbackStore as defaultFeedbackStore,
  type UsageStore,
  type FeedbackStore,
} from '../store/index.js';
import type { SubscriptionStore } from '../store/subscription-store.js';
import type { UserStore } from '../store/user-store.js';
import type { ModelPricing } from '../ai/gateway-types.js';
import { CurrencyService } from '../services/currency.js';
import { PLANS, LEGACY_PLANS } from './billing.js';
import { resolveBillingPlan } from '../services/plan-resolver.js';
import { isAdminUser, isAdminEmail, isVipEmail } from '../services/vip.js';
import { EntitlementService } from '../services/entitlement.js';
import { creditService as defaultCreditService } from '../billing/index.js';
import type { OpsMonitor } from '../ops/monitor.js';
import { checkOpsNow, opsMonitor } from '../ops/runtime.js';
import { utcDayStart } from '../billing/cost-guard.js';
import { spendBySource } from '../store/spend-sources.js';
import { toCredits, type CreditService } from '../services/credits.js';
import type { PlanId } from '../types.js';
import { defaultCircuitBreaker, CircuitBreaker } from '../ai/circuit-breaker.js';
import {
  computeRegistrationStats,
  REGISTRATION_PERIODS,
  type RegistrationPeriod,
} from '../services/registration-stats.js';
import {
  SIGNUP_METHODS,
  type SignupChannel,
  type SignupMethod,
} from '../services/signup-attribution.js';
import { parsePilotEnd, pilotEndMs } from '../billing/account-tiers.js';
import { tierEnforced, wouldLimit, type TierUsage } from '../billing/tier-usage.js';
import { isTierId, TIER_IDS } from '../services/tiers.js';
import type { BuildAllowance } from '../billing/build-allowance.js';
import type { FunnelFact } from '../builder/store.js';
import { computeFunnel, funnelCohort, funnelPeriod } from '../services/funnel-stats.js';
import {
  activationSwitch as defaultActivationSwitch,
  type ActivationSwitch,
} from '../builder/activation-emails.js';

const SIGNUP_CHANNELS: readonly SignupChannel[] = [
  'paid',
  'organic',
  'social',
  'referral',
  'email',
  'campaign',
  'direct',
  'unknown',
];

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : undefined;
}

export interface AdminRouterDeps {
  registry?: ModelRegistry;
  usageStore?: UsageStore;
  subscriptionStore?: SubscriptionStore;
  userStore?: UserStore;
  circuitBreaker?: CircuitBreaker;
  feedbackStore?: FeedbackStore;
  credits?: CreditService;
  /** Тарифы и счётчик обращений (P3): карточка пользователя, назначение тарифа, сводка. */
  tierUsage?: TierUsage;
  /** Бесплатный лимит создания (P2): текущий расход суточного бюджета сервиса. */
  allowance?: BuildAllowance;
  /** Оповещения из продакшена (docs/OPS_ALERTS.md): страница «Состояние». */
  ops?: {
    monitor: OpsMonitor;
    checkNow: () => Promise<'checked' | 'not_started' | 'too_soon'>;
  };
  /**
   * Вехи воронки (очередь D3) по аккаунтам когорты; без хранилища решений (нет базы) — раздела нет.
   * Канарейку отбрасывает сама функция.
   */
  funnel?: { facts: (ownerIds: readonly string[]) => Promise<FunnelFact[]> };
  /** id решения канарейки (docs/OPS_CANARY.md): её расход на «Состоянии» — отдельной строкой. */
  canaryId?: () => Promise<string | null>;
  /** Выключатель писем активации (очередь J, builder/activation-emails.ts). */
  activation?: Pick<ActivationSwitch, 'get' | 'set'>;
}

/**
 * Права администратора — только на сервере: ключ `x-admin-key` (сравнение без утечки по времени)
 * или вход под адресом из ADMIN_EMAILS. Общий для всех админских роутеров.
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const adminKey = req.headers['x-admin-key'];
  if (typeof adminKey === 'string' && safeEqualStrings(adminKey, config.adminApiKey)) {
    return next();
  }

  if (isAdminUser(req.user)) {
    return next();
  }

  sendError(res, 403, 'admin_access_denied', 'Требуются права администратора');
}

/** Кто действует в админке — для журнала: id администратора или вход по ключу. */
export function adminActorId(req: Request): string {
  return isAdminUser(req.user) && req.user ? req.user.id : 'admin-key';
}

export function createAdminRouter({
  registry = modelRegistry,
  usageStore = defaultUsageStore,
  subscriptionStore = defaultSubscriptionStore,
  userStore = defaultUserStore,
  circuitBreaker = defaultCircuitBreaker,
  feedbackStore = defaultFeedbackStore,
  credits = defaultCreditService,
  tierUsage,
  allowance,
  ops = { monitor: opsMonitor, checkNow: () => checkOpsNow() },
  funnel,
  canaryId = async () => null,
  activation = defaultActivationSwitch,
}: AdminRouterDeps = {}): Router {
  const router = Router();

  /** Кредиты пользователя для карточки: чтение без выдачи грантов (список не должен писать в базу). */
  const creditsCard = (userId: string, spentMonthUsd: number) => {
    const balance = credits.store.balanceOf(userId);
    const grantedUsd = credits.store
      .liveOf(userId)
      .reduce((sum, grant) => sum + grant.amountUsd, 0);
    return {
      balance: toCredits(balance.remainingUsd),
      /** Сколько кредитов выдано по действующим грантам (пакеты, бонусы, пробные, прежние подписки). */
      granted: toCredits(grantedUsd),
      /** Остались ли купленные кредиты: у пользователя полный уровень доступа. */
      purchased: credits.store.hasPurchased(userId),
      spentMonth: toCredits(spentMonthUsd),
      nextExpiresAt: balance.nextExpiresAt,
      usedPct: grantedUsd > 0 ? Math.round((spentMonthUsd / grantedUsd) * 100) : 0,
    };
  };

  router.use(requireAdmin);

  // 8d. Письма активации (очередь J): выключатель. Письма — только аккаунтам, созданным после
  // включения; без данных людей.
  const activationView = () => {
    const settings = activation.get();
    return { enabled: settings.enabled, enabledAt: settings.enabledAt };
  };
  router.get('/activation-emails', (_req: Request, res: Response): void => {
    res.json(activationView());
  });
  router.put('/activation-emails', async (req: Request, res: Response): Promise<void> => {
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== 'boolean') {
      sendError(res, 400, 'invalid_request', 'Нужно enabled: true или false.');
      return;
    }
    try {
      await activation.set(enabled, adminActorId(req));
    } catch (error) {
      console.error('[admin] выключатель писем активации не записан:', (error as Error).name);
      sendError(res, 503, 'not_saved', 'Не сохранено: база недоступна. Прежнее значение осталось.');
      return;
    }
    res.json(activationView());
  });

  // 1. Модели: получение всех моделей (включая неактивные)
  router.get('/models', (_req: Request, res: Response): void => {
    res.json({ models: registry.getAllIncludingDisabled() });
  });

  // 2. Модели: обновление модели (включение/выключение, цены, fallback)
  router.patch('/models/:id', (req: Request, res: Response): void => {
    const modelId = String(req.params.id);
    const model = registry.get(modelId);

    if (!model) {
      sendError(res, 404, 'model_not_found', `Модель ${modelId} не найдена`);
      return;
    }

    const body = req.body as {
      enabled?: boolean;
      pricing?: ModelPricing;
      fallbackModelId?: string | null;
      providerModelId?: string;
      /** Прямой путь: id модели у вендора и/или его цены (провайдер задан в реестре). */
      direct?: { modelId?: string; pricing?: ModelPricing } | null;
    };

    if (typeof body.enabled === 'boolean') {
      registry.setEnabled(modelId, body.enabled);
    }

    if (body.pricing) {
      registry.updatePricing(modelId, body.pricing);
    }

    if (body.fallbackModelId !== undefined) {
      model.fallbackModelId = body.fallbackModelId;
    }

    if (body.providerModelId) {
      model.providerModelId = body.providerModelId;
    }

    if (body.direct === null) {
      delete model.direct;
    } else if (body.direct && model.direct) {
      model.direct = {
        ...model.direct,
        ...(typeof body.direct.modelId === 'string' && body.direct.modelId
          ? { modelId: body.direct.modelId }
          : {}),
        ...(body.direct.pricing ? { pricing: body.direct.pricing } : {}),
      };
    }

    registry.upsert(model);

    res.json({ success: true, model: registry.get(modelId) });
  });

  // 3. Провайдеры: мониторинг статуса, ошибок и задержек + Circuit Breaker (Phase 5)
  router.get('/providers', (_req: Request, res: Response): void => {
    const stats = usageStore.getProviderStats();
    const circuitBreakers = circuitBreaker.getAllStatuses();
    res.json({
      providers: stats.map((s) => {
        const cb = circuitBreakers.find((c) => c.provider === s.provider);
        return {
          ...s,
          circuitBreaker: cb ?? { state: 'closed', consecutiveFailures: 0 },
        };
      }),
      circuitBreakers,
    });
  });

  // 3.1. Circuit Breakers: мониторинг и сброс (Phase 5)
  router.get('/circuit-breaker', (_req: Request, res: Response): void => {
    res.json({ circuitBreakers: circuitBreaker.getAllStatuses() });
  });

  /**
   * «Состояние» (docs/OPS_ALERTS.md, A2): сигналы монитора оповещений — без данных клиентов.
   * `alertsEnabled: false` — бота для оповещений нет, монитор только считает.
   */
  const healthView = async () => {
    const day = usageStore.recordsSince(utcDayStart(Date.now()));
    return {
      alertsEnabled: ops.monitor.enabled,
      signals: ops.monitor.status(),
      // Расход на модели за сутки UTC по источникам (docs/COST_GUARD.md, раздел 6).
      spend: spendBySource(day, await canaryId().catch(() => null)),
    };
  };

  router.get('/health', async (_req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await healthView());
  });

  /** «Проверить сейчас»: n8n, журнал доставок и остаток OpenRouter — не чаще раза в минуту. */
  router.post('/health/check', async (_req: Request, res: Response): Promise<void> => {
    const result = await ops.checkNow();
    if (result === 'too_soon') {
      sendError(res, 429, 'too_soon', 'Проверка уже была меньше минуты назад.');
      return;
    }
    if (result === 'not_started') {
      sendError(
        res,
        409,
        'alerts_disabled',
        'Фоновая проверка не запущена: нет бота для оповещений.',
      );
      return;
    }
    res.json(await healthView());
  });

  /** Пробное оповещение: доходят ли сообщения. Не чаще раза в минуту. */
  router.post('/health/test-alert', async (_req: Request, res: Response): Promise<void> => {
    const result = await ops.monitor.testAlert();
    if (result === 'sent') {
      res.json({ sent: true });
      return;
    }
    const [status, code, message] =
      result === 'disabled'
        ? [
            409,
            'alerts_disabled',
            'Оповещения выключены: не настроен ни бот Ketner, ни бот поддержки.',
          ]
        : result === 'too_soon'
          ? [429, 'too_soon', 'Пробное оповещение уже отправлено меньше минуты назад.']
          : [502, 'alert_failed', 'Telegram не принял сообщение: проверьте чат администратора.'];
    sendError(res, status, code, message);
  });

  router.post('/circuit-breaker/reset', (req: Request, res: Response): void => {
    const provider = typeof req.body?.provider === 'string' ? req.body.provider : undefined;
    circuitBreaker.reset(provider);
    res.json({
      success: true,
      message: provider
        ? `Circuit breaker для ${provider} сброшен`
        : 'Все circuit breakers сброшены',
    });
  });

  // 4. Использование: общая статистика токенов и расходов
  router.get('/usage', (req: Request, res: Response): void => {
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;

    const stats = usageStore.getGlobalStats(from, to);
    res.json({ stats });
  });

  // 4.1. Дашборд метрик шлюза (Phase 4: /api/admin/metrics)
  router.get('/metrics', (req: Request, res: Response): void => {
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;

    const allUsers = userStore.list();
    const planPricesUsd: Record<string, number> = {};
    for (const plan of [...PLANS, ...LEGACY_PLANS]) {
      planPricesUsd[plan.id] = plan.priceMonthly;
    }

    const metrics = usageStore.getGatewayMetrics({
      fromDate: from,
      toDate: to,
      users: allUsers.map((u) => {
        const sub = subscriptionStore.get(u.id);
        const rawPlan = sub?.plan ?? u.plan ?? 'free';
        const effectivePlan = EntitlementService.resolveEffectivePlan(rawPlan, u.email, u.isVip);
        return {
          id: u.id,
          email: u.email,
          plan: effectivePlan,
          isVip: Boolean(u.isVip),
        };
      }),
      planPricesUsd,
      // Имя и движок модели нужны сводке за 30 дней: по движку видно вендора и порог его кэша.
      describeModel: (modelId) => {
        const entry = registry.get(modelId);
        return { name: entry?.name ?? null, engineId: entry?.providerModelId ?? modelId };
      },
    });

    const feedbackAnalytics = feedbackStore.getAnalytics({ from, to });

    res.json({
      metrics,
      alerts: metrics.alerts,
      hasNegativeMarginAlert: metrics.hasNegativeMarginAlert,
      feedback: feedbackAnalytics,
      escalation: feedbackAnalytics.escalation,
    });
  });

  // 4.2. Аналитика качества ответов и статус эскалации моделей
  router.get('/feedback-analytics', (req: Request, res: Response): void => {
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    res.json(feedbackStore.getAnalytics({ from, to }));
  });

  // 4.3. Ручное управление авто-эскалацией (override)
  router.post('/escalation/override', (req: Request, res: Response): void => {
    const body = req.body as { active?: unknown };
    if (body.active === null || typeof body.active === 'boolean') {
      feedbackStore.setAutoEscalateOverride(body.active);
      res.json({
        success: true,
        override: body.active,
        status: feedbackStore.getAnalytics().escalation,
      });
      return;
    }
    sendError(res, 400, 'invalid_override_value', 'Поле active должно быть boolean или null');
  });

  // 5. Рентабельность пользователя (Profitability)
  router.get('/profitability/:userId', (req: Request, res: Response): void => {
    const userId = String(req.params.userId);

    // 1. Определение реального тарифа пользователя
    const currentSub = subscriptionStore.get(userId);
    const currentUser = userStore.findById(userId);
    const userPlan = currentSub?.plan ?? currentUser?.plan ?? 'free';

    // 2. Цена тарифа в долларах из каталога (каноническая валюта), рубли только для справки
    const planItem = [...PLANS, ...LEGACY_PLANS].find((p) => p.id === userPlan);
    const autoPlanPriceUsd = planItem?.priceMonthly ?? 0;
    const priceRub = Math.round(CurrencyService.usdToRub(autoPlanPriceUsd));

    // 3. Цена берётся напрямую, конвертация не нужна

    // 4. Опциональный ручной override через query.planPrice для тестирования
    const planPrice =
      typeof req.query.planPrice === 'string' && req.query.planPrice.trim() !== ''
        ? parseFloat(req.query.planPrice)
        : autoPlanPriceUsd;

    const report = usageStore.getUserProfitability(userId, planPrice);
    res.json({
      profitability: {
        ...report,
        plan: userPlan,
        priceRub,
        usdToRubRate: CurrencyService.getUsdToRubRate(),
      },
    });
  });

  // 6. Детальные логи запросов пользователя
  router.get('/user-usage/:userId', (req: Request, res: Response): void => {
    const userId = String(req.params.userId);
    const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 50;

    const logs = usageStore.getByUser(userId, limit);
    res.json({ usage: logs });
  });

  // 7. Обменный курс валют USD/RUB
  router.get('/exchange-rate', (_req: Request, res: Response): void => {
    res.json({
      usdToRubRate: CurrencyService.getUsdToRubRate(),
    });
  });

  router.patch('/exchange-rate', (req: Request, res: Response): void => {
    const rate = Number(req.body?.rate ?? req.body?.usdToRubRate);
    if (!Number.isFinite(rate) || rate <= 0) {
      sendError(res, 400, 'invalid_rate', 'Поле rate должно быть положительным числом');
      return;
    }

    CurrencyService.setUsdToRubRate(rate);
    res.json({
      success: true,
      usdToRubRate: CurrencyService.getUsdToRubRate(),
    });
  });

  // 8. Список пользователей с кратким статусом, лимитами и расходом
  router.get('/users', (req: Request, res: Response): void => {
    const search =
      typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    const planFilter =
      typeof req.query.plan === 'string' ? req.query.plan.trim().toLowerCase() : '';
    const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
    const pageSize = Math.max(1, parseInt(String(req.query.pageSize ?? '50'), 10) || 50);

    const allUsers = userStore.list();

    const filteredUsers = allUsers.filter((u) => {
      if (search) {
        const emailMatch = u.email.toLowerCase().includes(search);
        const nameMatch = u.name.toLowerCase().includes(search);
        if (!emailMatch && !nameMatch) return false;
      }
      if (planFilter) {
        if (u.plan.toLowerCase() !== planFilter) return false;
      }
      return true;
    });

    const userCards = filteredUsers.map((u) => {
      const currentSub = subscriptionStore.get(u.id);
      const rawPlan = currentSub?.plan ?? u.plan ?? 'free';
      const effectivePlan = EntitlementService.resolveEffectivePlan(rawPlan, u.email, u.isVip);
      const entitlements = EntitlementService.getEntitlements(effectivePlan);
      const snapshot = usageStore.getFairUseSnapshot(u.id);

      const creditsInfo = creditsCard(u.id, snapshot.estimatedCostLastMonth ?? 0);

      return {
        id: u.id,
        email: u.email,
        name: u.name,
        plan: u.plan,
        isVip: Boolean(u.isVip),
        isAdmin: Boolean(u.isAdmin),
        createdAt: u.createdAt,
        usage: {
          requestsToday: snapshot.requestsLastDay,
          tokensToday: snapshot.tokensLastDay,
          costToday: snapshot.estimatedCostLastDay,
          costThisMonth: snapshot.estimatedCostLastMonth,
        },
        limits: {
          requestsPerDay: entitlements.requestsPerDay ?? null,
          tokensPerDay: entitlements.tokensPerDay ?? null,
          monthlyCredits: entitlements.monthlyCredits,
        },
        remaining: {
          requestsToday:
            entitlements.requestsPerDay !== null && entitlements.requestsPerDay !== undefined
              ? entitlements.requestsPerDay - snapshot.requestsLastDay
              : null,
          tokensToday:
            entitlements.tokensPerDay !== null && entitlements.tokensPerDay !== undefined
              ? entitlements.tokensPerDay - snapshot.tokensLastDay
              : null,
        },
        credits: creditsInfo,
        creditsUsedPct: creditsInfo.usedPct,
      };
    });

    // Сортировка по умолчанию — по доле потраченных кредитов, убывание
    userCards.sort((a, b) => {
      if (b.creditsUsedPct !== a.creditsUsedPct) {
        return b.creditsUsedPct - a.creditsUsedPct;
      }
      return b.createdAt.localeCompare(a.createdAt);
    });

    const total = userCards.length;
    const startIndex = (page - 1) * pageSize;
    const paginatedUsers = userCards.slice(startIndex, startIndex + pageSize);
    const totalPages = Math.ceil(total / pageSize) || (total === 0 ? 0 : 1);

    res.json({
      users: paginatedUsers,
      total,
      page,
      pageSize,
      totalPages,
    });
  });

  // 8b. Регистрации: по времени, по способу входа и источнику, последние аккаунты
  router.get('/registrations', (req: Request, res: Response): void => {
    const rawPeriod = queryString(req.query.period);
    const period: RegistrationPeriod = (REGISTRATION_PERIODS as readonly string[]).includes(
      rawPeriod ?? '',
    )
      ? (rawPeriod as RegistrationPeriod)
      : '30d';
    const rawMethod = queryString(req.query.method);
    const rawChannel = queryString(req.query.channel);
    const method = (SIGNUP_METHODS as readonly string[]).includes(rawMethod ?? '')
      ? (rawMethod as SignupMethod)
      : undefined;
    const channel = (SIGNUP_CHANNELS as readonly string[]).includes(rawChannel ?? '')
      ? (rawChannel as SignupChannel)
      : undefined;
    const source =
      typeof req.query.source === 'string' ? req.query.source.slice(0, 120) : undefined;
    const limit = parseInt(String(req.query.limit ?? '50'), 10) || 50;
    const offset = parseInt(String(req.query.offset ?? '0'), 10) || 0;

    const stored = userStore.getAllStoredUsers?.() ?? [];
    // Тариф профиля с проверкой срока подписки — то же правило, что при входе (без записи).
    const planOf = (user: { id: string; plan: PlanId }): string =>
      resolveBillingPlan({ storedPlan: user.plan, subscription: subscriptionStore.get(user.id) })
        .plan;

    const stats = computeRegistrationStats(stored, {
      period,
      timeZone: queryString(req.query.tz) ?? 'UTC',
      filters: { method, channel, source },
      limit,
      offset,
      planOf,
      // VIP и администраторы получают тариф без оплаты — в конверсию не входят.
      isPaid: (user) =>
        !(user.isVip ?? isVipEmail(user.email)) &&
        !(user.isAdmin ?? isAdminEmail(user.email)) &&
        planOf(user) !== 'free',
    });

    res.json(stats);
  });

  // 8c. Воронка «время до первой пользы» (D3): только суммы по когорте, без данных людей
  router.get('/funnel', async (req: Request, res: Response): Promise<void> => {
    if (!funnel) {
      sendError(res, 503, 'funnel_unavailable', 'Воронка недоступна: нет хранилища решений.');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const period = funnelPeriod(queryString(req.query.period));
    const stored = userStore.getAllStoredUsers?.() ?? [];
    const people = stored.filter((user) => !(user.isAdmin ?? isAdminEmail(user.email)));
    const { since, users } = funnelCohort(people, period, new Date());
    try {
      const facts = await funnel.facts(users.map((user) => user.id));
      res.json(computeFunnel(users, facts, { period, since }));
    } catch (error) {
      console.error('[admin] funnel failed', (error as Error).name);
      sendError(res, 500, 'funnel_failed', 'Не удалось посчитать воронку.');
    }
  });

  // 9. Детальная карточка пользователя
  router.get('/users/:id', async (req: Request, res: Response): Promise<void> => {
    const userId = String(req.params.id);
    const user = userStore.findById(userId);

    if (!user) {
      sendError(res, 404, 'user_not_found', 'Пользователь не найден');
      return;
    }

    const currentSub = subscriptionStore.get(user.id);
    const rawPlan = currentSub?.plan ?? user.plan ?? 'free';
    const effectivePlan = EntitlementService.resolveEffectivePlan(rawPlan, user.email, user.isVip);
    const entitlements = EntitlementService.getEntitlements(effectivePlan);
    const snapshot = usageStore.getFairUseSnapshot(user.id);

    // 1. Цена тарифа в долларах из каталога (каноническая валюта), рубли только для справки
    const planItem =
      [...PLANS, ...LEGACY_PLANS].find((p) => p.id === effectivePlan) ??
      [...PLANS, ...LEGACY_PLANS].find((p) => p.id === rawPlan);
    const autoPlanPriceUsd = planItem?.priceMonthly ?? 0;
    const priceRub = Math.round(CurrencyService.usdToRub(autoPlanPriceUsd));

    // 3. Опциональный ручной override через query.planPrice для тестирования
    const planPrice =
      typeof req.query.planPrice === 'string' && req.query.planPrice.trim() !== ''
        ? parseFloat(req.query.planPrice)
        : autoPlanPriceUsd;

    const profitability = usageStore.getUserProfitability(user.id, planPrice);
    const recentRequests = usageStore.getByUser(user.id, 20);

    const creditsInfo = creditsCard(user.id, snapshot.estimatedCostLastMonth ?? 0);

    const profile = {
      id: user.id,
      email: user.email,
      name: user.name,
      plan: user.plan,
      isVip: Boolean(user.isVip),
      isAdmin: Boolean(user.isAdmin),
      createdAt: user.createdAt,
    };

    const usage = {
      requestsLastHour: snapshot.requestsLastHour,
      requestsToday: snapshot.requestsLastDay,
      tokensLastHour: snapshot.tokensLastHour,
      tokensToday: snapshot.tokensLastDay,
      costToday: snapshot.estimatedCostLastDay,
      costThisMonth: snapshot.estimatedCostLastMonth,
    };

    const limits = {
      requestsPerHour: entitlements.requestsPerHour ?? null,
      requestsPerDay: entitlements.requestsPerDay ?? null,
      tokensPerHour: entitlements.tokensPerHour ?? null,
      tokensPerDay: entitlements.tokensPerDay ?? null,
      monthlyCredits: entitlements.monthlyCredits,
    };

    const remaining = {
      requestsLastHour:
        entitlements.requestsPerHour !== null && entitlements.requestsPerHour !== undefined
          ? entitlements.requestsPerHour - snapshot.requestsLastHour
          : null,
      requestsToday:
        entitlements.requestsPerDay !== null && entitlements.requestsPerDay !== undefined
          ? entitlements.requestsPerDay - snapshot.requestsLastDay
          : null,
      tokensLastHour:
        entitlements.tokensPerHour !== null && entitlements.tokensPerHour !== undefined
          ? entitlements.tokensPerHour - snapshot.tokensLastHour
          : null,
      tokensToday:
        entitlements.tokensPerDay !== null && entitlements.tokensPerDay !== undefined
          ? entitlements.tokensPerDay - snapshot.tokensLastDay
          : null,
    };

    res.json({
      ...profile,
      user: profile,
      usage,
      limits,
      remaining,
      credits: { ...creditsInfo, grants: credits.grantsOf(user.id).slice(0, 20) },
      creditsUsedPct: creditsInfo.usedPct,
      profitability: {
        ...profitability,
        plan: rawPlan,
        effectivePlan,
        priceRub,
        usdToRubRate: CurrencyService.getUsdToRubRate(),
      },
      recentRequests,
      // Тариф и обращения в этом месяце (P3); «было бы ограничено» — пока TIER_ENFORCED = false.
      tier: tierUsage ? await tierCard(tierUsage, user.id) : null,
    });
  });

  // 10. Точечное управление пользователем
  router.patch('/users/:id', (req: Request, res: Response): void => {
    const userId = String(req.params.id);
    const targetUser = userStore.findById(userId);

    if (!targetUser) {
      sendError(res, 404, 'user_not_found', 'Пользователь не найден');
      return;
    }

    const body = req.body as {
      plan?: unknown;
      isVip?: unknown;
      isAdmin?: unknown;
    };

    // Защита от снятия роли администратора с самого себя
    const isSelf =
      req.user !== undefined &&
      (req.user.id === targetUser.id ||
        req.user.id === userId ||
        req.user.email.toLowerCase() === targetUser.email.toLowerCase());

    if (isSelf && body.isAdmin === false) {
      sendError(res, 400, 'cannot_demote_self', 'Нельзя снять права администратора с самого себя');
      return;
    }

    const VALID_PLANS: PlanId[] = [
      'free',
      'gpt-pro',
      'claude-pro',
      'gemini-pro',
      'ultra',
      'plus',
      'pro',
    ];
    if (body.plan !== undefined) {
      if (typeof body.plan !== 'string' || !VALID_PLANS.includes(body.plan as PlanId)) {
        sendError(res, 400, 'invalid_plan', `Недопустимый тариф: ${body.plan}`);
        return;
      }
    }

    if (body.isVip !== undefined && typeof body.isVip !== 'boolean') {
      sendError(res, 400, 'invalid_vip', 'Поле isVip должно быть булевым значением');
      return;
    }

    if (body.isAdmin !== undefined && typeof body.isAdmin !== 'boolean') {
      sendError(res, 400, 'invalid_admin', 'Поле isAdmin должно быть булевым значением');
      return;
    }

    const changes: Record<string, unknown> = {};

    if (body.plan !== undefined) {
      userStore.updatePlan(targetUser.id, body.plan as PlanId);
      subscriptionStore.checkout(targetUser.id, body.plan as PlanId);
      changes.plan = body.plan;
    }

    if (typeof body.isVip === 'boolean') {
      userStore.setVip(targetUser.id, body.isVip);
      changes.isVip = body.isVip;
    }

    if (typeof body.isAdmin === 'boolean') {
      userStore.setAdmin(targetUser.id, body.isAdmin);
      changes.isAdmin = body.isAdmin;
    }

    const actor = req.user
      ? `${req.user.email} (${req.user.id})`
      : req.headers['x-admin-key']
        ? 'admin_key'
        : 'admin';
    console.log(
      `[admin:audit] ${new Date().toISOString()} | Admin "${actor}" updated user "${targetUser.id}" (${targetUser.email}): ${JSON.stringify(changes)}`,
    );

    const updatedUser = userStore.findById(targetUser.id);
    res.json({
      success: true,
      user: updatedUser,
    });
  });

  // 11. Ручная выдача кредитов: компенсация, подарок, тест. Срок — `days` (по умолчанию 30).
  router.post('/users/:id/credits', (req: Request, res: Response): void => {
    const target = userStore.findById(String(req.params.id));
    if (!target) {
      sendError(res, 404, 'user_not_found', 'Пользователь не найден');
      return;
    }
    const body = (req.body ?? {}) as { credits?: unknown; days?: unknown; note?: unknown };
    const amount = Number(body.credits);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
      sendError(res, 400, 'invalid_credits', 'credits: число кредитов от 1 до 1 000 000');
      return;
    }
    const days = body.days === undefined ? 30 : Number(body.days);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      sendError(res, 400, 'invalid_days', 'days: срок действия от 1 до 365 дней');
      return;
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : undefined;
    const grant = credits.grantManually({
      userId: target.id,
      credits: Math.round(amount),
      days: Math.round(days),
      ...(note ? { note } : {}),
    });
    const actor = req.user
      ? `${req.user.email} (${req.user.id})`
      : req.headers['x-admin-key']
        ? 'admin_key'
        : 'admin';
    console.log(
      `[admin:audit] ${new Date().toISOString()} | Admin "${actor}" granted ${Math.round(amount)} credits to "${target.id}" (${target.email}) for ${Math.round(days)}d${note ? `: ${note}` : ''}`,
    );
    res.status(201).json({ success: true, grant });
  });

  // ─── Тарифы аккаунтов (P3, docs/SUBSCRIPTION_PRICING_DESIGN.md, раздел 5) ─────────────────

  /** Бюджет сервиса на бесплатное создание сегодня: сколько потрачено из $3 и когда обновится. */
  router.get('/free-build-budget', async (_req: Request, res: Response): Promise<void> => {
    if (!allowance) {
      sendError(res, 503, 'allowance_unavailable', 'Бесплатный лимит недоступен');
      return;
    }
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ budget: await allowance.serviceStatus() });
    } catch (error) {
      console.error('[admin] бюджет бесплатного создания не прочитан:', error);
      sendError(res, 503, 'allowance_unavailable', 'Бюджет не прочитан: база недоступна');
    }
  });

  /**
   * Сводка: аккаунты с засчитанными обращениями в этом месяце, с тарифом или с опубликованным ботом.
   * `?withoutTier=1` — только аккаунты с опубликованным ботом и без тарифа: при включённых тарифах
   * их боты показывают посетителям только форму заявки.
   */
  router.get('/tiers', async (req: Request, res: Response): Promise<void> => {
    if (!tierUsage) {
      sendError(res, 503, 'tiers_unavailable', 'Тарифы недоступны');
      return;
    }
    const all = await tierUsage.report();
    const rows =
      req.query.withoutTier === '1'
        ? all.filter((row) => row.tier === null && row.publishedBots.length > 0)
        : all;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      enforced: tierEnforced(),
      accounts: rows.map((row) => ({
        ...row,
        email: userStore.findById(row.userId)?.email ?? null,
      })),
    });
  });

  // «Пилоты» (очередь L, docs/PILOTS.md): тарифы с датой окончания, ближайшие — первыми.
  router.get('/pilots', (_req: Request, res: Response): void => {
    if (!tierUsage) {
      sendError(res, 503, 'tiers_unavailable', 'Тарифы недоступны');
      return;
    }
    const now = Date.now();
    res.json({
      pilots: tierUsage.tiers.pilots().map((doc) => {
        const user = userStore.findById(doc.id);
        const end = pilotEndMs(doc.endsAt!) ?? now;
        return {
          userId: doc.id,
          email: user?.email ?? null,
          name: user?.name ?? null,
          tier: doc.tier,
          endsAt: doc.endsAt!,
          expired: tierUsage.tiers.expired(doc),
          daysLeft: Math.max(0, Math.ceil((end - now) / (24 * 60 * 60_000))),
          note: doc.note ?? null,
          setBy: doc.setBy,
          setAt: doc.setAt,
        };
      }),
    });
  });

  router.get('/users/:id/tier', async (req: Request, res: Response): Promise<void> => {
    const user = userStore.findById(String(req.params.id));
    if (!user || !tierUsage) {
      sendError(res, user ? 503 : 404, user ? 'tiers_unavailable' : 'user_not_found', 'Нет данных');
      return;
    }
    res.json({ tier: await tierCard(tierUsage, user.id) });
  });

  router.put('/users/:id/tier', async (req: Request, res: Response): Promise<void> => {
    const user = userStore.findById(String(req.params.id));
    if (!user) {
      sendError(res, 404, 'user_not_found', 'Пользователь не найден');
      return;
    }
    if (!tierUsage) {
      sendError(res, 503, 'tiers_unavailable', 'Тарифы недоступны');
      return;
    }
    const body = (req.body ?? {}) as { tier?: unknown; note?: unknown; endsAt?: unknown };
    if (!isTierId(body.tier)) {
      sendError(res, 400, 'invalid_tier', `tier: одно из ${TIER_IDS.join(', ')}`);
      return;
    }
    // Пилот (docs/PILOTS.md): последний день тарифа, сегодня или позже, не дальше чем через год.
    const end = parsePilotEnd(body.endsAt, new Date());
    if (!end.ok) {
      sendError(
        res,
        400,
        'invalid_end_date',
        'endsAt: дата YYYY-MM-DD, сегодня или позже, не дальше чем через год',
      );
      return;
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : undefined;
    const actor = adminActor(req);
    try {
      await tierUsage.tiers.set(user.id, body.tier, actor, note, end.endsAt);
    } catch (error) {
      // Запись в Postgres не прошла — тариф не меняется (раздел 5 проекта цен).
      console.error('[admin] тариф не записан:', error);
      sendError(
        res,
        503,
        'tier_not_saved',
        'Тариф не сохранён: база недоступна. Прежний тариф остался.',
      );
      return;
    }
    console.log(
      `[admin:audit] ${new Date().toISOString()} | Admin "${actor}" set tier "${body.tier}"${end.endsAt ? ` until ${end.endsAt}` : ''} for "${user.id}" (${user.email})${note ? `: ${note}` : ''}`,
    );
    res.json({ tier: await tierCard(tierUsage, user.id) });
  });

  router.delete('/users/:id/tier', async (req: Request, res: Response): Promise<void> => {
    const user = userStore.findById(String(req.params.id));
    if (!user) {
      sendError(res, 404, 'user_not_found', 'Пользователь не найден');
      return;
    }
    if (!tierUsage) {
      sendError(res, 503, 'tiers_unavailable', 'Тарифы недоступны');
      return;
    }
    const actor = adminActor(req);
    try {
      await tierUsage.tiers.remove(user.id);
    } catch (error) {
      console.error('[admin] тариф не снят:', error);
      sendError(
        res,
        503,
        'tier_not_saved',
        'Тариф не снят: база недоступна. Прежний тариф остался.',
      );
      return;
    }
    console.log(
      `[admin:audit] ${new Date().toISOString()} | Admin "${actor}" removed tier for "${user.id}" (${user.email})`,
    );
    res.json({ tier: await tierCard(tierUsage, user.id) });
  });

  return router;
}

/** Кто действует: вошедший администратор или ключ администратора. */
function adminActor(req: Request): string {
  return req.user
    ? `${req.user.email} (${req.user.id})`
    : req.headers['x-admin-key']
      ? 'admin_key'
      : 'admin';
}

/** Тариф и обращения пользователя для карточки администратора. */
async function tierCard(tierUsage: TierUsage, userId: string) {
  const decision = await tierUsage.decision(userId);
  const assigned = tierUsage.tiers.get(userId);
  return {
    ...decision,
    enforced: tierEnforced(),
    wouldLimit: wouldLimit(decision),
    setBy: assigned?.setBy ?? null,
    setAt: assigned?.setAt ?? null,
    note: assigned?.note ?? null,
    endsAt: assigned?.endsAt ?? null,
    expired: assigned ? tierUsage.tiers.expired(assigned) : false,
    // Оплата (docs/PAYMENTS_CORE.md, раздел 9): откуда тариф и подписки аккаунта, без id клиента.
    source: tierUsage.tiers.tierSource(userId),
    subscriptions: tierUsage.tiers.paidSubscriptions(userId),
  };
}
