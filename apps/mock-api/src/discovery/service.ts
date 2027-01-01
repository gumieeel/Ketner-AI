/**
 * Сервис анализа задач (Discovery): создание, этапы, ответы на вопросы, повтор, отчёт.
 *
 * Этапы выполняются в фоне после ответа API: клиент следит за статусом через GET. Состояние
 * каждого этапа хранится в записи анализа, поэтому после перезапуска сервера незавершённый этап
 * не теряется: через `RUNNING_MS` он считается прерванным, и пользователь может его повторить.
 *
 * Деньги:
 * - бесплатный сценарий оплачивает сервис из суточного бюджета (budget.ts): потолок каждого этапа
 *   резервируется до запуска, после этапа резерв закрывается фактической стоимостью;
 * - анализ за кредиты списывается штатно шлюзом по реальной цене каждого вызова; до запуска сервер
 *   проверяет, что баланса хватает на потолок, а дорогой режим требует подтверждения.
 */

import { randomUUID } from 'node:crypto';
import type { AIGateway } from '../ai/gateway.js';
import { modelRegistry, type ModelRegistry } from '../ai/model-registry.js';
import { disclosureOf } from '../ai/model-disclosure.js';
import { galleryTemplates } from '../builder/templates.js';
import { isCapabilityReleased } from './capabilities.js';
import { CREDITS_PER_USD } from '../services/entitlement.js';
import type { Language } from '../types.js';
import type { SolutionType } from '../pricing/catalog.js';
import type { BusinessProfile } from './profile.js';
import {
  HOLD_MS,
  RUNNING_MS,
  budgetDayOf,
  nextBudgetReset,
  type BudgetStore,
  type ReservationRequest,
} from './budget.js';
import { acceptedRecipe, normalizeCoverage } from './analysis-map.js';
import { assessFeasibility, feasibilityRank, type UserCapabilities } from './feasibility.js';
import { type SiteResult } from './site-reader.js';
import { crawlSite, type CrawlResult } from './site-crawl.js';
import { findSiteUrl } from './site-url.js';
import { estimateImpact, verifyTaskNumbers } from './impact.js';
import {
  ANALYSES_PER_OWNER_PER_DAY,
  FREE_PER_IP_PER_DAY,
  FREE_PER_OWNER_PER_DAY,
  GUEST_PURGE_EVERY_MS,
  GUEST_RETENTION_MS,
  isDisposableEmail,
} from './limits.js';
import {
  ANALYSIS_STAGES,
  CONFIRM_ABOVE_CREDITS,
  MODEL_BY_MODE,
  estimateStages,
  stagePolicy,
  type AnalysisMode,
  type CostEstimate,
  type PolicyOptions,
  type StageName,
} from './model-policy.js';
import {
  contextSystemPrompt,
  contextUserMessage,
  discoverySystemPrompt,
  discoveryUserMessage,
  PLAN_STEPS,
  planSystemPrompt,
  planUserMessage,
} from './prompts.js';
import {
  runStructuredTask,
  type StructuredTaskInput,
  type StructuredTaskResult,
  type TaskCaller,
} from './run-task.js';
import {
  allowanceOver,
  allowanceRefusal,
  runAllowanceTask,
  type BuildAllowance,
} from '../billing/build-allowance.js';
import {
  contextOutputSchema,
  discoveryOutputSchema,
  type AnswersBody,
  type ContextOutput,
  type DiscoveryOutput,
  planOutputSchema,
  type PlanOutput,
  type Question,
} from './schemas.js';
import type { DiscoveryStore } from './store.js';
import { contextTemplate, discoveryTemplate, planTemplate } from './templates.js';
import { gateQuestions, needsKeyAnswer } from './key-facts.js';
import { verifyLostNow, verifySiteFindings } from './evidence.js';
import { playbookFor, playbookForPrompt } from './playbooks/index.js';
import { customerChannelsIn, withoutCustomerChannels } from './channel-guard.js';
import { productSwitch } from '../product-switches.js';
import type { CapabilityId } from './capabilities.js';
import { analysisV2Enabled } from './pilot.js';
import { tierById } from '../services/tiers.js';
import type {
  Analysis,
  AnswerRecord,
  Opportunity,
  Plan,
  PlanStep,
  PlanStepStatus,
  SiteSource,
  StageRun,
} from './types.js';
import { OWN_SERVICES, isOwnService, withOwnAccess, withOwnService } from './own-services.js';
import { customerBotOffer, unsupportedMessagingChannels } from './customer-bot-offer.js';
import { withLeadTemplates } from './lead-templates.js';
import { launchNeeds, simplerOption } from './honesty.js';

/** Кто делает запрос: личность только из сессии или гостевого id (routes/analyses.ts). */
export interface DiscoveryCaller extends TaskCaller {
  /** Гость (`guest_…`): платный анализ ему недоступен. */
  guest: boolean;
  ipHash: string | null;
  /** Гость или аккаунт младше 7 дней: учитывается в лимите бесплатных анализов с адреса. */
  ipLimited: boolean;
}

export interface DiscoveryServiceDeps {
  store: DiscoveryStore;
  budget: BudgetStore;
  gateway: Pick<AIGateway, 'stream'>;
  /**
   * Бесплатный лимит создания и проверки: платные анализы (сверх бесплатного в сутки) платит он,
   * а не баланс (docs/SUBSCRIPTION_PRICING_DESIGN.md, раздел 4). Нет — лимит в памяти (тесты).
   */
  allowance?: BuildAllowance;
  userCapabilities: (caller: DiscoveryCaller) => UserCapabilities;
  /** Открыты ли аккаунту разделы Ketner (skills/switch.ts). Нет — план по ним не составляется. */
  ownServicesOpen?: (caller: DiscoveryCaller) => boolean;
  freeDailyUsd: number;
  budgetTimeZone: string;
  registry?: ModelRegistry;
  now?: () => Date;
  /** Таймаут ответа провайдера, мс. */
  providerTimeoutMs?: number;
  /** Чтение сайта по ссылке из описания (по умолчанию — настоящий запрос с защитой от SSRF). */
  /** Чтение сайта (по умолчанию — до 10 страниц, site-crawl.ts); в тестах — подмена. */
  readSite?: (url: string) => Promise<SiteResult | CrawlResult>;
  /**
   * Каталог работ по внедрению для промпта поиска возможностей — из действующей версии настроек
   * смет (pricing/service.ts). Нет — каталог по умолчанию.
   */
  workCatalog?: (language: Language) => Promise<string>;
  /** Только для сравнения моделей (scripts/eval-discovery.ts): модель поиска при анализе v2. */
  discoveryModel?: PolicyOptions['discoveryModel'];
}

export type ServiceError = {
  ok: false;
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
};

type Ok<T> = { ok: true } & T;

const STAGE_ORDER: readonly StageName[] = ['context', 'discovery'];

function text(language: Language, ru: string, en: string): string {
  return language === 'en' ? en : ru;
}

/** Настоящее имя модели: «GPT-6 Luna», а не «Ketner Mini». */
export function realModelName(modelId: string, registry: ModelRegistry = modelRegistry): string {
  const entry = registry.resolve(modelId);
  return disclosureOf(entry)?.baseModelName ?? entry.name;
}

export class DiscoveryService {
  private readonly registry: ModelRegistry;
  private readonly now: () => Date;
  private readonly running = new Map<string, Promise<void>>();
  /** Когда последний раз стирались истёкшие анализы гостей (не чаще раза в `GUEST_PURGE_EVERY_MS`). */
  private lastGuestPurge = 0;

  private readonly allowance: BuildAllowance;

  constructor(private readonly deps: DiscoveryServiceDeps) {
    this.allowance = deps.allowance ?? allowanceOver(() => ({}));
    this.registry = deps.registry ?? modelRegistry;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Служебная задача анализа: платный этап (`billing: 'user'`) платит бесплатный лимит —
   * резерв потолка, вызов без списания баланса, расчёт по факту; бесплатный — бюджет анализов.
   */
  private task<T>(input: StructuredTaskInput<T>): Promise<StructuredTaskResult<T>> {
    if (input.billing !== 'user') return runStructuredTask(input);
    // Анализ и план по тарифу — из месячного счётчика анализов (ANALYSIS_V2 5.5), не из лимита на
    // создание и проверку.
    const counter = this.allowance.tierOf(input.caller.userId) ? 'analyses' : 'build';
    return runAllowanceTask(this.allowance, input, counter);
  }

  /** Сутки бюджета и квот сейчас. */
  today(): string {
    return budgetDayOf(this.now(), this.deps.budgetTimeZone);
  }

  resetsAt(): string {
    return nextBudgetReset(this.now(), this.deps.budgetTimeZone).toISOString();
  }

  quote(mode: AnalysisMode, language: Language, ownerId?: string): CostEstimate {
    return estimateStages(mode, ANALYSIS_STAGES, language, this.registry, this.pilotOf(ownerId));
  }

  /**
   * Анализ v2 (pilot.ts): промпт v2 — у всех, пока включён переключатель; модель — по режиму. Аргумент оставлен, чтобы вызовы не зависели от того, как решается «кому».
   */
  private pilotOf(_ownerId?: string | null): PolicyOptions {
    return {
      pilot: analysisV2Enabled(),
      ...(this.deps.discoveryModel ? { discoveryModel: this.deps.discoveryModel } : {}),
    };
  }

  /** Модель, которая ищет возможности в этом режиме (по тарифу — Sonnet), для подписей. */
  private searchModel(mode: AnalysisMode, language: Language): string {
    return realModelName(
      stagePolicy(mode, 'discovery', language, this.registry, this.pilotOf()).modelId,
      this.registry,
    );
  }

  /**
   * Что будет, если запустить анализ сейчас (анализ одного вида, B6): без тарифа — бесплатный
   * (доступен ли и почему нет), с тарифом — по тарифу: сколько в сутки, сколько уже запущено и не
   * исчерпан ли месячный предохранитель. Цен в кредитах нет.
   */
  async offer(caller: DiscoveryCaller, language: Language) {
    await this.deps.budget.expire(this.now().toISOString());
    const model = this.searchModel('free', language);
    const tier = caller.guest ? null : this.allowance.tierOf(caller.userId);
    if (tier) {
      const { name, analysesPerDay } = tierById(tier);
      const usedToday = await this.deps.store.count({
        ownerId: caller.userId,
        budgetDay: this.today(),
        mode: 'paid',
      });
      const month = await this.allowance.analysisStatus(caller.userId).catch(() => null);
      const need = this.quote('paid', language, caller.userId).maxUsd;
      const monthLeft = !month || month.spentUsd + need <= month.limitUsd + 1e-9;
      const reason = usedToday >= analysesPerDay ? 'daily' : monthLeft ? null : 'month';
      return {
        free: null,
        tier: {
          id: tier,
          name,
          perDay: analysesPerDay,
          usedToday,
          model,
          ...(reason
            ? {
                available: false as const,
                reason,
                resetsAt: reason === 'daily' ? this.resetsAt() : month!.resetsAt,
              }
            : { available: true as const }),
        },
      };
    }
    const free = await this.freeAvailability(caller, null);
    return {
      free: free.ok
        ? { available: true as const, model }
        : { available: false as const, reason: free.reason, resetsAt: this.resetsAt() },
      tier: null,
      // Больше анализов в сутки — на тарифе (гостю сначала вход).
      loginRequired: caller.guest,
    };
  }

  private async freeAvailability(
    caller: DiscoveryCaller,
    email: string | null,
  ): Promise<
    | { ok: true }
    | { ok: false; reason: 'daily_limit' | 'ip_limit' | 'disposable_email' | 'budget_exhausted' }
  > {
    const day = this.today();
    if (isDisposableEmail(email)) return { ok: false, reason: 'disposable_email' };
    const own = await this.deps.store.count({
      ownerId: caller.userId,
      budgetDay: day,
      mode: 'free',
    });
    if (own >= FREE_PER_OWNER_PER_DAY) return { ok: false, reason: 'daily_limit' };
    if (caller.ipLimited && caller.ipHash) {
      const fromIp = await this.deps.store.count({
        ipHash: caller.ipHash,
        budgetDay: day,
        mode: 'free',
        ipLimited: true,
      });
      if (fromIp >= FREE_PER_IP_PER_DAY) return { ok: false, reason: 'ip_limit' };
    }
    const budget = await this.deps.budget.day(day);
    const need = this.freeReservationCaps('ru', caller.userId).reduce(
      (sum, item) => sum + item.capUsd,
      0,
    );
    // Суток в базе ещё нет — бюджет не тронут, но и он может быть меньше одного сценария.
    const used = budget ? budget.spentUsd + budget.reservedUsd : 0;
    if (used + need > this.deps.freeDailyUsd) {
      return { ok: false, reason: 'budget_exhausted' };
    }
    return { ok: true };
  }

  /** Потолки этапов бесплатного сценария: разбор, поиск возможностей и краткий план. */
  private freeReservationCaps(
    language: Language,
    ownerId: string,
  ): Array<{ stage: StageName; capUsd: number }> {
    const options = this.pilotOf(ownerId);
    return (['context', 'discovery', 'plan'] as const).map((stage) => ({
      stage,
      capUsd: stagePolicy('free', stage, language, this.registry, options).capUsd,
    }));
  }

  private freeUnavailable(
    reason: 'daily_limit' | 'ip_limit' | 'disposable_email' | 'budget_exhausted',
    caller: DiscoveryCaller,
    language: Language,
  ): ServiceError {
    const messages: Record<typeof reason, string> = {
      daily_limit: text(
        language,
        'Бесплатный анализ на сегодня уже использован. Следующий — завтра; на тарифе анализов в сутки больше.',
        'Today’s free analysis has already been used. The next one is tomorrow; a paid plan includes more analyses a day.',
      ),
      ip_limit: text(
        language,
        'С этого подключения сегодня уже запускали много бесплатных анализов. Попробуйте завтра или войдите в аккаунт.',
        'Many free analyses were already started from this connection today. Try tomorrow or sign in.',
      ),
      disposable_email: text(
        language,
        'Бесплатный анализ недоступен для временных почтовых адресов.',
        'The free analysis is not available for temporary email addresses.',
      ),
      // Общий суточный бюджет бесплатных анализов (5.3): без технических слов, без подмены модели.
      budget_exhausted: text(
        language,
        'Лимит бесплатных анализов на сегодня исчерпан. Приходите завтра.',
        "Today's limit of free analyses is used up. Come back tomorrow.",
      ),
    };
    return {
      ok: false,
      status: 409,
      code: 'free_unavailable',
      message: messages[reason],
      details: {
        reason,
        resetsAt: this.resetsAt(),
        loginRequired: caller.guest,
        // Анализ одного вида (B6): больше анализов — на тарифе, а не «за кредиты».
        tierRequired: !caller.guest,
      },
    };
  }

  async create(input: {
    caller: DiscoveryCaller;
    email: string | null;
    text: string;
    language: Language;
    mode?: AnalysisMode;
    confirm?: boolean;
    idempotencyKey: string | null;
  }): Promise<Ok<{ analysis: Analysis; duplicate: boolean }> | ServiceError> {
    const { caller, language } = input;
    const now = this.now();
    const day = this.today();
    await this.deps.budget.expire(now.toISOString());

    if (input.idempotencyKey) {
      const existing = await this.findByIdempotencyKey(caller.userId, input.idempotencyKey);
      if (existing) return { ok: true, analysis: existing, duplicate: true };
    }

    const today = await this.deps.store.count({ ownerId: caller.userId, budgetDay: day });
    if (today >= ANALYSES_PER_OWNER_PER_DAY) {
      return {
        ok: false,
        status: 429,
        code: 'analysis_limit',
        message: text(
          language,
          `Сегодня запущено ${ANALYSES_PER_OWNER_PER_DAY} анализов — это предел на сутки.`,
          `${ANALYSES_PER_OWNER_PER_DAY} analyses were started today — that is the daily maximum.`,
        ),
        details: { resetsAt: this.resetsAt() },
      };
    }

    // Анализ одного вида (ANALYSIS_V2, решение 2): режим выбирает сервер. Без тарифа — бесплатный
    // (общий бюджет, 1 в сутки, краткий план); с тарифом — по тарифу (месячный счётчик анализов,
    // число в сутки по тарифу, полный план). Хранится как 'paid' — без новой миграции.
    const tier = caller.guest ? null : this.allowance.tierOf(caller.userId);
    const mode: AnalysisMode = tier ? 'paid' : 'free';
    if (tier) {
      const perDay = tierById(tier).analysesPerDay;
      const used = await this.deps.store.count({
        ownerId: caller.userId,
        budgetDay: day,
        mode: 'paid',
      });
      if (used >= perDay) {
        return {
          ok: false,
          status: 429,
          code: 'tier_daily_limit',
          message: text(
            language,
            `Сегодня запущено ${perDay} анализов по тарифу ${tierById(tier).name} — это предел на сутки. Приходите завтра.`,
            `${perDay} analyses on the ${tierById(tier).name} plan were started today — that is the daily limit. Come back tomorrow.`,
          ),
          details: { resetsAt: this.resetsAt(), perDay },
        };
      }
    }
    const id = randomUUID();
    let reservations: ReservationRequest[] = [];

    if (mode === 'free') {
      const availability = await this.freeAvailability(caller, input.email);
      if (!availability.ok) return this.freeUnavailable(availability.reason, caller, language);
      reservations = this.freeReservationCaps(language, caller.userId).map((item) => ({
        id: `${id}:${item.stage}:1`,
        analysisId: id,
        stage: item.stage,
        capUsd: item.capUsd,
        expiresAt: new Date(
          now.getTime() + (item.stage === 'context' ? RUNNING_MS : HOLD_MS),
        ).toISOString(),
      }));
      const reserved = await this.deps.budget.reserve(day, this.deps.freeDailyUsd, reservations);
      if (!reserved) return this.freeUnavailable('budget_exhausted', caller, language);
    } else {
      const check = await this.checkPaid(caller, mode, ANALYSIS_STAGES, language, true);
      if (!check.ok) return check;
    }

    const stages: Analysis['stages'] = {};
    for (const stage of STAGE_ORDER) {
      const reservation = reservations.find((item) => item.stage === stage);
      stages[stage] = {
        status: 'pending',
        taskId: `${id}:${stage}:1`,
        costUsd: 0,
        creditsUsd: 0,
        attempts: 0,
        ...(reservation ? { reservationId: reservation.id } : {}),
      };
    }
    const planReservation = reservations.find((item) => item.stage === 'plan');
    if (planReservation) {
      stages.plan = {
        status: 'pending',
        taskId: `${id}:plan:1`,
        costUsd: 0,
        creditsUsd: 0,
        attempts: 0,
        reservationId: planReservation.id,
      };
    }

    const iso = now.toISOString();
    const created = await this.deps.store.create({
      id,
      ownerId: caller.userId,
      guest: caller.guest,
      ipHash: caller.ipHash,
      ipLimited: caller.ipLimited,
      mode,
      language,
      status: 'analyzing',
      inputText: input.text,
      context: null,
      questions: [],
      answers: {},
      summary: null,
      coverage: null,
      source: null,
      stages,
      budgetDay: day,
      idempotencyKey: input.idempotencyKey,
      saved: false,
      createdAt: iso,
      updatedAt: iso,
      version: 1,
    });
    if (created.duplicate) {
      // Гонка двух запросов с одним ключом: второй вернул первый анализ, свои резервы возвращает.
      for (const reservation of reservations) await this.deps.budget.release(reservation.id);
      return { ok: true, analysis: created.analysis, duplicate: true };
    }
    this.schedule(caller, created.analysis.id, 'context');
    return { ok: true, analysis: created.analysis, duplicate: false };
  }

  private async checkPaid(
    caller: DiscoveryCaller,
    mode: AnalysisMode,
    stages: readonly StageName[],
    language: Language,
    confirm: boolean | undefined,
  ): Promise<{ ok: true } | ServiceError> {
    if (caller.guest) {
      return {
        ok: false,
        status: 401,
        code: 'login_required',
        message: text(
          language,
          'Расширенный анализ доступен после входа в аккаунт.',
          'Extended analysis is available after signing in.',
        ),
      };
    }
    const estimate = estimateStages(
      mode,
      stages,
      language,
      this.registry,
      this.pilotOf(caller.userId),
    );
    // По тарифу: месячный счётчик анализов, без подтверждения суммы — анализы входят в тариф.
    if (this.allowance.tierOf(caller.userId)) {
      const status = await this.allowance.analysisStatus(caller.userId).catch(() => null);
      if (status && status.spentUsd + estimate.maxUsd > status.limitUsd + 1e-9) {
        const refusal = allowanceRefusal(language, {
          ok: false,
          code: 'build_allowance_exhausted',
          scope: 'analyses',
          resetsAt: status.resetsAt,
        });
        return {
          ok: false,
          status: refusal.status,
          code: refusal.code,
          message: refusal.message,
          ...(refusal.details ? { details: refusal.details } : {}),
        };
      }
      return { ok: true };
    }
    // Платный анализ платит бесплатный лимит: до запуска — проверка, что на анализ его хватает.
    const allowance = await this.allowance.status(caller.userId).catch(() => null);
    const left = (scope: { spentCredits: number; limitCredits: number } | null | undefined) =>
      scope ? scope.limitCredits - scope.spentCredits : Number.POSITIVE_INFINITY;
    if (allowance && Math.min(left(allowance.month), left(allowance.day)) < estimate.maxCredits) {
      const monthShort = left(allowance.month) < estimate.maxCredits;
      const refusal = allowanceRefusal(language, {
        ok: false,
        code: 'build_allowance_exhausted',
        scope: monthShort ? 'month' : 'day',
        resetsAt: monthShort ? allowance.month.resetsAt : allowance.day!.resetsAt,
      });
      return {
        ok: false,
        status: refusal.status,
        code: refusal.code,
        message: refusal.message,
        details: {
          ...refusal.details,
          typicalCredits: estimate.typicalCredits,
          maxCredits: estimate.maxCredits,
        },
      };
    }
    if (estimate.maxCredits > CONFIRM_ABOVE_CREDITS && !confirm) {
      return {
        ok: false,
        status: 409,
        code: 'confirmation_required',
        message: text(
          language,
          `Это может стоить до ${estimate.maxCredits} кредитов (обычно ≈ ${estimate.typicalCredits}). Подтвердите запуск.`,
          `This may cost up to ${estimate.maxCredits} credits (usually ≈ ${estimate.typicalCredits}). Confirm to start.`,
        ),
        details: { typicalCredits: estimate.typicalCredits, maxCredits: estimate.maxCredits },
      };
    }
    return { ok: true };
  }

  private async findByIdempotencyKey(ownerId: string, key: string): Promise<Analysis | null> {
    const recent = await this.deps.store.list(ownerId, ANALYSES_PER_OWNER_PER_DAY * 3);
    return recent.find((item) => item.idempotencyKey === key) ?? null;
  }

  /** С какого момента анализ гостя ещё жив: созданные раньше истекли (`GUEST_RETENTION_MS`). */
  guestCutoff(): string {
    return new Date(this.now().getTime() - GUEST_RETENTION_MS).toISOString();
  }

  private isExpiredGuest(analysis: Analysis): boolean {
    return analysis.guest && analysis.createdAt < this.guestCutoff();
  }

  /**
   * Стереть истёкшие анализы гостей. Вызывается попутно с обычными запросами, не чаще раза в
   * `GUEST_PURGE_EVERY_MS`: отдельный таймер не нужен, а сбой не мешает самому запросу.
   */
  async purgeExpiredGuests(force = false): Promise<number> {
    const now = this.now().getTime();
    if (!force && now - this.lastGuestPurge < GUEST_PURGE_EVERY_MS) return 0;
    this.lastGuestPurge = now;
    try {
      return await this.deps.store.expireGuests(this.guestCutoff(), this.now().toISOString());
    } catch (error) {
      console.error('[discovery] очистка анализов гостей не прошла', error);
      return 0;
    }
  }

  /** Анализ владельца; этап, зависший дольше `RUNNING_MS` (сервер перезапустился), считается прерванным. */
  async get(
    ownerId: string,
    id: string,
  ): Promise<{ analysis: Analysis; opportunities: Opportunity[] } | null> {
    void this.purgeExpiredGuests();
    let analysis = await this.deps.store.get(ownerId, id);
    // Анализ гостя, так и не перенесённый в аккаунт, живёт ограниченное время.
    if (!analysis || this.isExpiredGuest(analysis)) return null;
    if (!this.running.has(id)) {
      const stuck = STAGE_ORDER.find((stage) => {
        const run = analysis?.stages[stage];
        return (
          run?.status === 'running' &&
          run.startedAt !== undefined &&
          this.now().getTime() - Date.parse(run.startedAt) > RUNNING_MS
        );
      });
      if (stuck) {
        analysis =
          (await this.mutate(ownerId, id, (current) => {
            const run = current.stages[stuck];
            if (!run || run.status !== 'running') return current;
            return {
              ...current,
              status: 'failed',
              stages: {
                ...current.stages,
                [stuck]: {
                  ...run,
                  status: 'failed',
                  finishedAt: this.now().toISOString(),
                  error: {
                    code: 'interrupted',
                    message: text(
                      current.language,
                      'Этап прервался. Повторите его.',
                      'The step was interrupted. Retry it.',
                    ),
                  },
                },
              },
            };
          })) ?? analysis;
      }
    }
    const opportunities = await this.deps.store.opportunities(ownerId, id);
    return { analysis, opportunities };
  }

  async list(ownerId: string, limit = 50): Promise<Analysis[]> {
    void this.purgeExpiredGuests();
    const items = await this.deps.store.list(ownerId, limit);
    return items.filter((item) => !this.isExpiredGuest(item));
  }

  claimGuest(userId: string, guestId: string | null, id: string): Promise<boolean> {
    if (!guestId) return Promise.resolve(false);
    return this.deps.store.claimGuest(userId, guestId, id, this.guestCutoff());
  }

  /** После входа или регистрации: все живые анализы гостя этого браузера переходят в аккаунт. */
  claimAllGuest(userId: string, guestId: string | null): Promise<number> {
    if (!guestId || guestId === userId) return Promise.resolve(0);
    return this.deps.store.claimAllGuest(userId, guestId, this.guestCutoff());
  }

  /** Цена повторного поиска возможностей после изменения ответов (показывается до запуска). */
  rerunQuote(analysis: Analysis, caller: DiscoveryCaller) {
    const options = this.pilotOf(analysis.ownerId);
    const estimate = estimateStages(
      analysis.mode,
      ['discovery'],
      analysis.language,
      this.registry,
      options,
    );
    return {
      model: realModelName(
        stagePolicy(analysis.mode, 'discovery', analysis.language, this.registry, options).modelId,
        this.registry,
      ),
      typicalCredits: estimate.typicalCredits,
      maxCredits: estimate.maxCredits,
      loginRequired: caller.guest,
    };
  }

  /** Цена повтора упавшего этапа: бесплатный этап повторяется за счёт сервиса, платный — за кредиты. */
  retryQuote(analysis: Analysis, caller: DiscoveryCaller) {
    const stage = STAGE_ORDER.find((name) => analysis.stages[name]?.status === 'failed');
    if (analysis.status !== 'failed' || !stage) return null;
    const run = analysis.stages[stage] as StageRun;
    if (analysis.mode === 'free' && run.billing !== 'user') return { stage, sponsored: true };
    const options = this.pilotOf(analysis.ownerId);
    const estimate = estimateStages(
      analysis.mode,
      [stage],
      analysis.language,
      this.registry,
      options,
    );
    return {
      stage,
      sponsored: false,
      model: realModelName(
        stagePolicy(analysis.mode, stage, analysis.language, this.registry, options).modelId,
        this.registry,
      ),
      typicalCredits: estimate.typicalCredits,
      maxCredits: estimate.maxCredits,
      loginRequired: caller.guest,
    };
  }

  /**
   * Черновик ответов, пока анализ ждёт их: модель не вызывается, прогресс переживает перезагрузку
   * страницы и вход в аккаунт. Неизвестные вопросы отбрасываются.
   */
  async saveAnswers(
    caller: DiscoveryCaller,
    id: string,
    given: AnswersBody['answers'],
  ): Promise<Ok<{ analysis: Analysis }> | ServiceError> {
    const current = await this.deps.store.get(caller.userId, id);
    if (!current) return notFound(id);
    if (current.status !== 'needs_answers') return notWaiting(current.language);
    const answers = normalizeAnswers(current.questions, given, false);
    const updated = await this.mutate(caller.userId, id, (analysis) =>
      analysis.status === 'needs_answers' && !sameAnswers(analysis.answers, answers)
        ? { ...analysis, answers }
        : analysis,
    );
    if (!updated) return notFound(id);
    return { ok: true, analysis: updated };
  }

  /**
   * Ответы на вопросы и запуск поиска возможностей.
   *
   * - Анализ ждёт ответов — ответы сохраняются, поиск возможностей запускается.
   * - Отчёт готов, ответы изменены — поиск возможностей запускается заново. Это новая генерация,
   *   поэтому она платная даже у бесплатного анализа (той же моделью, за кредиты, с согласием
   *   `confirm`), а гостю нужен вход.
   * - Ответы не изменились или поиск уже идёт — модель не вызывается (`rerun: false`).
   */
  async continue(
    caller: DiscoveryCaller,
    id: string,
    body: AnswersBody,
  ): Promise<Ok<{ analysis: Analysis; rerun: boolean }> | ServiceError> {
    const current = await this.deps.store.get(caller.userId, id);
    if (!current) return notFound(id);
    if (current.status === 'discovering') return { ok: true, analysis: current, rerun: false };
    if (current.status !== 'needs_answers' && current.status !== 'ready') {
      return notWaiting(current.language);
    }
    const answers = normalizeAnswers(current.questions, body.answers, true);
    const answered = (id: string) => {
      const answer = answers[id];
      return Boolean(answer && 'value' in answer && answer.value.trim());
    };
    // Вопрос о ключевом факте не пропускается: без ответа анализ получится общим.
    const keyMissing = current.questions.filter(
      (question) => needsKeyAnswer(question) && !answered(question.id),
    );
    const missing = current.questions.filter(
      (question) => (!question.optional && !answers[question.id]) || keyMissing.includes(question),
    );
    if (missing.length > 0) {
      return {
        ok: false,
        status: 400,
        code: 'answers_required',
        message:
          keyMissing.length > 0
            ? text(
                current.language,
                'Ответьте на вопросы о том, как устроена работа: без них анализ получится общим. Если точно не знаете — ответьте примерно.',
                'Answer the questions about how the work is done: without them the analysis stays generic. If you are not sure, answer roughly.',
              )
            : text(
                current.language,
                'Ответьте на обязательные вопросы или пропустите их явно.',
                'Answer the required questions or skip them explicitly.',
              ),
        details: { questionIds: missing.map((question) => question.id) },
      };
    }
    if (current.status === 'ready') return this.rerunDiscovery(caller, current, answers, body);

    // Бесплатный анализ: резерв поиска возможностей держится 2 часа. Если пользователь вернулся
    // позже и резерв уже вернулся в бюджет — берём новый или честно говорим, что бюджет исчерпан.
    let discoveryReservation = current.stages.discovery?.reservationId;
    if (current.mode === 'free') {
      await this.deps.budget.expire(this.now().toISOString());
      const held = (await this.deps.budget.forAnalysis(id)).find(
        (item) => item.id === discoveryReservation && item.status === 'held',
      );
      if (!held) {
        discoveryReservation = `${id}:discovery:${randomUUID().slice(0, 8)}`;
        const reserved = await this.deps.budget.reserve(this.today(), this.deps.freeDailyUsd, [
          {
            id: discoveryReservation,
            analysisId: id,
            stage: 'discovery',
            capUsd: stagePolicy(
              'free',
              'discovery',
              current.language,
              this.registry,
              this.pilotOf(current.ownerId),
            ).capUsd,
            expiresAt: new Date(this.now().getTime() + RUNNING_MS).toISOString(),
          },
        ]);
        if (!reserved) return this.freeUnavailable('budget_exhausted', caller, current.language);
      }
    }
    // Запускает поиск только тот запрос, чья запись перевела анализ в «поиск» (двойной клик).
    let applied = false;
    const updated = await this.mutate(caller.userId, id, (analysis) => {
      applied = analysis.status === 'needs_answers';
      return applied
        ? {
            ...analysis,
            answers,
            status: 'discovering',
            stages: {
              ...analysis.stages,
              ...(analysis.stages.discovery && discoveryReservation
                ? {
                    discovery: {
                      ...analysis.stages.discovery,
                      reservationId: discoveryReservation,
                    },
                  }
                : {}),
            },
          }
        : analysis;
    });
    if (!updated) return notFound(id);
    if (applied) this.schedule(caller, id, 'discovery');
    return { ok: true, analysis: updated, rerun: applied };
  }

  private async rerunDiscovery(
    caller: DiscoveryCaller,
    current: Analysis,
    answers: Record<string, AnswerRecord>,
    body: AnswersBody,
  ): Promise<Ok<{ analysis: Analysis; rerun: boolean }> | ServiceError> {
    if (sameAnswers(current.answers, answers)) return { ok: true, analysis: current, rerun: false };
    const language = current.language;
    // Повторный поиск заменяет возможности, а с ними и планы: пока план составляется — нельзя.
    const plans = await this.deps.store.plans(caller.userId, current.id);
    if (plans.some((plan) => plan.status === 'generating')) {
      return {
        ok: false,
        status: 409,
        code: 'plan_in_progress',
        message: text(
          language,
          'Сейчас составляется план. Обновить анализ можно, когда он будет готов.',
          'A plan is being written now. You can update the analysis once it is ready.',
        ),
      };
    }
    if (caller.guest) {
      return {
        ok: false,
        status: 401,
        code: 'login_required',
        message: text(
          language,
          'Обновить анализ с новыми ответами можно после входа: повторный поиск возможностей входит в бесплатный лимит.',
          'Sign in to update the analysis with new answers: a repeated search for opportunities is included in the free allowance.',
        ),
      };
    }
    if (!body.confirm) {
      const quote = this.rerunQuote(current, caller);
      return {
        ok: false,
        status: 409,
        code: 'confirmation_required',
        message: text(
          language,
          `Обновление анализа с новыми ответами стоит ≈ ${quote.typicalCredits} кредитов, не больше ${quote.maxCredits}. Подтвердите запуск.`,
          `Updating the analysis with new answers costs ≈ ${quote.typicalCredits} credits, at most ${quote.maxCredits}. Confirm to start.`,
        ),
        details: {
          model: quote.model,
          typicalCredits: quote.typicalCredits,
          maxCredits: quote.maxCredits,
        },
      };
    }
    const check = await this.checkPaid(caller, current.mode, ['discovery'], language, true);
    if (!check.ok) return check;

    const previous = current.stages.discovery as StageRun;
    const taskId = `${current.id}:discovery:${attemptOf(previous.taskId) + 1}`;
    let applied = false;
    const updated = await this.mutate(caller.userId, current.id, (analysis) => {
      applied = analysis.status === 'ready' && !sameAnswers(analysis.answers, answers);
      return applied
        ? {
            ...analysis,
            answers,
            status: 'discovering',
            stages: {
              ...analysis.stages,
              discovery: {
                status: 'pending',
                taskId,
                costUsd: analysis.stages.discovery?.costUsd ?? 0,
                creditsUsd: analysis.stages.discovery?.creditsUsd ?? 0,
                attempts: analysis.stages.discovery?.attempts ?? 0,
                billing: 'user',
              },
            },
          }
        : analysis;
    });
    if (!updated) return notFound(current.id);
    // Двойной клик: второй запрос видит уже запущенный поиск и ничего не запускает.
    if (applied) this.schedule(caller, current.id, 'discovery');
    return { ok: true, analysis: updated, rerun: applied };
  }

  /** Повтор упавшего этапа: бесплатный — с новым резервом бюджета, платный — с проверкой баланса. */
  async retry(
    caller: DiscoveryCaller,
    id: string,
    confirm?: boolean,
  ): Promise<Ok<{ analysis: Analysis }> | ServiceError> {
    const current = await this.deps.store.get(caller.userId, id);
    if (!current) return notFound(id);
    if (current.status !== 'failed') return { ok: true, analysis: current };
    const stage = STAGE_ORDER.find((name) => current.stages[name]?.status === 'failed');
    if (!stage) return { ok: true, analysis: current };
    const previous = current.stages[stage] as StageRun;
    const attemptNo = attemptOf(previous.taskId) + 1;
    let reservationId: string | undefined;
    // Повтор платного запуска (в том числе повторного поиска у бесплатного анализа) — за кредиты.
    const sponsored = current.mode === 'free' && previous.billing !== 'user';

    if (sponsored) {
      const capUsd = stagePolicy(
        'free',
        stage,
        current.language,
        this.registry,
        this.pilotOf(current.ownerId),
      ).capUsd;
      reservationId = `${id}:${stage}:${attemptNo}`;
      const reserved = await this.deps.budget.reserve(this.today(), this.deps.freeDailyUsd, [
        {
          id: reservationId,
          analysisId: id,
          stage,
          capUsd,
          expiresAt: new Date(this.now().getTime() + RUNNING_MS).toISOString(),
        },
      ]);
      if (!reserved) return this.freeUnavailable('budget_exhausted', caller, current.language);
    } else {
      const check = await this.checkPaid(caller, current.mode, [stage], current.language, confirm);
      if (!check.ok) return check;
    }

    const updated = await this.mutate(caller.userId, id, (analysis) => ({
      ...analysis,
      status: stage === 'context' ? 'analyzing' : 'discovering',
      stages: {
        ...analysis.stages,
        [stage]: {
          status: 'pending',
          taskId: `${id}:${stage}:${attemptNo}`,
          costUsd: previous.costUsd,
          creditsUsd: previous.creditsUsd,
          attempts: previous.attempts,
          ...(reservationId ? { reservationId } : {}),
          ...(previous.billing ? { billing: previous.billing } : {}),
        },
      },
    }));
    if (!updated) return notFound(id);
    this.schedule(caller, id, stage);
    return { ok: true, analysis: updated };
  }

  /** «Сохранить анализ»: только в аккаунте — гостю нужен вход (анализ перейдёт в аккаунт). */
  async setSaved(
    caller: DiscoveryCaller,
    id: string,
    saved: boolean,
  ): Promise<Ok<{ analysis: Analysis }> | ServiceError> {
    const current = await this.deps.store.get(caller.userId, id);
    if (!current) return notFound(id);
    if (caller.guest) {
      return {
        ok: false,
        status: 401,
        code: 'login_required',
        message: text(
          current.language,
          'Сохранить анализ можно после входа: он перейдёт в ваш аккаунт.',
          'Sign in to save the analysis: it will move to your account.',
        ),
      };
    }
    const updated = await this.mutate(caller.userId, id, (analysis) =>
      analysis.saved === saved ? analysis : { ...analysis, saved },
    );
    if (!updated) return notFound(id);
    return { ok: true, analysis: updated };
  }

  /**
   * Удалить анализ. Пока этап выполняется — нельзя (иначе этап запишет результат в пустоту и
   * спишет за него). Неиспользованные резервы бесплатного бюджета возвращаются. Суточные лимиты
   * удаление не обнуляет: запись остаётся без содержимого.
   */
  async remove(caller: DiscoveryCaller, id: string): Promise<Ok<object> | ServiceError> {
    const current = await this.get(caller.userId, id);
    if (!current) return notFound(id);
    const { analysis } = current;
    if (analysis.status === 'analyzing' || analysis.status === 'discovering') {
      return {
        ok: false,
        status: 409,
        code: 'analysis_busy',
        message: text(
          analysis.language,
          'Анализ ещё выполняется. Удалить его можно, когда этап закончится.',
          'The analysis is still running. You can delete it once the step finishes.',
        ),
      };
    }
    const removed = await this.deps.store.remove(caller.userId, id, this.now().toISOString());
    if (!removed) return notFound(id);
    for (const reservation of await this.deps.budget.forAnalysis(id)) {
      if (reservation.status === 'held') await this.deps.budget.release(reservation.id);
    }
    return { ok: true };
  }

  // ─── Планы внедрения ────────────────────────────────────────────────────────

  /**
   * Что доступно для планов анализа. Бесплатный анализ включает один краткий план (GPT-6 Luna,
   * за счёт сервиса); остальные планы — полные, за кредиты: у бесплатного и платного анализа —
   * MiMo-V2.6 Pro, у «Глубокого анализа» — Claude Sonnet 5.5.
   */
  planOffer(analysis: Analysis, caller: DiscoveryCaller) {
    const tier = caller.guest ? null : this.allowance.tierOf(caller.userId);
    const ledger = analysis.stages.plan;
    const mode = paidPlanMode(analysis);
    const estimate = estimateStages(mode, ['plan'], analysis.language, this.registry);
    return {
      free:
        !tier && analysis.mode === 'free' && ledger?.status === 'pending'
          ? { available: true as const, model: realModelName(MODEL_BY_MODE.free, this.registry) }
          : {
              available: false as const,
              usedFor: analysis.mode === 'free' ? (ledger?.opportunityId ?? null) : null,
            },
      // Полный план (B6): входит в тариф; без тарифа — требование тарифа, без цены в кредитах.
      paid: {
        model: realModelName(MODEL_BY_MODE[mode], this.registry),
        typicalCredits: estimate.typicalCredits,
        maxCredits: estimate.maxCredits,
        loginRequired: caller.guest,
        included: tier !== null,
        tierRequired: !caller.guest && tier === null,
        confirmationRequired: false,
      },
    };
  }

  plansOf(ownerId: string, analysisId: string): Promise<Plan[]> {
    return this.deps.store.plans(ownerId, analysisId);
  }

  /**
   * План для возможности. Уже есть — возвращается без вызова модели. Неподдерживаемой
   * возможности план не составляется. Бесплатный анализ: первый план — краткий и бесплатный
   * (резерв бюджета взят при создании анализа), следующие — за кредиты.
   */
  async createPlan(input: {
    caller: DiscoveryCaller;
    analysisId: string;
    opportunityId: string;
    confirm?: boolean;
  }): Promise<Ok<{ plan: Plan; created: boolean }> | ServiceError> {
    const { caller, analysisId, opportunityId } = input;
    const analysis = await this.deps.store.get(caller.userId, analysisId);
    if (!analysis) return notFound(analysisId);
    const language = analysis.language;
    if (analysis.status !== 'ready') {
      return {
        ok: false,
        status: 409,
        code: 'analysis_not_ready',
        message: text(
          language,
          'План можно составить, когда анализ готов.',
          'A plan can be written once the analysis is ready.',
        ),
      };
    }
    const stored = (await this.deps.store.opportunities(caller.userId, analysisId)).find(
      (item) => item.id === opportunityId,
    );
    const opportunity =
      stored && withOwnAccess(stored, this.deps.ownServicesOpen?.(caller) ?? false, language);
    if (!opportunity) {
      return {
        ok: false,
        status: 404,
        code: 'opportunity_not_found',
        message: text(language, 'Возможность не найдена.', 'Opportunity not found.'),
      };
    }
    if (opportunity.feasibilityStatus === 'not_supported') {
      return {
        ok: false,
        status: 409,
        code: 'opportunity_not_supported',
        message: text(
          language,
          'Ketner пока не умеет этого, поэтому план внедрения здесь не составляется.',
          'Ketner cannot do this yet, so no implementation plan is written here.',
        ),
      };
    }
    const existing = (await this.deps.store.plans(caller.userId, analysisId)).find(
      (plan) => plan.opportunityId === opportunityId,
    );
    if (existing) return { ok: true, plan: existing, created: false };

    const id = randomUUID();
    const planTier = caller.guest ? null : this.allowance.tierOf(caller.userId);
    // С тарифом план всегда полный (ANALYSIS_V2 5.5); без тарифа — один краткий бесплатный.
    const useFree =
      !planTier && analysis.mode === 'free' && analysis.stages.plan?.status === 'pending';
    const mode: AnalysisMode = useFree ? 'free' : paidPlanMode(analysis);
    let reservationId: string | undefined;

    if (useFree) {
      // Резерв краткого плана держится 2 часа после создания анализа; истёк — берём новый.
      await this.deps.budget.expire(this.now().toISOString());
      const ledgerReservation = analysis.stages.plan?.reservationId;
      const held = (await this.deps.budget.forAnalysis(analysisId)).find(
        (item) => item.id === ledgerReservation && item.status === 'held',
      );
      reservationId = held?.id;
      if (!held) {
        reservationId = `${analysisId}:plan:${randomUUID().slice(0, 8)}`;
        const reserved = await this.deps.budget.reserve(this.today(), this.deps.freeDailyUsd, [
          {
            id: reservationId,
            analysisId,
            stage: 'plan',
            capUsd: stagePolicy('free', 'plan', language, this.registry).capUsd,
            expiresAt: new Date(this.now().getTime() + RUNNING_MS).toISOString(),
          },
        ]);
        if (!reserved) return this.freePlanUnavailable(analysis, caller);
      }
      // Бесплатный план — один на анализ: отмечаем, для какой возможности он использован.
      let claimed = false;
      await this.mutate(caller.userId, analysisId, (current) => {
        const ledger = current.stages.plan;
        claimed = ledger?.status === 'pending';
        if (!claimed || !ledger) return current;
        return {
          ...current,
          stages: {
            ...current.stages,
            plan: {
              ...ledger,
              // done — «бесплатный план использован»; ход генерации — в самом плане.
              status: 'done',
              opportunityId,
              ...(reservationId ? { reservationId } : {}),
              startedAt: this.now().toISOString(),
            },
          },
        };
      });
      if (!claimed) {
        // Бесплатный план только что использован другим запросом: дальше — только за кредиты
        // и только с согласием, поэтому отвечаем ценой, а не списываем молча.
        if (reservationId && reservationId !== ledgerReservation)
          await this.deps.budget.release(reservationId);
        return this.paidPlanConfirmation(analysis, caller);
      }
    } else {
      if (caller.guest)
        return (await this.checkPaid(caller, mode, ['plan'], language, true)) as ServiceError;
      // Полный план — по тарифу (ANALYSIS_V2 5.5): без тарифа краткий план один на анализ.
      if (!planTier) return this.tierRequiredForPlan(language);
      const check = await this.checkPaid(caller, mode, ['plan'], language, true);
      if (!check.ok) return check;
    }

    const iso = this.now().toISOString();
    const created = await this.deps.store.createPlan({
      id,
      analysisId,
      opportunityId,
      ownerId: caller.userId,
      kind: useFree ? 'brief' : 'full',
      mode,
      sponsored: useFree,
      status: 'generating',
      opportunityTitle: opportunity.title,
      summary: null,
      steps: [],
      risks: [],
      successCriteria: [],
      run: {
        status: 'pending',
        taskId: `${id}:plan:1`,
        costUsd: 0,
        creditsUsd: 0,
        attempts: 0,
        ...(useFree ? {} : { billing: 'user' as const }),
        ...(reservationId ? { reservationId } : {}),
      },
      createdAt: iso,
      updatedAt: iso,
      version: 1,
    });
    if (!created || created.duplicate) {
      // Гонка: план этой возможности уже создан другим запросом — бесплатный план не тратим.
      if (useFree) {
        await this.mutate(caller.userId, analysisId, (current) =>
          current.stages.plan?.opportunityId === opportunityId
            ? {
                ...current,
                stages: {
                  ...current.stages,
                  plan: { ...current.stages.plan, status: 'pending', opportunityId: undefined },
                },
              }
            : current,
        );
      }
      if (!created) return notFound(analysisId);
      return { ok: true, plan: created.plan, created: false };
    }
    this.schedulePlan(caller, created.plan.id);
    return { ok: true, plan: created.plan, created: true };
  }

  private paidPlanConfirmation(analysis: Analysis, caller: DiscoveryCaller): ServiceError {
    const { paid } = this.planOffer(analysis, caller);
    return {
      ok: false,
      status: 409,
      code: 'confirmation_required',
      message: text(
        analysis.language,
        `План за кредиты: ≈ ${paid.typicalCredits}, не больше ${paid.maxCredits} кредитов (${paid.model}). Подтвердите запуск.`,
        `A plan for credits: ≈ ${paid.typicalCredits}, at most ${paid.maxCredits} credits (${paid.model}). Confirm to start.`,
      ),
      details: {
        model: paid.model,
        typicalCredits: paid.typicalCredits,
        maxCredits: paid.maxCredits,
      },
    };
  }

  /** Полный план без тарифа: требование тарифа, без цены в кредитах. */
  private tierRequiredForPlan(language: Language): ServiceError {
    return {
      ok: false,
      status: 402,
      code: 'tier_required',
      message: text(
        language,
        'Полный план — на тарифе. Без тарифа к анализу входит один краткий план.',
        'A full plan comes with a paid plan. Without one, an analysis includes one short plan.',
      ),
    };
  }

  private freePlanUnavailable(analysis: Analysis, caller: DiscoveryCaller): ServiceError {
    const offer = this.planOffer(analysis, caller);
    return {
      ok: false,
      status: 409,
      code: 'free_unavailable',
      message: text(
        analysis.language,
        'Бесплатные анализы и планы на сегодня закончились — их число в сутки ограничено.',
        'Free analyses and plans for today have run out — their number per day is limited.',
      ),
      details: {
        reason: 'budget_exhausted',
        resetsAt: this.resetsAt(),
        loginRequired: caller.guest,
        paid: {
          model: offer.paid.model,
          typicalCredits: offer.paid.typicalCredits,
          maxCredits: offer.paid.maxCredits,
        },
      },
    };
  }

  /** План владельца; генерация, зависшая дольше `RUNNING_MS`, считается прерванной. */
  async getPlan(ownerId: string, planId: string): Promise<Plan | null> {
    const plan = await this.deps.store.getPlan(ownerId, planId);
    if (!plan) return null;
    const run = plan.run;
    if (
      !this.running.has(planId) &&
      run.status === 'running' &&
      run.startedAt &&
      this.now().getTime() - Date.parse(run.startedAt) > RUNNING_MS
    ) {
      return (
        (await this.mutatePlan(ownerId, planId, (current) =>
          current.run.status === 'running'
            ? {
                ...current,
                status: 'failed',
                run: {
                  ...current.run,
                  status: 'failed',
                  finishedAt: this.now().toISOString(),
                  error: {
                    code: 'interrupted',
                    message: text(
                      'ru',
                      'Составление плана прервалось. Повторите его.',
                      'Writing the plan was interrupted. Retry it.',
                    ),
                  },
                },
              }
            : current,
        )) ?? plan
      );
    }
    return plan;
  }

  /** Цена повтора упавшего плана: бесплатный повторяется за счёт сервиса, платный — за кредиты. */
  planRetryQuote(plan: Plan, caller: DiscoveryCaller, language: Language) {
    if (plan.status !== 'failed') return null;
    if (plan.sponsored) return { sponsored: true as const };
    const estimate = estimateStages(plan.mode, ['plan'], language, this.registry);
    return {
      sponsored: false as const,
      model: realModelName(MODEL_BY_MODE[plan.mode], this.registry),
      typicalCredits: estimate.typicalCredits,
      maxCredits: estimate.maxCredits,
      loginRequired: caller.guest,
    };
  }

  async retryPlan(
    caller: DiscoveryCaller,
    planId: string,
    confirm?: boolean,
  ): Promise<Ok<{ plan: Plan }> | ServiceError> {
    const plan = await this.getPlan(caller.userId, planId);
    if (!plan) return planNotFound(planId);
    if (plan.status !== 'failed') return { ok: true, plan };
    const analysis = await this.deps.store.get(caller.userId, plan.analysisId);
    if (!analysis) return planNotFound(planId);
    const attemptNo = attemptOf(plan.run.taskId) + 1;
    let reservationId: string | undefined;
    if (plan.sponsored) {
      reservationId = `${plan.id}:plan:${attemptNo}`;
      const reserved = await this.deps.budget.reserve(this.today(), this.deps.freeDailyUsd, [
        {
          id: reservationId,
          analysisId: plan.analysisId,
          stage: 'plan',
          capUsd: stagePolicy('free', 'plan', analysis.language, this.registry).capUsd,
          expiresAt: new Date(this.now().getTime() + RUNNING_MS).toISOString(),
        },
      ]);
      if (!reserved) return this.freePlanUnavailable(analysis, caller);
    } else {
      const check = await this.checkPaid(caller, plan.mode, ['plan'], analysis.language, confirm);
      if (!check.ok) return check;
    }
    let applied = false;
    const updated = await this.mutatePlan(caller.userId, planId, (current) => {
      applied = current.status === 'failed';
      if (!applied) return current;
      return {
        ...current,
        status: 'generating',
        run: {
          status: 'pending',
          taskId: `${current.id}:plan:${attemptNo}`,
          costUsd: current.run.costUsd,
          creditsUsd: current.run.creditsUsd,
          attempts: current.run.attempts,
          ...(current.run.billing ? { billing: current.run.billing } : {}),
          ...(reservationId ? { reservationId } : {}),
        },
      };
    });
    if (!updated) return planNotFound(planId);
    if (applied) this.schedulePlan(caller, planId);
    else if (reservationId) await this.deps.budget.release(reservationId);
    return { ok: true, plan: updated };
  }

  /** Статус шага плана: сохраняется сразу, модель не вызывается. */
  async updatePlanStep(
    caller: DiscoveryCaller,
    planId: string,
    stepId: string,
    status: PlanStepStatus,
  ): Promise<Ok<{ plan: Plan }> | ServiceError> {
    const plan = await this.deps.store.getPlan(caller.userId, planId);
    if (!plan) return planNotFound(planId);
    if (plan.status !== 'ready' || !plan.steps.some((step) => step.id === stepId)) {
      return {
        ok: false,
        status: 404,
        code: 'step_not_found',
        message: text('ru', 'Шаг плана не найден.', 'Plan step not found.'),
      };
    }
    const at = this.now().toISOString();
    const updated = await this.mutatePlan(caller.userId, planId, (current) => ({
      ...current,
      steps: current.steps.map((step) =>
        step.id === stepId && step.status !== status ? { ...step, status, updatedAt: at } : step,
      ),
    }));
    if (!updated) return planNotFound(planId);
    return { ok: true, plan: updated };
  }

  private schedulePlan(caller: DiscoveryCaller, planId: string): void {
    const job = this.runPlan(caller, planId)
      .catch(async (error: unknown) => {
        console.error(`[discovery] план ${planId} упал`, error);
        await this.mutatePlan(caller.userId, planId, (plan) => ({
          ...plan,
          status: 'failed',
          run: {
            ...plan.run,
            status: 'failed',
            finishedAt: this.now().toISOString(),
            error: { code: 'internal_error', message: 'Внутренняя ошибка. Повторите.' },
          },
        }));
      })
      // Отметка «план упал» сама пишет в базу; если база недоступна, её отказ тоже ловится здесь,
      // иначе необработанный отказ завершил бы процесс (инцидент 26.11.2026).
      .catch((error: unknown) => {
        console.error(`[discovery] план ${planId}: отметка о сбое не записана`, error);
      })
      .finally(() => {
        if (this.running.get(planId) === job) this.running.delete(planId);
      });
    this.running.set(planId, job);
  }

  private async runPlan(caller: DiscoveryCaller, planId: string): Promise<void> {
    const startedAt = this.now().toISOString();
    const started = await this.mutatePlan(caller.userId, planId, (plan) =>
      plan.run.status === 'pending'
        ? { ...plan, run: { ...plan.run, status: 'running', startedAt } }
        : plan,
    );
    if (!started || started.run.status !== 'running' || started.run.startedAt !== startedAt) return;
    const run = started.run;
    if (started.sponsored && run.reservationId) {
      await this.deps.budget.start(
        run.reservationId,
        new Date(this.now().getTime() + RUNNING_MS).toISOString(),
      );
    }
    const analysis = await this.deps.store.get(caller.userId, started.analysisId);
    const opportunity = analysis
      ? (await this.deps.store.opportunities(caller.userId, started.analysisId)).find(
          (item) => item.id === started.opportunityId,
        )
      : undefined;
    if (!analysis || !opportunity) {
      if (started.sponsored && run.reservationId) await this.deps.budget.release(run.reservationId);
      return;
    }
    const language = analysis.language;
    const answers = analysis.questions.map((question) => {
      const answer = analysis.answers[question.id];
      return { question, value: answer && 'value' in answer ? answer.value : null };
    });
    const result = await this.task({
      gateway: this.deps.gateway,
      caller,
      taskId: run.taskId,
      conversationId: `discovery:${analysis.id}`,
      billing: started.sponsored ? 'sponsored' : 'user',
      policy: stagePolicy(started.mode, 'plan', language, this.registry),
      language,
      ...(this.deps.providerTimeoutMs ? { providerTimeoutMs: this.deps.providerTimeoutMs } : {}),
      systemPrompt: planSystemPrompt(language, started.kind),
      userMessage: planUserMessage(language, analysis.context, answers, {
        title: opportunity.title,
        problem: opportunity.problem,
        solution: opportunity.solution,
        // Анализ мог быть сделан, пока функция была включена: выключенную возможность план не видит.
        whatItTakes: [...opportunity.feasibility.blockers, ...opportunity.feasibility.available]
          .filter((item) => isCapabilityReleased(item.capability))
          .map((item) => ({ need: item.label, status: item.status, hint: item.hint })),
        dataNeeded: opportunity.dataNeeded,
        simplerOption: opportunity.simplerOption ?? null,
        integrationsNeeded: opportunity.integrationsNeeded,
        effort: opportunity.effort,
        risks: opportunity.risks,
        limitations: opportunity.limitations,
        successCriteria: opportunity.successCriteria,
        firstStep: opportunity.firstStep,
        // Готовый инструмент — только если он сейчас реализован и включён (иначе план «вручную»).
        readyTool:
          opportunity.recipe && galleryTemplates().some((item) => item.id === opportunity.recipe)
            ? opportunity.recipe
            : null,
        readySection: isOwnService(opportunity.recipe)
          ? {
              name: OWN_SERVICES[opportunity.recipe].name[language],
              does: OWN_SERVICES[opportunity.recipe].forPrompt[language],
            }
          : undefined,
      }),
      schema: planOutputSchema,
      templateOutput: planTemplate(language),
    });
    if (started.sponsored && run.reservationId)
      await this.deps.budget.settle(run.reservationId, result.costUsd);
    const finishedAt = this.now().toISOString();
    await this.mutatePlan(caller.userId, planId, (plan) => {
      const costs = {
        costUsd: round6(plan.run.costUsd + result.costUsd),
        creditsUsd: round6(plan.run.creditsUsd + result.creditsUsd),
        attempts: plan.run.attempts + result.attempts.length,
        finishedAt,
      };
      if (!result.ok) {
        return {
          ...plan,
          status: 'failed',
          run: {
            ...plan.run,
            ...costs,
            status: 'failed',
            error: { code: result.code, message: result.message },
          },
        };
      }
      return {
        ...plan,
        status: 'ready',
        summary: result.data.summary,
        steps: normalizePlanSteps(result.data.steps, plan.kind),
        risks: result.data.risks,
        successCriteria: result.data.successCriteria,
        run: {
          ...plan.run,
          ...costs,
          status: 'done',
          model: { id: result.model.id, name: realModelName(result.model.id, this.registry) },
        },
      };
    });
  }

  private async mutatePlan(
    ownerId: string,
    planId: string,
    change: (plan: Plan) => Plan,
  ): Promise<Plan | null> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.deps.store.getPlan(ownerId, planId);
      if (!current) return null;
      const next = change(current);
      if (next === current) return current;
      const saved = await this.deps.store.updatePlan(
        { ...next, updatedAt: this.now().toISOString() },
        current.version,
      );
      if (saved) return saved;
    }
    throw new Error(`discovery: не удалось сохранить план ${planId} — запись постоянно меняется`);
  }

  /** Все этапы, запущенные в фоне, завершились (для тестов и остановки сервера). */
  /**
   * Правка профиля бизнеса человеком (discovery/profile.ts). Модель не вызывается: профиль
   * влияет на смету только через сигналы объёма и полноты, и смета пересчитывается кодом.
   */
  async updateProfile(
    caller: DiscoveryCaller,
    id: string,
    profile: BusinessProfile,
  ): Promise<Ok<{ analysis: Analysis }> | ServiceError> {
    const current = await this.deps.store.get(caller.userId, id);
    if (!current) return notFound(id);
    if (!current.context) {
      return {
        ok: false,
        status: 409,
        code: 'profile_not_ready',
        message: text(
          current.language,
          'Профиль появится после разбора описания.',
          'The profile appears after the description is analyzed.',
        ),
      };
    }
    const saved = await this.mutate(caller.userId, id, (analysis) =>
      analysis.context
        ? { ...analysis, context: { ...analysis.context, profile: { ...profile, edited: true } } }
        : analysis,
    );
    if (!saved) return notFound(id);
    return { ok: true, analysis: saved };
  }

  async whenIdle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
  }

  private schedule(caller: DiscoveryCaller, id: string, stage: StageName): void {
    const job = this.runStage(caller, id, stage)
      .catch((error: unknown) => {
        console.error(`[discovery] ${id}: этап ${stage} упал`, error);
        return this.failStage(
          caller.userId,
          id,
          stage,
          {
            code: 'internal_error',
            message: text(
              'ru',
              'Внутренняя ошибка. Повторите этап.',
              'Internal error. Retry the step.',
            ),
          },
          0,
          0,
          0,
        );
      })
      // Отметка «этап упал» сама пишет в базу; её отказ тоже ловится (инцидент 26.11.2026).
      .catch((error: unknown) => {
        console.error(`[discovery] ${id}: отметка о сбое этапа ${stage} не записана`, error);
      })
      .finally(() => {
        if (this.running.get(id) === job) this.running.delete(id);
      });
    this.running.set(id, job);
  }

  private async runStage(caller: DiscoveryCaller, id: string, stage: StageName): Promise<void> {
    const startedAt = this.now().toISOString();
    const started = await this.mutate(caller.userId, id, (analysis) => {
      const run = analysis.stages[stage];
      if (!run || run.status !== 'pending') return analysis;
      return {
        ...analysis,
        stages: { ...analysis.stages, [stage]: { ...run, status: 'running', startedAt } },
      };
    });
    const run = started?.stages[stage];
    if (!started || !run || run.status !== 'running' || run.startedAt !== startedAt) return;

    const sponsored = started.mode === 'free' && run.billing !== 'user';
    if (sponsored && run.reservationId) {
      await this.deps.budget.start(
        run.reservationId,
        new Date(this.now().getTime() + RUNNING_MS).toISOString(),
      );
    }
    const pilot = this.pilotOf(started.ownerId);
    const policy = stagePolicy(started.mode, stage, started.language, this.registry, pilot);
    const common = {
      gateway: this.deps.gateway,
      caller,
      taskId: run.taskId,
      conversationId: `discovery:${id}`,
      billing: sponsored ? ('sponsored' as const) : ('user' as const),
      policy,
      language: started.language,
      ...(this.deps.providerTimeoutMs ? { providerTimeoutMs: this.deps.providerTimeoutMs } : {}),
    };

    if (stage === 'context') {
      const site = await this.siteFor(caller.userId, id, started);
      const result = await this.task({
        ...common,
        systemPrompt: contextSystemPrompt(started.language),
        userMessage: contextUserMessage(started.inputText, site),
        schema: contextOutputSchema,
        templateOutput: contextTemplate(started.inputText, started.language),
      });
      if (sponsored && run.reservationId)
        await this.deps.budget.settle(run.reservationId, result.costUsd);
      if (!result.ok) {
        await this.failStage(
          caller.userId,
          id,
          stage,
          result,
          result.costUsd,
          result.creditsUsd,
          result.attempts.length,
        );
        return;
      }
      const checked = verifyTaskNumbers(result.data, started.inputText);
      // Находки по сайту — только с цитатой, которая есть на названной странице (evidence.ts).
      const context = { ...checked, siteFindings: verifySiteFindings(checked.siteFindings, site) };
      // Минимум фактов: о каждом неизвестном ключевом факте — обязательный вопрос (key-facts.ts).
      const questions = gateQuestions(context, started.language);
      const after = await this.mutate(caller.userId, id, (analysis) => ({
        ...analysis,
        context,
        questions,
        status: questions.length > 0 ? 'needs_answers' : 'discovering',
        stages: {
          ...analysis.stages,
          context: {
            ...(analysis.stages.context as StageRun),
            status: 'done',
            model: { id: result.model.id, name: realModelName(result.model.id, this.registry) },
            costUsd: round6((analysis.stages.context?.costUsd ?? 0) + result.costUsd),
            creditsUsd: round6((analysis.stages.context?.creditsUsd ?? 0) + result.creditsUsd),
            attempts: (analysis.stages.context?.attempts ?? 0) + result.attempts.length,
            finishedAt: this.now().toISOString(),
          },
        },
      }));
      // Вопросов нет — поиск возможностей сразу, в той же фоновой задаче.
      if (after?.status === 'discovering') await this.runStage(caller, id, 'discovery');
      return;
    }

    if (stage === 'discovery') {
      const context = started.context as ContextOutput;
      const answers = started.questions.map((question) => {
        const answer = started.answers[question.id];
        return { question, value: answer && 'value' in answer ? answer.value : null };
      });
      const result = await this.task({
        ...common,
        systemPrompt: discoverySystemPrompt(
          started.language,
          this.deps.workCatalog
            ? await this.deps.workCatalog(started.language).catch(() => undefined)
            : undefined,
          pilot.pilot ? 'pilot' : 'current',
        ),
        userMessage: discoveryUserMessage(
          started.language,
          context,
          answers,
          playbookForPrompt(
            playbookFor(context.profile?.industry, context.profile?.businessModel),
            started.language,
          ),
          // Описание человека — чтобы «что теряется» могло сослаться на его слова дословно.
          started.inputText,
        ),
        schema: discoveryOutputSchema,
        templateOutput: discoveryTemplate(started.language),
      });
      if (sponsored && run.reservationId)
        await this.deps.budget.settle(run.reservationId, result.costUsd);
      if (!result.ok) {
        await this.failStage(
          caller.userId,
          id,
          stage,
          result,
          result.costUsd,
          result.creditsUsd,
          result.attempts.length,
        );
        return;
      }
      const opportunities = this.buildOpportunities(started, context, result.data, caller);
      await this.deps.store.setOpportunities(caller.userId, id, opportunities);
      const coverage = normalizeCoverage(
        result.data.coverage,
        opportunities.map((item) => item.area),
      );
      await this.mutate(caller.userId, id, (analysis) => ({
        ...analysis,
        summary: result.data.summary,
        coverage,
        status: 'ready',
        stages: {
          ...analysis.stages,
          discovery: {
            ...(analysis.stages.discovery as StageRun),
            status: 'done',
            model: { id: result.model.id, name: realModelName(result.model.id, this.registry) },
            costUsd: round6((analysis.stages.discovery?.costUsd ?? 0) + result.costUsd),
            creditsUsd: round6((analysis.stages.discovery?.creditsUsd ?? 0) + result.creditsUsd),
            attempts: (analysis.stages.discovery?.attempts ?? 0) + result.attempts.length,
            finishedAt: this.now().toISOString(),
          },
        },
      }));
    }
  }

  /**
   * Сайт из описания: читается один раз перед разбором задачи, результат сохраняется в анализе
   * (повтор этапа сайт заново не открывает). Сайт не открылся — анализ идёт по тексту, а отчёт
   * честно говорит, что сайт прочитать не удалось.
   */
  private async siteFor(
    ownerId: string,
    id: string,
    analysis: Analysis,
  ): Promise<Extract<SiteSource, { ok: true }> | null> {
    if (analysis.source) return analysis.source.ok ? analysis.source : null;
    const url = findSiteUrl(analysis.inputText);
    if (!url) return null;
    const result = await (this.deps.readSite ?? crawlSite)(url).catch((): SiteResult => ({
      ok: false,
      url,
      reason: 'unreachable',
    }));
    const fetchedAt = this.now().toISOString();
    const source: SiteSource = result.ok
      ? {
          url: result.url,
          ok: true,
          title: result.title,
          description: result.description,
          text: result.text,
          fetchedAt,
          ...('pages' in result ? { pages: result.pages, facts: result.facts } : {}),
        }
      : { url: result.url, ok: false, reason: result.reason, fetchedAt };
    await this.mutate(ownerId, id, (current) => ({ ...current, source }));
    return source.ok ? source : null;
  }

  /**
   * Проверки сервера над возможностью от модели (анализ 28.11.2026):
   * - личный помощник живёт в чате: пока чат закрыт, он не называется недостающим — у постов это
   *   «Публикация постов по расписанию» (`auto_posting`, «скоро»), у остального — тексты ИИ; рецепт
   *   помощника при закрытом чате недоступен (analysis-map.ts), карточка — «скоро»;
   * - канал клиента, которого у Ketner нет (channel-guard.ts): у карточки с готовой автоматизацией
   *   он убирается из текста, у остальных в требования добавляется `messengers` — «скоро».
   */
  private guardOpportunity(
    item: DiscoveryOutput['opportunities'][number],
    user: UserCapabilities,
    language: Language,
  ): DiscoveryOutput['opportunities'][number] {
    let next = item;
    if (!productSwitch('chat') && next.requires.includes('personal_assistant')) {
      const posts = /пост|публикац|контент|рассылк|post|publish|content|newsletter/i.test(
        `${next.title} ${next.solution}`,
      );
      const rest = next.requires.filter((id) => id !== 'personal_assistant');
      const added: CapabilityId = posts ? 'auto_posting' : 'text_generation';
      next = { ...next, requires: rest.includes(added) ? rest : [...rest, added] };
    }
    const channels = customerChannelsIn(next.title, next.problem, next.solution);
    if (channels.length === 0 || next.requires.includes('messengers')) return next;
    const now = acceptedRecipe(
      next.recipe,
      assessFeasibility(next.requires, user, language, next.otherRequirement).status,
      next.requires,
    );
    if (now) {
      return {
        ...next,
        title: withoutCustomerChannels(next.title),
        problem: withoutCustomerChannels(next.problem),
        solution: withoutCustomerChannels(next.solution),
      };
    }
    return { ...next, requires: [...next.requires, 'messengers'] };
  }

  private buildOpportunities(
    analysis: Analysis,
    context: ContextOutput,
    output: DiscoveryOutput,
    caller: DiscoveryCaller,
  ): Opportunity[] {
    const user = this.deps.userCapabilities(caller);
    const createdAt = this.now().toISOString();
    const effortRank = { low: 0, medium: 1, high: 2 } as const;
    // Клиенты пишут в каналы, которых у Ketner нет, а модель не предложила бота для клиентов —
    // сервер добавляет его сам (customer-bot-offer.ts): «пока не поддерживается» не должно быть
    // единственным ответом на переписку с клиентами.
    const channels = unsupportedMessagingChannels(context.profile?.customerChannels);
    const offersBot = (items: DiscoveryOutput['opportunities']) =>
      items.some(
        (item) =>
          acceptedRecipe(
            item.recipe,
            assessFeasibility(item.requires, user, analysis.language, item.otherRequirement).status,
            item.requires,
          ) === 'customer_bot',
      );
    // Агент для клиентов с «заявка → таблица / менеджер» — готовая автоматизация (lead-templates.ts).
    const guarded = output.opportunities.map((item) =>
      withLeadTemplates(
        this.guardOpportunity(withOwnService(item, analysis), user, analysis.language),
      ),
    );
    const serverBot =
      channels.length > 0 && !offersBot(guarded)
        ? customerBotOffer(analysis.language, channels)
        : null;
    const drafts = [...guarded, ...(serverBot ? [serverBot] : [])];
    const evidence = {
      site: analysis.source?.ok ? analysis.source : null,
      description: analysis.inputText,
      answers: Object.values(analysis.answers).flatMap((answer) =>
        'value' in answer ? [answer.value] : [],
      ),
    };
    const built = drafts.map((item, position): Opportunity => {
      const feasibility = assessFeasibility(
        item.requires,
        user,
        analysis.language,
        item.otherRequirement,
      );
      const recipe = acceptedRecipe(item.recipe, feasibility.status, item.requires);
      return {
        id: randomUUID(),
        analysisId: analysis.id,
        ownerId: analysis.ownerId,
        position,
        title: item.title,
        area: item.area ?? null,
        recipe,
        problem: item.problem,
        solution: item.solution,
        requires: item.requires,
        otherRequirement: item.otherRequirement ?? null,
        // Честность анализа (honesty.ts): что нужно от владельца — не пусто; простая альтернатива.
        dataNeeded: launchNeeds(
          { ...item, recipe: recipe ?? item.recipe ?? null },
          analysis.language,
        ),
        simplerOption: simplerOption(item.simplerOption),
        integrationsNeeded: item.integrationsNeeded,
        effort: item.effort,
        effortReason: item.effortReason,
        risks: item.risks,
        limitations: item.limitations,
        successCriteria: item.successCriteria,
        firstStep: item.firstStep,
        solutionType: item.solutionType ?? inferSolutionType(item.recipe, item.requires),
        workItems: item.workItems,
        unknowns: item.unknowns,
        assumptions: item.assumptions,
        lostNow: verifyLostNow(item.lostNow ?? null, evidence),
        flow: item.flow ?? null,
        valueRank: item.valueRank ?? null,
        valueReason: item.valueReason ?? '',
        feasibilityStatus: feasibility.status,
        feasibility,
        impact: estimateImpact(item, context, analysis.language),
        priority: 0,
        createdAt,
      };
    });
    // Порядок отчёта: сначала то, что запускается готовым рецептом (главная рекомендация — первая
    // из них), затем что можно сделать сейчас, по оценке пользы, по сложности, по порядку модели.
    const hours = (item: Opportunity) =>
      item.impact.kind === 'estimate' ? item.impact.hoursPerWeek[1] : 0;
    // Добавленный сервером бот — рекомендуемый старт, если для переписки с клиентами больше нечего
    // сделать сейчас (других выполнимых возможностей в области «Клиенты» нет).
    const botFirst =
      serverBot !== null &&
      !built.some(
        (item, index) =>
          index < output.opportunities.length &&
          item.area === 'clients' &&
          item.feasibilityStatus !== 'not_supported',
      );
    const botIndex = serverBot ? built.length - 1 : -1;
    const ranked = [...built].sort(
      (a, b) =>
        (botFirst ? Number(b.position === botIndex) - Number(a.position === botIndex) : 0) ||
        Number(a.recipe === null) - Number(b.recipe === null) ||
        feasibilityRank(a.feasibilityStatus) - feasibilityRank(b.feasibilityStatus) ||
        hours(b) - hours(a) ||
        effortRank[a.effort] - effortRank[b.effort] ||
        a.position - b.position,
    );
    ranked.forEach((item, index) => {
      item.priority = index;
    });
    return built;
  }

  private async failStage(
    ownerId: string,
    id: string,
    stage: StageName,
    error: { code: string; message: string },
    costUsd: number,
    creditsUsd: number,
    attempts: number,
  ): Promise<void> {
    await this.mutate(ownerId, id, (analysis) => {
      const run = analysis.stages[stage];
      if (!run) return analysis;
      return {
        ...analysis,
        status: 'failed',
        stages: {
          ...analysis.stages,
          [stage]: {
            ...run,
            status: 'failed',
            costUsd: round6(run.costUsd + costUsd),
            creditsUsd: round6(run.creditsUsd + creditsUsd),
            attempts: run.attempts + attempts,
            error: { code: error.code, message: error.message },
            finishedAt: this.now().toISOString(),
          },
        },
      };
    });
  }

  /** Изменение с проверкой версии: при одновременной записи читаем заново и применяем ещё раз. */
  private async mutate(
    ownerId: string,
    id: string,
    change: (analysis: Analysis) => Analysis,
  ): Promise<Analysis | null> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.deps.store.get(ownerId, id);
      if (!current) return null;
      const next = change(current);
      if (next === current) return current;
      const saved = await this.deps.store.update(
        { ...next, updatedAt: this.now().toISOString() },
        current.version,
      );
      if (saved) return saved;
    }
    throw new Error(`discovery: не удалось сохранить анализ ${id} — запись постоянно меняется`);
  }
}

/**
 * Вид решения, если модель его не назвала: бот и помощники — помощник, расписание и внешние
 * действия — процесс, работа с документами — инструмент.
 */
export function inferSolutionType(
  recipe: string | null,
  requires: readonly string[],
): SolutionType {
  if (recipe === 'study_assistant' || isOwnService(recipe)) return 'tool';
  if (recipe) return 'assistant';
  if (
    requires.includes('scheduled_runs') ||
    requires.includes('follow_ups') ||
    requires.includes('external_actions')
  )
    return 'workflow';
  if (requires.includes('document_text') || requires.includes('document_tools')) return 'tool';
  return 'assistant';
}

function planNotFound(id: string): ServiceError {
  return { ok: false, status: 404, code: 'plan_not_found', message: `План ${id} не найден` };
}

/** Модель плана за кредиты: у бесплатного анализа — модель анализа за кредиты. */
function paidPlanMode(analysis: Analysis): AnalysisMode {
  return analysis.mode === 'free' ? 'paid' : analysis.mode;
}

/**
 * Шаги плана: не больше лимита вида плана, id по порядку (s1, s2…), зависимости — только на
 * предыдущие шаги (циклов и ссылок вперёд не бывает), без повторов. Все шаги начинаются «не начат».
 */
export function normalizePlanSteps(steps: PlanOutput['steps'], kind: Plan['kind']): PlanStep[] {
  const items = steps.slice(0, PLAN_STEPS[kind]);
  const idOf = new Map<string, number>();
  items.forEach((step, index) => {
    if (!idOf.has(step.id)) idOf.set(step.id, index);
  });
  return items.map((step, index) => ({
    id: `s${index + 1}`,
    title: step.title,
    description: step.description,
    dependsOn: [
      ...new Set(
        step.dependsOn
          .map((ref) => idOf.get(ref))
          .filter((at): at is number => at !== undefined && at < index)
          .map((at) => `s${at + 1}`),
      ),
    ],
    doneWhen: step.doneWhen,
    status: 'todo',
    updatedAt: null,
  }));
}

function notWaiting(language: Language): ServiceError {
  return {
    ok: false,
    status: 409,
    code: 'analysis_not_waiting',
    message: text(
      language,
      'Анализ сейчас не ждёт ответов.',
      'The analysis is not waiting for answers now.',
    ),
  };
}

/** Номер запуска этапа из его id (`<анализ>:<этап>:<номер>`). */
function attemptOf(taskId: string): number {
  const value = Number(taskId.split(':').at(-1));
  return Number.isFinite(value) && value > 0 ? value : 1;
}

/**
 * Ответы в форме, которую хранит анализ: только вопросы этого анализа. `complete` — итоговая
 * отправка: необязательный вопрос без ответа считается пропущенным.
 */
export function normalizeAnswers(
  questions: readonly Question[],
  given: AnswersBody['answers'],
  complete: boolean,
): Record<string, AnswerRecord> {
  const answers: Record<string, AnswerRecord> = {};
  for (const question of questions) {
    const answer = given[question.id];
    if (answer && 'value' in answer) answers[question.id] = { value: answer.value };
    else if ((answer && 'skipped' in answer) || (complete && question.optional))
      answers[question.id] = { skipped: true };
  }
  return answers;
}

/** Совпадают ли ответы по смыслу: пропуск и пустой ответ — одно и то же, пробелы по краям не важны. */
export function sameAnswers(
  a: Record<string, AnswerRecord>,
  b: Record<string, AnswerRecord>,
): boolean {
  const valueOf = (record: AnswerRecord | undefined) =>
    record && 'value' in record ? record.value.trim() : '';
  const ids = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const id of ids) {
    if (valueOf(a[id]) !== valueOf(b[id])) return false;
  }
  return true;
}

function notFound(id: string): ServiceError {
  return { ok: false, status: 404, code: 'analysis_not_found', message: `Анализ ${id} не найден` };
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Цена анализа для ответа API: списано с кредитов и (для бесплатного) — без списания. */
export function chargedCredits(analysis: Analysis): number {
  const usd = Object.values(analysis.stages).reduce((sum, run) => sum + (run?.creditsUsd ?? 0), 0);
  return Math.round(usd * CREDITS_PER_USD * 10) / 10;
}
