/**
 * API Builder (этап 6): персональные помощники. Только после входа и при DISCOVERY_ENABLED.
 *
 *   GET    /api/solutions                          помощники пользователя
 *   GET    /api/solutions/draft-quote              цена черновика из возможности
 *   GET    /api/solutions/inbox                    «Входящие»: что ждёт владельца (builder/inbox.ts)
 *   POST   /api/solutions/inbox/mail/:id/{replied,dismiss}  письмо: ответил сам / не отвечать
 *   GET    /api/solutions/templates                галерея включённых инструментов
 *   POST   /api/solutions                          пустой помощник `{ name, language }` или инструмент `{ template, name? }`
 *   POST   /api/solutions/from-opportunity         черновик моделью `{ analysisId, opportunityId, confirm }`
 *   GET    /api/solutions/:id                      настройки, версии, кейсы, прогон, готовность, цена тестов
 *   PUT    /api/solutions/:id/config               сохранить настройки (новая версия, если изменились)
 *   GET    /api/solutions/:id/versions/:number     настройки версии
 *   POST   /api/solutions/:id/versions/:number/restore  вернуть версию (как новую)
 *   POST   /api/solutions/:id/cases                добавить кейс; PUT/DELETE …/cases/:caseId
 *   POST   /api/solutions/:id/test-runs            прогон тестов `{ confirm }`
 *   PATCH  /api/solutions/:id/test-runs/:runId/cases/:caseId  вердикт вручную `{ verdict }`
 *   POST   /api/solutions/:id/activate | pause     включить (только после тестов) | выключить
 *   DELETE /api/solutions/:id
 *   GET|POST /api/solutions/:id/threads            чаты помощника
 *   GET    /api/solutions/:id/threads/:threadId/messages
 *   POST   /api/solutions/:id/threads/:threadId/messages  сообщение → SSE (delta, image, done, error)
 *
 * Бот для клиентов (тип `customer_bot`, этап B):
 *   GET|PUT /api/solutions/:id/bot                 настройки страницы и расход за сегодня
 *   POST   /api/solutions/:id/bot/preview          проба «как клиент» `{ messages }` (за кредиты)
 *   GET    /api/solutions/:id/conversations        диалоги посетителей; GET …/conversations/:conversationId
 *   DELETE /api/solutions/:id/conversations/:conversationId  удалить разговор и заявки из него
 *   POST   /api/solutions/:id/conversations/:conversationId/takeover  «Ответить самому»: агент молчит
 *   DELETE /api/solutions/:id/conversations/:conversationId/takeover  вернуть разговор агенту
 *   POST   /api/solutions/:id/conversations/:conversationId/replies  ответ владельца клиенту
 *   GET    /api/solutions/:id/drafts                       «Черновик»: ждущие и счётчики за 7 дней
 *   POST   /api/solutions/:id/drafts/:draftId/send         отправить черновик как есть
 *   POST   /api/solutions/:id/drafts/:draftId/edit         отправить исправленным { content }
 *   POST   /api/solutions/:id/followups/:followupId/{send,owner-sent,dismiss}  напоминание замолчавшему
 *                                                  клиенту: отправить, «я отправил», не напоминать
 *   GET    /api/solutions/:id/leads                заявки; PATCH …/leads/:leadId `{ status }`
 *
 * Чужой помощник — 404.
 */

import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { escapeHtml, notifyLead } from '../builder/lead-notify.js';
import { Router, type Request, type Response } from 'express';
import { AIGateway } from '../ai/gateway.js';
import type { TaskCaller } from '../discovery/run-task.js';
import {
  WorkerRuntime,
  ownerBooking,
  type WorkerRuntimeDeps,
  type WorkerTurnInput,
} from '../builder/worker/runtime.js';
import { botPlatformEnabled, config, type AiConfig, type BotPlatformRuntime } from '../config.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { requireAuth } from '../middleware/auth.js';
import { buildAssistantInstructions, isImageRequest } from '../builder/prompt.js';
import {
  assistantConfigBodySchema,
  createSolutionBodySchema,
  draftBodySchema,
  botPreviewBodySchema,
  botSettingsBodySchema,
  leadStatusBodySchema,
  messageRatingBodySchema,
  ownerReplyBodySchema,
  draftEditBodySchema,
  messageBodySchema,
  testCaseBodySchema,
  verdictBodySchema,
} from '../builder/schemas.js';
import { BotAgentRuntime } from '../builder/bot-agent.js';
import { AGENT_SPEC_MAX_TIMEOUT_MS } from '../platform/agent-spec.js';
import { ensureExecutionReaper } from '../platform/execution-reaper.js';
import type { ConnectionState } from '../builder/diagram.js';
import {
  BotService,
  draftView,
  type BotOwner,
  type BotServiceDeps,
} from '../builder/bot-service.js';
import {
  conversationChannel,
  conversationLink,
  isBusinessChat,
} from '../builder/owner-takeover.js';
import { buildInbox } from '../builder/inbox.js';
import { factReader } from '../knowledge/facts.js';
import { customerFiles } from '../skills/customer-files.js';
import { skillsEnabledFor } from '../skills/switch.js';
import type { BusinessFollowups } from '../telegram/business-followups.js';
import { followupAnswer } from '../telegram/followup-notice.js';
import { BuilderService, CHAT_HISTORY, type BuilderCaller } from '../builder/service.js';
import type {
  BotConversation,
  BotLead,
  BotMessage,
  ChatMessage,
  Solution,
  TestRun,
} from '../builder/types.js';
import { starterBodySchema, starterCatalog, starterTimeZone } from '../builder/starters.js';
import { galleryTemplates, KIND_BY_TYPE } from '../builder/templates.js';
import {
  answersBodySchema,
  AttemptService,
  createAttemptBodySchema,
  gradeBodySchema,
} from '../builder/tools/attempts.js';
import { MaterialService } from '../builder/tools/material-service.js';
import {
  publicRun as publicToolRun,
  runQuoteBodySchema,
  runStartBodySchema,
  runSummary,
  ToolExecutor,
} from '../builder/tools/executor.js';
import { extractedDocumentSchema } from '../builder/tools/materials.js';
import { getDiscoveryStores, type DiscoveryStores } from '../discovery/runtime.js';
import { getImageService } from '../images/runtime.js';
import { ImageServiceError, type ImageService } from '../images/service.js';
import { resolveChatIdentity } from '../services/chat-identity.js';
import type { CreditService } from '../services/credits.js';
import { CREDITS_PER_USD, EntitlementService } from '../services/entitlement.js';
import { mailStyleStore, usageStore as defaultUsageStore } from '../store/index.js';
import type { SubscriptionStore } from '../store/subscription-store.js';
import type { UsageStore } from '../store/usage-store.js';
import type { UserStore } from '../store/user-store.js';
import type { Mailer } from '../services/mailer.js';
import { resolveUserPlan } from '../services/user-plan.js';
import { siteUrl } from '../seo/pages.js';
import type { WidgetInstalls } from '../store/widget-install-store.js';
import {
  allowanceOver,
  allowanceRefusal,
  type BuildAllowance,
} from '../billing/build-allowance.js';
import { maxImageCostUsd } from '../images/models.js';
import {
  accountTiers as defaultAccountTiers,
  type AccountTiers,
} from '../billing/account-tiers.js';
import { tierEnforced, type TierUsage } from '../billing/tier-usage.js';
import { startCounterCleanup } from '../billing/cost-counters.js';
import {
  costGuard,
  costTelegramText,
  CostOwnerAlerts,
  type CostAlertChannel,
} from '../billing/cost-guard.js';
import {
  alertMail,
  alertTelegramText,
  TierAlerts,
  type TierAlertChannel,
} from '../billing/tier-alerts.js';
import type { CounterStore } from '../billing/cost-counters.js';
import { MailWorker, type MailWorkerDeps } from '../mail/mail-worker.js';
import { mailInboxEnabled, mailInboxEnabledFor } from '../mail/switch.js';

/** Потолок резерва одного ответа в чате владельца со своим помощником, $ (расчёт — по факту). */
const ASSISTANT_CHAT_CAP_USD = 0.05;

/** Решение владельца по записи агента-работника. */
/** Отметка о визите; `null` — снять. */
const visitSchema = z.strictObject({ outcome: z.enum(['came', 'no_show']).nullable() });
const bookingDecisionSchema = z.object({ decision: z.enum(['confirm', 'decline']) }).strict();

export interface SolutionsRouterDeps {
  /** Письмо владельца разобрано (сценарии «пришло письмо от клиента»). */
  onLetter?: MailWorkerDeps['onTriaged'];
  /** Решения по напоминаниям (telegram/business-followups.ts); `null` — выключены. */
  followupDecisions?: () => Pick<BusinessFollowups, 'send' | 'ownerSent' | 'dismiss'> | null;
  /** Тарифы аккаунтов (P3): лимит создания по тарифу; по умолчанию — общее хранилище. */
  accountTiers?: AccountTiers;
  /** Тариф и счётчик обращений для ответов ботов посетителям (P3). */
  tierUsage?: TierUsage;
  /** Бесплатный лимит создания и проверки (тесты); по умолчанию — над хранилищами платформы. */
  allowance?: BuildAllowance;
  /** Где установлен виджет бота (P10): показывается владельцу в кабинете бота. */
  widgetInstalls?: WidgetInstalls;
  /** Флаг пути платформы для ботов (тесты); по умолчанию — config.botPlatformRuntime. */
  botPlatform?: BotPlatformRuntime;
  ai: AiConfig;
  userStore?: UserStore;
  subscriptionStore?: SubscriptionStore;
  usageStore?: UsageStore;
  credits?: CreditService;
  gateway?: AIGateway;
  enabled?: boolean;
  stores?: () => DiscoveryStores | null;
  /** Готовый сервис (тесты). */
  service?: BuilderService;
  images?: ImageService;
  mailer?: Mailer;
  /** Сообщения владельцу в Telegram (если привязан): предупреждения об объёме тарифа. */
  ownerTelegram?: OwnerTelegram;
  /** Новая заявка бота: запись в Google Таблицу владельца (этап F; выключено переключателем). */
  onLeadCreated?: (lead: BotLead) => Promise<void>;
  /** Сценарии в разговоре с клиентом (scenarios/conversations.ts). */
  scenarios?: BotServiceDeps['scenarios'];
  /** Ответ клиента на «Как всё прошло?» (skills/reviews.ts). */
  reviews?: BotServiceDeps['reviews'];
  /** Что запомнить из правки владельца (knowledge/learn.ts). */
  learn?: BotServiceDeps['learn'];
  /** Разговор удалён владельцем: забыть чат Telegram этого разговора. */
  onConversationDeleted?: (conversationId: string) => Promise<void>;
  /** Напоминания замолчавшему клиенту (telegram/business-followups.ts). */
  followups?: BotServiceDeps['followups'];
  /**
   * «Ответить самому» (docs/OWNER_TAKEOVER.md): сообщение клиенту в его канал (Telegram, WhatsApp) —
   * `notifyCustomer` канала, код доставки.
   */
  customers?: (
    channel: 'telegram' | 'whatsapp',
    solutionId: string,
    visitorId: string,
    text: string,
    options?: { offerContact?: boolean },
  ) => Promise<string>;
  /** Решение удалено: снять шаблоны n8n у него. */
  onSolutionDeleted?: (userId: string, solutionId: string) => Promise<void>;
  /** Состояние Google Таблицы владельца для схемы бота (подключение и тариф). */
  googleSheetState?: (userId: string) => ConnectionState;
  /** Общие сервисы Builder и ботов (routes/index.ts создаёт один на оба роутера). */
  runtime?: BuilderRuntime;
  /** «Проверка агента»: пауза перед автопрогоном, мс (builder/auto-check.ts). Нет — выключена. */
  autoCheckDelayMs?: number;
  /**
   * Агент-работник (docs/AGENT_WORKER_V1.md): Google шаблонов и уведомления владельцу. Нет —
   * агента-работника нет (инструментов записи и адресов …/worker, …/bookings).
   */
  worker?: Omit<WorkerRuntimeDeps, 'bookings' | 'journal' | 'solutions' | 'platformEnabled'>;
}

export interface BuilderRuntime {
  builder: () => BuilderService | null;
  bots: () => BotService | null;
  /** Материалы инструментов (учебный помощник). */
  materials: () => MaterialService | null;
  /** Запуски операций инструментов. */
  tools: () => ToolExecutor | null;
  /** Попытки прохождения вопросов и прогресс. */
  attempts: () => AttemptService | null;
  /** Агент-работник: записи клиентов (null — не настроен). */
  worker: () => WorkerRuntime | null;
  /** Разбор почты владельца (mail/mail-worker.ts); null — без счётчика тарифа. */
  mail: () => MailWorker | null;
  /** Сборка сценария (routes/scenarios.ts): тот же шлюз, что у Builder, и владелец как вызывающий. */
  gateway: Pick<AIGateway, 'stream'>;
  caller: (userId: string) => TaskCaller | null;
}

/**
 * Сервисы создаются при первом запросе: хранилища появляются после подключения к базе. Бот
 * отвечает за кредиты владельца с его действующим тарифом, заявка уходит владельцу письмом.
 */
export function createBuilderRuntime(deps: SolutionsRouterDeps): BuilderRuntime {
  const stores = deps.stores ?? getDiscoveryStores;
  const usageStore = deps.usageStore ?? defaultUsageStore;
  const gateway =
    deps.gateway ??
    new AIGateway({
      usageStore,
      aiConfig: deps.ai,
      ...(deps.credits ? { credits: deps.credits } : {}),
    });
  let builder: BuilderService | null = deps.service ?? null;
  let bots: BotService | null = null;
  const botPlatformFlag = deps.botPlatform ?? config.botPlatformRuntime;
  // Агент-работник: инструменты есть только на пути платформы, а он — только с журналом.
  const worker = deps.worker
    ? new WorkerRuntime({
        ...deps.worker,
        bookings: () => stores()?.bookings ?? null,
        journal: () => stores()?.bookingJournal ?? null,
        reminderJournal: () => stores()?.reminderJournal ?? null,
        solutions: () => stores()?.builder ?? null,
        platformEnabled: (solutionId) =>
          Boolean(stores()?.journal) && botPlatformEnabled(botPlatformFlag, solutionId),
      })
    : null;
  const balanceUsd = (userId: string, plan: Parameters<CreditService['balance']>[1]) =>
    deps.credits?.balance(userId, plan).remainingUsd ?? 0;
  // Бесплатный лимит создания и проверки (раздел 4 проекта цен): общий для Builder, пробы бота и
  // запусков инструментов. Счётчики — в хранилищах платформы (Postgres или память).
  const tiers = deps.accountTiers ?? defaultAccountTiers;
  const allowance =
    deps.allowance ??
    allowanceOver(stores, {
      tierOf: (userId) => tiers.tierOf(userId),
      onTrial: (userId) => tiers.onTrial(userId),
    });
  const getBuilder = (): BuilderService | null => {
    if (builder) return builder;
    const ready = stores();
    if (!ready) return null;
    builder = new BuilderService({
      store: ready.builder,
      discovery: ready.store,
      gateway,
      allowance,
      // Запуск ИИ-агента для клиентов — при активном тарифе со свободным местом (BUILDER_V1, 8).
      facts: factReader(() => stores()?.facts ?? null),
      launchTier: { enforced: tierEnforced, tierOf: (userId) => tiers.tierOf(userId) },
      ...(deps.onSolutionDeleted ? { onSolutionDeleted: deps.onSolutionDeleted } : {}),
      ...(deps.autoCheckDelayMs !== undefined
        ? { autoCheck: { delayMs: deps.autoCheckDelayMs } }
        : {}),
    });
    return builder;
  };
  const owner = (ownerId: string): BotOwner | null => {
    const user = deps.userStore?.findById(ownerId);
    if (!user || !deps.userStore) return null;
    const resolved = resolveUserPlan(user, deps.userStore, deps.subscriptionStore, deps.credits);
    return {
      userId: user.id,
      plan: EntitlementService.resolveEffectivePlan(resolved.plan, user.email, resolved.isVip),
      ...(user.email ? { email: user.email } : {}),
      isVip: resolved.isVip,
    };
  };
  const getBots = (): BotService | null => {
    if (bots) return bots;
    const ready = stores();
    const service = getBuilder();
    if (!ready || !service) return null;
    const botPlatform = botPlatformFlag;
    const journal = ready.journal;
    const platformRuntime =
      journal && botPlatform.mode !== 'off' ? new BotAgentRuntime({ gateway, journal }) : null;
    // Старые строки счётчиков бесплатного лимита (только Postgres; раз в сутки).
    if (ready.counters) startCounterCleanup(ready.counters);
    // Зависшие исполнения (итог не записался) закрывает reaper — при любом флаге пути платформы:
    // исполнения пишут и прежний путь страницы бота, и канал Telegram. Порог (15 мин) больше
    // максимального срока прогона AgentSpec (120 с) и ответа прежним путём (попытка провайдера
    // обрывается без первого токена за 25 с или без новых за 30 с, ответ — до 1500 токенов), поэтому
    // идущий прогон он не трогает. Только для журнала в Postgres, один на журнал.
    if (journal) ensureExecutionReaper(journal, { maxRunMs: AGENT_SPEC_MAX_TIMEOUT_MS });
    bots = new BotService({
      store: ready.builder,
      builder: service,
      balanceUsd,
      owner,
      // Расход за сегодня и суточный потолок — по журналу (удаление разговора их не меняет).
      ...(journal ? { journal } : {}),
      ...(deps.tierUsage ? { tierUsage: deps.tierUsage } : {}),
      ...(deps.onLeadCreated ? { onLeadCreated: deps.onLeadCreated } : {}),
      facts: factReader(() => stores()?.facts ?? null),
      files: customerFiles({
        enabledFor: skillsEnabledFor,
        store: () => stores()?.files ?? null,
      }),
      ...(deps.scenarios ? { scenarios: deps.scenarios } : {}),
      ...(deps.reviews ? { reviews: deps.reviews } : {}),
      ...(deps.learn ? { learn: deps.learn } : {}),
      discounts: skillsEnabledFor,
      ...(deps.onConversationDeleted ? { onConversationDeleted: deps.onConversationDeleted } : {}),
      ...(ready.counters && (deps.mailer || deps.ownerTelegram)
        ? {
            tierAlerts: tierAlertsFor(ready.counters, owner, {
              ...(deps.mailer ? { mailer: deps.mailer } : {}),
              ...(deps.ownerTelegram ? { telegram: deps.ownerTelegram } : {}),
            }),
          }
        : {}),
      // Сторож расходов (docs/COST_GUARD.md): тот же UsageStore, что у шлюза бота; тариф — тот же,
      // что у счётчика обращений.
      costCheck: (userId: string) =>
        costGuard.check(usageStore, userId, { paid: tiers.paidTierOf(userId) !== null }),
      ...(ready.counters && (deps.mailer || deps.ownerTelegram)
        ? {
            costAlerts: costAlertsFor(ready.counters, owner, {
              ...(deps.mailer ? { mailer: deps.mailer } : {}),
              ...(deps.ownerTelegram ? { telegram: deps.ownerTelegram } : {}),
            }),
          }
        : {}),
      ...(platformRuntime
        ? {
            platform: {
              enabled: (solutionId: string) => botPlatformEnabled(botPlatform, solutionId),
              answer: (input: Parameters<BotAgentRuntime['answer']>[0]) =>
                platformRuntime.answer(input),
            },
          }
        : {}),
      // Шаг «заявка → менеджер»: письмо и Telegram по настройке бота, строка в логе на канал.
      notifyLead: (target, solution, lead) =>
        notifyLead(
          {
            ...(deps.mailer ? { mailer: deps.mailer } : {}),
            ...(deps.ownerTelegram ? { telegram: deps.ownerTelegram } : {}),
            siteUrl,
          },
          target,
          solution,
          lead,
        ),
      ...(deps.ownerTelegram
        ? { telegramLinked: (userId: string) => deps.ownerTelegram!.canNotify(userId) }
        : {}),
      ...(deps.customers ? { customers: deps.customers } : {}),
      ...(deps.followups ? { followups: deps.followups } : {}),
      // «Ответить самому»: клиент написал, пока разговор у владельца — Telegram владельцу.
      ...(deps.ownerTelegram
        ? {
            ownerAlert: {
              canNotify: (userId: string) => deps.ownerTelegram!.canNotify(userId),
              notify: (userId: string, html: string, link: string) =>
                deps.ownerTelegram!.notifyTakeover
                  ? deps.ownerTelegram!.notifyTakeover(userId, html, link)
                  : deps.ownerTelegram!.notifyOwner(userId, html),
              link: (solutionId: string, conversationId: string) =>
                conversationLink(siteUrl(), solutionId, conversationId),
            },
          }
        : {}),
      // «Черновик»: черновик владельцу в бот Ketner с кнопками; без Telegram — письмо со ссылкой.
      drafts: {
        canNotify: (userId: string) =>
          Boolean(deps.ownerTelegram?.notifyDraft) && deps.ownerTelegram!.canNotify(userId),
        notify: async (userId: string, html: string, draftId: string, link: string) =>
          (await deps.ownerTelegram?.notifyDraft?.(userId, html, draftId, link)) ?? null,
        close: async (chatId: number, messageId: number, html: string, link: string) => {
          await deps.ownerTelegram?.closeDraft?.(chatId, messageId, html, link);
        },
        ...(deps.mailer
          ? {
              email: async (userId: string, message: { subject: string; text: string }) => {
                const to = owner(userId)?.email;
                if (!to || deps.mailer!.kind === 'none') return;
                await deps.mailer!.send({
                  to,
                  subject: message.subject,
                  text: message.text,
                  html: message.text
                    .split('\n')
                    .map((line) => `<p>${escapeHtml(line)}</p>`)
                    .join(''),
                });
              },
            }
          : {}),
        link: (solutionId: string, conversationId: string) =>
          conversationLink(siteUrl(), solutionId, conversationId),
      },
      ...(deps.googleSheetState ? { googleSheetState: deps.googleSheetState } : {}),
      ...(worker ? { worker: { turn: (input: WorkerTurnInput) => worker.turn(input) } } : {}),
    });
    return bots;
  };
  const caller = (userId: string): TaskCaller | null => {
    const found = owner(userId);
    return found ? { ...found, anonymous: false } : null;
  };
  let mail: MailWorker | null = null;
  const getMail = (): MailWorker | null => {
    if (mail) return mail;
    const counters = stores()?.counters;
    if (!counters || !deps.tierUsage) return null;
    // Отметки «уже отправлено» — общие с ботом: письмо об объёме тарифа уходит один раз.
    const channels = {
      ...(deps.mailer ? { mailer: deps.mailer } : {}),
      ...(deps.ownerTelegram ? { telegram: deps.ownerTelegram } : {}),
    };
    const tierAlerts = tierAlertsFor(counters, owner, channels);
    const costAlerts = costAlertsFor(counters, owner, channels);
    mail = new MailWorker({
      store: () => stores()?.mail ?? null,
      solutions: () => stores()?.builder ?? null,
      gateway,
      owner: caller,
      tierUsage: deps.tierUsage,
      costCheck: (userId) =>
        costGuard.check(usageStore, userId, { paid: tiers.paidTierOf(userId) !== null }),
      enabled: () => mailInboxEnabled(),
      allowed: mailInboxEnabledFor,
      styleOf: (userId) => mailStyleStore.of(userId),
      facts: factReader(() => stores()?.facts ?? null),
      tierAlert: (userId, decision) => tierAlerts.check(userId, decision),
      costAlert: (block) => costAlerts.notify(block),
      ...(deps.onLetter ? { onTriaged: deps.onLetter } : {}),
    });
    return mail;
  };
  let materials: MaterialService | null = null;
  const getMaterials = (): MaterialService | null => {
    if (materials) return materials;
    const ready = stores();
    if (!ready) return null;
    materials = new MaterialService({ materials: ready.materials, solutions: ready.builder });
    return materials;
  };
  let tools: ToolExecutor | null = null;
  const getTools = (): ToolExecutor | null => {
    if (tools) return tools;
    const ready = stores();
    if (!ready) return null;
    tools = new ToolExecutor({
      runs: ready.runs,
      materials: ready.materials,
      solutions: ready.builder,
      gateway,
      allowance,
      usage: usageStore,
      attempts: ready.attempts,
    });
    return tools;
  };
  let attempts: AttemptService | null = null;
  const getAttempts = (): AttemptService | null => {
    if (attempts) return attempts;
    const ready = stores();
    const executor = getTools();
    if (!ready || !executor) return null;
    attempts = new AttemptService({ attempts: ready.attempts, runs: ready.runs, executor });
    return attempts;
  };
  return {
    builder: getBuilder,
    bots: getBots,
    materials: getMaterials,
    tools: getTools,
    attempts: getAttempts,
    worker: () => worker,
    mail: getMail,
    gateway,
    caller,
  };
}

const charged = (usd: number) => Math.round(usd * CREDITS_PER_USD * 10) / 10;

function publicRun(run: TestRun | null) {
  if (!run) return null;
  return {
    id: run.id,
    versionNumber: run.versionNumber,
    status: run.status,
    results: run.results.map(({ costUsd: _cost, creditsUsd, ...item }) => ({
      ...item,
      chargedCredits: charged(creditsUsd),
    })),
    chargedCredits: charged(run.results.reduce((sum, item) => sum + item.creditsUsd, 0)),
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
  };
}

function publicSolution(solution: Solution) {
  const { ownerId: _owner, version: _version, ...rest } = solution;
  // Вид решения (помощник, инструмент, процесс): по нему сайт выбирает интерфейс.
  return { ...rest, kind: KIND_BY_TYPE[solution.type] };
}

function publicMessage(message: ChatMessage) {
  const { ownerId: _owner, ...rest } = message;
  return rest;
}

function ownerConversation(
  item: Omit<BotConversation, 'takeover'> & { takeover: { since: string; until: string } | null },
) {
  const { ownerId: _owner, visitorId, ...rest } = item;
  // Канал — для «Ответить самому» (WhatsApp позже); сам id посетителя кабинету не нужен.
  // `personalTelegram` — личный чат владельца (Telegram Business): метка и «Не отвечать в этом чате».
  return {
    ...rest,
    channel: conversationChannel({ visitorId }),
    personalTelegram: isBusinessChat({ visitorId }),
  };
}

function ownerBotMessage(item: BotMessage) {
  const { ownerId: _owner, creditsUsd, ...rest } = item;
  return { ...rest, chargedCredits: charged(creditsUsd) };
}

function ownerLead(item: BotLead) {
  const { ownerId: _owner, ...rest } = item;
  return rest;
}

export function createSolutionsRouter(deps: SolutionsRouterDeps): Router {
  const router = Router();
  // Кабинет бота: публичная ссылка и сайты, где найден виджет (P10).
  const withShare = <T extends { settings: { slug: string } }>(overview: T) => ({
    ...overview,
    publicUrl: `${siteUrl()}/b/${overview.settings.slug}`,
    install: { sites: deps.widgetInstalls?.sitesFor(overview.settings.slug) ?? [] },
  });
  const enabled = deps.enabled ?? config.discoveryEnabled;
  const stores = deps.stores ?? getDiscoveryStores;
  const usageStore = deps.usageStore ?? defaultUsageStore;
  const actionLimiter = new RateLimiter(60_000, 10);
  const editLimiter = new RateLimiter(60_000, 60);
  // «Входящие» опрашиваются раз в 15 секунд, пока экран открыт (PRODUCT_V2.md, 3.3): 4 в минуту.
  const inboxLimiter = new RateLimiter(60_000, 30);
  // Письма закрывают подряд, по одному нажатию на каждое.
  const mailCloseLimiter = new RateLimiter(60_000, 60);
  const runtime = deps.runtime ?? createBuilderRuntime(deps);
  const getService = runtime.builder;
  const images = (): ImageService => deps.images ?? getImageService(usageStore, deps.credits);

  router.use((request, response, next) => {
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
  router.use(requireAuth);

  const languageOf = (request: Request): 'ru' | 'en' => {
    const fromBody = (request.body as { language?: unknown } | undefined)?.language;
    if (fromBody === 'en' || fromBody === 'ru') return fromBody;
    return String(request.headers['accept-language'] ?? '')
      .toLowerCase()
      .startsWith('en')
      ? 'en'
      : 'ru';
  };

  /** Личность — только из сессии. */
  const callerOf = (request: Request, response: Response): BuilderCaller | null => {
    const sessionUser = request.user;
    if (!sessionUser) {
      sendError(response, 401, 'unauthorized', 'Сессия не найдена или истекла');
      return null;
    }
    const identity = resolveChatIdentity({
      sessionUser,
      storedUser: deps.userStore?.findById(sessionUser.id) ?? null,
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
      userId: identity.userId,
      plan: EntitlementService.resolveEffectivePlan(identity.plan, identity.email, identity.isVip),
      ...(identity.email ? { email: identity.email } : {}),
      isVip: identity.isVip,
      anonymous: false,
      language: languageOf(request),
    };
  };

  const ready = (response: Response): BuilderService | null => {
    const value = getService();
    if (!value)
      sendError(response, 503, 'builder_unavailable', 'Builder временно недоступен. Чат работает.');
    return value;
  };

  const fail = (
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

  const limited = (limiter: RateLimiter, response: Response, userId: string): boolean => {
    if (!limiter.hit(userId)) return false;
    sendError(
      response,
      429,
      'too_many_requests',
      'Слишком много запросов подряд. Подождите минуту.',
    );
    return true;
  };

  /** Обёртка: сервис и вызывающий есть, ошибки — в едином формате. */
  const handle =
    (
      fn: (
        service: BuilderService,
        caller: BuilderCaller,
        request: Request,
        response: Response,
      ) => Promise<void>,
    ) =>
    async (request: Request, response: Response) => {
      const builder = ready(response);
      if (!builder) return;
      const caller = callerOf(request, response);
      if (!caller) return;
      await fn(builder, caller, request, response);
    };

  const sendView = async (
    builder: BuilderService,
    caller: BuilderCaller,
    response: Response,
    id: string,
  ) => {
    const view = await builder.get(caller.userId, id);
    if (!view) {
      sendError(response, 404, 'not_found', 'Помощник не найден');
      return;
    }
    if (view.kind !== 'assistant') {
      // Инструмент: свои настройки; материалы и запуски — своими эндпоинтами.
      response.json({
        solution: publicSolution(view.solution),
        config: view.config,
        versions: view.versions,
      });
      return;
    }
    response.json({
      solution: publicSolution(view.solution),
      config: view.config,
      versions: view.versions,
      cases: view.cases.map(({ solutionId: _s, ...item }) => item),
      run: publicRun(view.run),
      readiness: view.readiness,
      testQuote:
        view.cases.length > 0
          ? builder.testQuote(view.config, view.cases, view.solution.bot)
          : null,
      // Итог «автопроверка включена»: выбор владельца или умолчание по тарифу — тариф знает сервер.
      autoCheck: view.solution.bot
        ? { on: builder.autoCheckOn(caller.userId, view.solution.bot) }
        : null,
    });
  };

  router.get(
    '/',
    handle(async (builder, caller, _request, response) => {
      const items = await builder.list(caller.userId);
      const bots = runtime.bots();
      // «Мои автоматизации»: у бота — расход и заявки за сегодня прямо в карточке.
      const solutions = await Promise.all(
        items.map(async (item) => ({
          ...publicSolution(item),
          today:
            item.type === 'customer_bot' && bots
              ? ((await bots.overview(caller.userId, item.id))?.today ?? null)
              : null,
        })),
      );
      // Остатка кредитов и «хватит на N дней» больше нет (задача 0b): объём — по тарифу.
      response.json({ solutions });
    }),
  );

  // Галерея: только инструменты, которые реализованы и включены на этом сервере.
  router.get(
    '/templates',
    handle(async (_builder, caller, _request, response) => {
      response.json({
        templates: galleryTemplates().map((template) => ({
          id: template.id,
          kind: template.kind,
          label: template.label[caller.language],
          description: template.description[caller.language],
        })),
      });
    }),
  );

  // Заготовки агента для клиентов по нишам (builder/starters.ts): создание без модели и бесплатно.
  router.get(
    '/starters',
    handle(async (_builder, caller, _request, response) => {
      response.json({ starters: starterCatalog(caller.language) });
    }),
  );

  router.post(
    '/from-starter',
    handle(async (builder, caller, request, response) => {
      const parsed = starterBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'validation_failed', 'Выберите заготовку из списка.');
        return;
      }
      if (limited(actionLimiter, response, caller.userId)) return;
      const timeZone = starterTimeZone(parsed.data.timeZone);
      const result = await builder.createFromStarter(
        { ...caller, language: parsed.data.language ?? caller.language },
        {
          starter: parsed.data.starter,
          ...(parsed.data.name ? { name: parsed.data.name } : {}),
          ...(timeZone ? { timeZone } : {}),
        },
      );
      if (!result.ok) return fail(response, result);
      response.status(201).json({ solution: publicSolution(result.solution) });
    }),
  );

  router.get(
    '/draft-quote',
    handle(async (builder, caller, _request, response) => {
      const { capUsd: _cap, ...quote } = builder.draftQuote(caller.language);
      response.json(quote);
    }),
  );

  // «Входящие» (docs/PRODUCT_V2.md, раздел 3, шаг 3a): черновики, записи на решении, «ждёт вашего
  // ответа», новые заявки — по всем агентам владельца. Только владелец: всё по caller.userId.
  router.get(
    '/inbox',
    handle(async (_builder, caller, _request, response) => {
      const ready = stores();
      if (!ready) {
        sendError(
          response,
          503,
          'builder_unavailable',
          'Builder временно недоступен. Чат работает.',
        );
        return;
      }
      if (limited(inboxLimiter, response, caller.userId)) return;
      response.json(
        await buildInbox(caller.userId, {
          store: ready.builder,
          bookings: ready.bookings ?? null,
          followups: deps.followupDecisions?.() ? (ready.followups ?? null) : null,
          mail: mailInboxEnabledFor(caller.userId) ? (ready.mail ?? null) : null,
          now: new Date(),
        }),
      );
    }),
  );

  // Письмо из «Входящих»: отвечает владелец из своей почты, Ketner только убирает карточку.
  for (const [action, replied] of [
    ['replied', true],
    ['dismiss', false],
  ] as const) {
    router.post(
      `/inbox/mail/:messageId/${action}`,
      handle(async (_builder, caller, request, response) => {
        const mail = mailInboxEnabledFor(caller.userId) ? stores()?.mail : null;
        if (!mail) {
          sendError(response, 503, 'feature_unavailable', 'Почта пока недоступна.');
          return;
        }
        if (limited(mailCloseLimiter, response, caller.userId)) return;
        if (!(await mail.close(caller.userId, String(request.params.messageId), replied))) {
          sendError(response, 404, 'letter_not_found', 'Письмо не найдено или уже закрыто.');
          return;
        }
        response.json({ ok: true });
      }),
    );
  }

  // Бесплатный лимит создания и проверки (P2): сколько потрачено за месяц и сутки и когда обновится.
  router.get(
    '/allowance',
    handle(async (builder, caller, _request, response) => {
      response.json({ allowance: await builder.allowance.status(caller.userId) });
    }),
  );

  router.post(
    '/',
    handle(async (builder, caller, request, response) => {
      const parsed = createSolutionBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'validation_failed', 'Укажите имя помощника (до 80 символов).');
        return;
      }
      if (limited(actionLimiter, response, caller.userId)) return;
      const who = { ...caller, language: parsed.data.language };
      const result = parsed.data.template
        ? await builder.createTool(who, parsed.data.template, { name: parsed.data.name })
        : await builder.createBlank(who, parsed.data.name ?? '');
      if (!result.ok) return fail(response, result);
      response.status(201).json({ solution: publicSolution(result.solution) });
    }),
  );

  router.post(
    '/from-opportunity',
    handle(async (builder, caller, request, response) => {
      const parsed = draftBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'validation_failed', 'Некорректный запрос.');
        return;
      }
      if (limited(actionLimiter, response, caller.userId)) return;
      const result = await builder.createFromOpportunity(caller, parsed.data);
      if (!result.ok) return fail(response, result);
      response
        .status(result.created ? 201 : 200)
        .json({ solution: publicSolution(result.solution) });
    }),
  );

  router.get(
    '/:id',
    handle(async (builder, caller, request, response) => {
      await sendView(builder, caller, response, String(request.params.id));
    }),
  );

  router.put(
    '/:id/config',
    handle(async (builder, caller, request, response) => {
      const parsed = assistantConfigBodySchema.safeParse(
        (request.body as { config?: unknown } | undefined)?.config ?? {},
      );
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        sendError(
          response,
          400,
          'validation_failed',
          `Проверьте поле ${issue?.path.join('.') ?? ''}: ${issue?.message ?? ''}`.trim(),
        );
        return;
      }
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await builder.updateConfig(caller, String(request.params.id), parsed.data);
      if (!result.ok) return fail(response, result);
      await sendView(builder, caller, response, String(request.params.id));
    }),
  );

  router.get(
    '/:id/versions/:number',
    handle(async (builder, caller, request, response) => {
      const version = await builder.getVersion(
        caller.userId,
        String(request.params.id),
        Number(request.params.number),
      );
      if (!version) {
        sendError(response, 404, 'not_found', 'Версия не найдена');
        return;
      }
      response.json({
        number: version.number,
        config: version.config,
        createdAt: version.createdAt,
      });
    }),
  );

  router.post(
    '/:id/versions/:number/restore',
    handle(async (builder, caller, request, response) => {
      const result = await builder.restoreVersion(
        caller,
        String(request.params.id),
        Number(request.params.number),
      );
      if (!result.ok) return fail(response, result);
      await sendView(builder, caller, response, String(request.params.id));
    }),
  );

  const saveCase = handle(async (builder, caller, request, response) => {
    const parsed = testCaseBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      sendError(
        response,
        400,
        'validation_failed',
        'Нужны текст сообщения и хотя бы один критерий.',
      );
      return;
    }
    if (limited(editLimiter, response, caller.userId)) return;
    const caseId = request.params.caseId ? String(request.params.caseId) : undefined;
    const result = await builder.saveCase(caller, String(request.params.id), {
      ...(caseId ? { caseId } : {}),
      ...parsed.data,
    });
    if (!result.ok) return fail(response, result);
    await sendView(builder, caller, response, String(request.params.id));
  });
  router.post('/:id/cases', saveCase);
  router.put('/:id/cases/:caseId', saveCase);

  router.delete(
    '/:id/cases/:caseId',
    handle(async (builder, caller, request, response) => {
      const removed = await builder.deleteCase(
        caller,
        String(request.params.id),
        String(request.params.caseId),
      );
      if (!removed) {
        sendError(response, 404, 'not_found', 'Кейс не найден');
        return;
      }
      await sendView(builder, caller, response, String(request.params.id));
    }),
  );

  router.post(
    '/:id/test-runs',
    handle(async (builder, caller, request, response) => {
      if (limited(actionLimiter, response, caller.userId)) return;
      const confirm = (request.body as { confirm?: unknown } | undefined)?.confirm === true;
      const result = await builder.runTests(caller, String(request.params.id), confirm);
      if (!result.ok) return fail(response, result);
      response.status(202).json({ run: publicRun(result.run) });
    }),
  );

  router.patch(
    '/:id/test-runs/:runId/cases/:caseId',
    handle(async (builder, caller, request, response) => {
      const parsed = verdictBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'validation_failed', 'Ожидается { verdict: pass | fail | null }.');
        return;
      }
      const result = await builder.setVerdict(
        caller,
        String(request.params.id),
        String(request.params.runId),
        String(request.params.caseId),
        parsed.data.verdict,
      );
      if (!result.ok) return fail(response, result);
      await sendView(builder, caller, response, String(request.params.id));
    }),
  );

  router.post(
    '/:id/activate',
    handle(async (builder, caller, request, response) => {
      const result = await builder.activate(caller, String(request.params.id));
      if (!result.ok) return fail(response, result);
      await sendView(builder, caller, response, String(request.params.id));
    }),
  );

  // Что мешает запуску (шаг 4 мастера): тесты и тариф, теми же правилами, что `activate`.
  router.get(
    '/:id/launch',
    handle(async (builder, caller, request, response) => {
      const status = await builder.launchStatus(caller, String(request.params.id));
      if (!status) {
        sendError(response, 404, 'not_found', 'Решение не найдено');
        return;
      }
      response.json(status);
    }),
  );

  router.post(
    '/:id/pause',
    handle(async (builder, caller, request, response) => {
      const result = await builder.pause(caller, String(request.params.id));
      if (!result.ok) return fail(response, result);
      await sendView(builder, caller, response, String(request.params.id));
    }),
  );

  router.delete(
    '/:id',
    handle(async (builder, caller, request, response) => {
      if (!(await builder.remove(caller, String(request.params.id)))) {
        sendError(response, 404, 'not_found', 'Помощник не найден');
        return;
      }
      response.status(204).end();
    }),
  );

  // ─── Материалы инструмента ─────────────────────────────────────────────────
  // Текст документа извлекает браузер; сервер проверяет схему, размеры и владельца.

  const materialsOf = (response: Response): MaterialService | null => {
    const value = runtime.materials();
    if (!value)
      sendError(response, 503, 'builder_unavailable', 'Builder временно недоступен. Чат работает.');
    return value;
  };

  router.get(
    '/:id/materials',
    handle(async (_builder, caller, request, response) => {
      const service = materialsOf(response);
      if (!service) return;
      const result = await service.list(caller, String(request.params.id));
      if (!result.ok) return fail(response, result);
      response.json({ materials: result.materials, usage: result.usage });
    }),
  );

  router.post(
    '/:id/materials',
    handle(async (_builder, caller, request, response) => {
      if (limited(editLimiter, response, caller.userId)) return;
      const service = materialsOf(response);
      if (!service) return;
      const parsed = extractedDocumentSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(
          response,
          400,
          'invalid_material',
          'Документ не прошёл проверку: проверьте файл.',
        );
        return;
      }
      const result = await service.add(caller, String(request.params.id), parsed.data);
      if (!result.ok) return fail(response, result);
      response
        .status(result.duplicate ? 200 : 201)
        .json({ material: result.material, duplicate: result.duplicate });
    }),
  );

  router.get(
    '/:id/materials/:materialId',
    handle(async (_builder, caller, request, response) => {
      const service = materialsOf(response);
      if (!service) return;
      const result = await service.get(
        caller,
        String(request.params.id),
        String(request.params.materialId),
      );
      if (!result.ok) return fail(response, result);
      const { ownerId: _owner, contentHash: _hash, ...material } = result.material;
      response.json({ material });
    }),
  );

  router.delete(
    '/:id/materials/:materialId',
    handle(async (_builder, caller, request, response) => {
      if (limited(editLimiter, response, caller.userId)) return;
      const service = materialsOf(response);
      if (!service) return;
      const result = await service.remove(
        caller,
        String(request.params.id),
        String(request.params.materialId),
      );
      if (!result.ok) return fail(response, result);
      response.status(204).end();
    }),
  );

  // ─── Запуски операций инструмента ───────────────────────────────────────────
  // Цена до запуска, подтверждение, ключ идемпотентности; списывает только AI Gateway.

  const toolsOf = (response: Response): ToolExecutor | null => {
    const value = runtime.tools();
    if (!value)
      sendError(response, 503, 'builder_unavailable', 'Builder временно недоступен. Чат работает.');
    return value;
  };

  router.post(
    '/:id/runs/quote',
    handle(async (_builder, caller, request, response) => {
      if (limited(editLimiter, response, caller.userId)) return;
      const executor = toolsOf(response);
      if (!executor) return;
      const parsed = runQuoteBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'invalid_input', 'Неверный запрос цены запуска');
        return;
      }
      const result = await executor.quote(
        caller,
        String(request.params.id),
        parsed.data.operation,
        parsed.data.input,
      );
      if (!result.ok) return fail(response, result);
      response.json({ quote: result.quote });
    }),
  );

  router.post(
    '/:id/runs',
    handle(async (_builder, caller, request, response) => {
      if (limited(actionLimiter, response, caller.userId)) return;
      const executor = toolsOf(response);
      if (!executor) return;
      const parsed = runStartBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'invalid_input', 'Неверный запрос запуска');
        return;
      }
      const result = await executor.start(caller, String(request.params.id), parsed.data);
      if (!result.ok) return fail(response, result);
      response
        .status(result.duplicate ? 200 : 202)
        .json({ run: publicToolRun(result.run, result.template), duplicate: result.duplicate });
    }),
  );

  router.get(
    '/:id/runs',
    handle(async (_builder, caller, request, response) => {
      const executor = toolsOf(response);
      if (!executor) return;
      const result = await executor.list(caller, String(request.params.id));
      if (!result.ok) return fail(response, result);
      response.json({ runs: result.runs.map((run) => runSummary(run, result.template)) });
    }),
  );

  router.get(
    '/:id/runs/:runId',
    handle(async (_builder, caller, request, response) => {
      const executor = toolsOf(response);
      if (!executor) return;
      const result = await executor.get(
        caller,
        String(request.params.id),
        String(request.params.runId),
      );
      if (!result.ok) return fail(response, result);
      response.json({ run: publicToolRun(result.run, result.template) });
    }),
  );

  router.delete(
    '/:id/runs/:runId',
    handle(async (_builder, caller, request, response) => {
      if (limited(editLimiter, response, caller.userId)) return;
      const executor = toolsOf(response);
      if (!executor) return;
      const result = await executor.remove(
        caller,
        String(request.params.id),
        String(request.params.runId),
      );
      if (!result.ok) return fail(response, result);
      response.status(204).end();
    }),
  );

  // ─── Попытки (тест, самопроверка) и прогресс ────────────────────────────────
  // Ключи ответов — только после сдачи; проверка открытых ответов — платный запуск с ценой.

  const attemptsOf = (response: Response): AttemptService | null => {
    const value = runtime.attempts();
    if (!value)
      sendError(response, 503, 'builder_unavailable', 'Builder временно недоступен. Чат работает.');
    return value;
  };

  router.post(
    '/:id/runs/:runId/attempts',
    handle(async (_builder, caller, request, response) => {
      if (limited(editLimiter, response, caller.userId)) return;
      const service = attemptsOf(response);
      if (!service) return;
      const parsed = createAttemptBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'invalid_input', 'Неверный запрос попытки');
        return;
      }
      const result = await service.create(
        caller,
        String(request.params.id),
        String(request.params.runId),
        parsed.data,
      );
      if (!result.ok) return fail(response, result);
      response.status(201).json({ attempt: result.attempt });
    }),
  );

  router.get(
    '/:id/attempts',
    handle(async (_builder, caller, request, response) => {
      const service = attemptsOf(response);
      if (!service) return;
      const runId = typeof request.query.runId === 'string' ? request.query.runId : undefined;
      const result = await service.list(caller, String(request.params.id), runId);
      if (!result.ok) return fail(response, result);
      response.json({ attempts: result.attempts });
    }),
  );

  router.get(
    '/:id/attempts/:attemptId',
    handle(async (_builder, caller, request, response) => {
      const service = attemptsOf(response);
      if (!service) return;
      const result = await service.get(
        caller,
        String(request.params.id),
        String(request.params.attemptId),
      );
      if (!result.ok) return fail(response, result);
      response.json({ attempt: result.attempt });
    }),
  );

  router.put(
    '/:id/attempts/:attemptId/answers',
    handle(async (_builder, caller, request, response) => {
      if (limited(editLimiter, response, caller.userId)) return;
      const service = attemptsOf(response);
      if (!service) return;
      const parsed = answersBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'invalid_answers', 'Неверный формат ответов');
        return;
      }
      const result = await service.saveAnswers(
        caller,
        String(request.params.id),
        String(request.params.attemptId),
        parsed.data.answers,
      );
      if (!result.ok) return fail(response, result);
      response.json({ attempt: result.attempt });
    }),
  );

  router.post(
    '/:id/attempts/:attemptId/submit',
    handle(async (_builder, caller, request, response) => {
      const service = attemptsOf(response);
      if (!service) return;
      const parsed = answersBodySchema.partial().safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'invalid_answers', 'Неверный формат ответов');
        return;
      }
      const result = await service.submit(
        caller,
        String(request.params.id),
        String(request.params.attemptId),
        parsed.data.answers,
      );
      if (!result.ok) return fail(response, result);
      response.json({ attempt: result.attempt });
    }),
  );

  router.post(
    '/:id/attempts/:attemptId/grade/quote',
    handle(async (_builder, caller, request, response) => {
      if (limited(editLimiter, response, caller.userId)) return;
      const service = attemptsOf(response);
      if (!service) return;
      const result = await service.gradeQuote(
        caller,
        String(request.params.id),
        String(request.params.attemptId),
      );
      if (!result.ok) return fail(response, result);
      response.json({ quote: result.quote });
    }),
  );

  router.post(
    '/:id/attempts/:attemptId/grade',
    handle(async (_builder, caller, request, response) => {
      if (limited(actionLimiter, response, caller.userId)) return;
      const service = attemptsOf(response);
      if (!service) return;
      const parsed = gradeBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'invalid_input', 'Неверный запрос проверки');
        return;
      }
      const result = await service.grade(
        caller,
        String(request.params.id),
        String(request.params.attemptId),
        parsed.data,
      );
      if (!result.ok) return fail(response, result);
      response.status(202).json({ attempt: result.attempt });
    }),
  );

  router.get(
    '/:id/progress',
    handle(async (_builder, caller, request, response) => {
      const service = attemptsOf(response);
      if (!service) return;
      const result = await service.progress(caller, String(request.params.id));
      if (!result.ok) return fail(response, result);
      response.json({ progress: result.progress });
    }),
  );

  // ─── Чат помощника ─────────────────────────────────────────────────────────

  const storeOf = () => stores()?.builder ?? null;

  router.get(
    '/:id/threads',
    handle(async (builder, caller, request, response) => {
      const id = String(request.params.id);
      const view = await builder.get(caller.userId, id);
      if (!view) {
        sendError(response, 404, 'not_found', 'Помощник не найден');
        return;
      }
      if (view.kind !== 'assistant') {
        sendError(response, 409, 'wrong_solution_kind', 'Чат есть только у помощников');
        return;
      }
      const threads = (await storeOf()?.listThreads(caller.userId, id)) ?? [];
      response.json({
        threads: threads.map(({ ownerId: _o, ...thread }) => thread),
      });
    }),
  );

  router.post(
    '/:id/threads',
    handle(async (builder, caller, request, response) => {
      const id = String(request.params.id);
      const active = await builder.activeConfig(caller.userId, id);
      if (active?.solution.type === 'customer_bot') {
        sendError(
          response,
          409,
          'bot_has_public_page',
          caller.language === 'en'
            ? 'An AI agent for customers talks on its own page, not in a private chat.'
            : 'ИИ-агент для клиентов отвечает на своей странице, а не в личном чате.',
        );
        return;
      }
      if (!active) {
        sendError(
          response,
          409,
          'assistant_not_active',
          caller.language === 'en'
            ? 'The assistant is not on. Test it and turn it on first.'
            : 'Помощник не включён. Сначала проверьте его на тестах и включите.',
        );
        return;
      }
      const iso = new Date().toISOString();
      const thread = {
        id: randomUUID(),
        solutionId: id,
        ownerId: caller.userId,
        title: caller.language === 'en' ? 'New chat' : 'Новый чат',
        createdAt: iso,
        updatedAt: iso,
      };
      await storeOf()?.createThread(thread);
      const { ownerId: _o, ...view } = thread;
      response.status(201).json({ thread: view });
    }),
  );

  router.get(
    '/:id/threads/:threadId/messages',
    handle(async (_builder, caller, request, response) => {
      const thread = await storeOf()?.getThread(caller.userId, String(request.params.threadId));
      if (!thread || thread.solutionId !== String(request.params.id)) {
        sendError(response, 404, 'not_found', 'Чат не найден');
        return;
      }
      const messages = (await storeOf()?.listMessages(caller.userId, thread.id, 200)) ?? [];
      response.json({ messages: messages.map(publicMessage) });
    }),
  );

  router.post(
    '/:id/threads/:threadId/messages',
    handle(async (builder, caller, request, response) => {
      const store = storeOf();
      const parsed = messageBodySchema.safeParse(request.body ?? {});
      if (!parsed.success || !store) {
        sendError(response, 400, 'validation_failed', 'Пустое или слишком длинное сообщение.');
        return;
      }
      const id = String(request.params.id);
      const thread = await store.getThread(caller.userId, String(request.params.threadId));
      if (!thread || thread.solutionId !== id) {
        sendError(response, 404, 'not_found', 'Чат не найден');
        return;
      }
      const active = await builder.activeConfig(caller.userId, id);
      if (!active) {
        sendError(
          response,
          409,
          'assistant_not_active',
          caller.language === 'en' ? 'The assistant is turned off.' : 'Помощник выключен.',
        );
        return;
      }
      const content = parsed.data.content;
      // Чат владельца со своим помощником платит бесплатный лимит (решение владельца 15.11.2026):
      // резерв до сохранения сообщения, расчёт по факту в конце.
      const wantsImage = isImageRequest(content);
      const capUsd = wantsImage ? maxImageCostUsd() : ASSISTANT_CHAT_CAP_USD;
      const reservation = await builder.allowance.reserve(caller.userId, capUsd);
      if (!reservation.ok) {
        const refusal = allowanceRefusal(caller.language, reservation);
        response.status(refusal.status).json({
          error: {
            code: refusal.code,
            message: refusal.message,
            ...(refusal.details ? { details: refusal.details } : {}),
          },
        });
        return;
      }
      let spentUsd = capUsd;
      const history = await store.listMessages(caller.userId, thread.id, CHAT_HISTORY);
      const now = () => new Date().toISOString();
      await store.addMessage({
        id: randomUUID(),
        threadId: thread.id,
        ownerId: caller.userId,
        role: 'user',
        content,
        model: null,
        image: null,
        status: 'complete',
        createdAt: now(),
      });
      if (history.length === 0)
        await store.touchThread(caller.userId, thread.id, now(), content.slice(0, 60));

      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      const controller = new AbortController();
      const onClose = () => controller.abort();
      response.on('close', onClose);
      const send = (event: string, payload: unknown) => {
        if (!response.writableEnded)
          response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      };
      const save = async (
        message: Omit<ChatMessage, 'id' | 'threadId' | 'ownerId' | 'role' | 'createdAt'>,
      ) => {
        const saved: ChatMessage = {
          id: randomUUID(),
          threadId: thread.id,
          ownerId: caller.userId,
          role: 'assistant',
          createdAt: now(),
          ...message,
        };
        await store.addMessage(saved);
        await store.touchThread(caller.userId, thread.id, saved.createdAt);
        return saved;
      };

      try {
        // Просьба нарисовать — сервису изображений (у него свои модели, модерация и цена).
        if (wantsImage) {
          try {
            spentUsd = 0;
            const result = await images().generate(
              {
                userId: caller.userId,
                plan: caller.plan,
                language: caller.language,
                funding: 'allowance',
              },
              { prompt: content },
              controller.signal,
            );
            spentUsd = result.costUsd;
            const saved = await save({
              content: caller.language === 'en' ? 'Here is the picture.' : 'Готово — вот картинка.',
              model: { id: result.image.modelId, name: result.image.modelName },
              image: {
                id: result.image.id,
                url: result.image.url,
                downloadUrl: result.image.downloadUrl,
                modelName: result.image.modelName,
              },
              status: 'complete',
            });
            send('done', { message: publicMessage(saved) });
          } catch (error) {
            const message =
              error instanceof ImageServiceError
                ? error.message
                : caller.language === 'en'
                  ? 'Could not draw the picture.'
                  : 'Не удалось нарисовать картинку.';
            const code = error instanceof ImageServiceError ? error.code : 'image_error';
            await save({ content: message, model: null, image: null, status: 'error' });
            send('error', { code, message });
          }
          return;
        }

        const instructions = buildAssistantInstructions(active.config);
        const answer = await builder.answer(
          caller,
          null,
          `builder:chat:${thread.id}`,
          instructions,
          [
            ...history
              .filter((item) => item.status === 'complete')
              .map((item) => ({
                role: item.role,
                content: item.content,
              })),
            { role: 'user' as const, content },
          ],
          { solutionId: id, funding: 'allowance' },
          (delta) => send('delta', { content: delta }),
          controller.signal,
        );
        spentUsd = answer.costUsd;
        if (answer.error) {
          await save({ content: answer.text, model: answer.model, image: null, status: 'error' });
          send('error', answer.error);
          return;
        }
        const saved = await save({
          content: answer.text,
          model: answer.model,
          image: null,
          status: 'complete',
        });
        send('done', { message: publicMessage(saved), chargedCredits: charged(answer.creditsUsd) });
      } finally {
        response.off('close', onClose);
        response.end();
        await builder.allowance.settle(reservation.ticket, spentUsd);
      }
    }),
  );

  // ─── Бот для клиентов: сторона владельца (этап B) ──────────────────────────

  const botsReady = (response: Response): BotService | null => {
    const value = runtime.bots();
    if (!value)
      sendError(response, 503, 'builder_unavailable', 'Builder временно недоступен. Чат работает.');
    return value;
  };
  const botNotFound = (response: Response) =>
    sendError(response, 404, 'not_found', 'Агент не найден');

  router.get(
    '/:id/bot',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const overview = await bots.overview(caller.userId, String(request.params.id));
      if (!overview) return botNotFound(response);
      response.json(withShare(overview));
    }),
  );

  // Схема бота только для чтения: узлы, связи и то же текстом (docs/BUILDER_V1.md, раздел 5).
  router.get(
    '/:id/bot/diagram',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const diagram = await bots.diagram(caller.userId, String(request.params.id), caller.language);
      if (!diagram) return botNotFound(response);
      response.json(diagram);
    }),
  );

  router.put(
    '/:id/bot',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const parsed = botSettingsBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        sendError(
          response,
          400,
          'validation_failed',
          `Проверьте поле ${issue?.path.join('.') ?? ''}: ${issue?.message ?? ''}`.trim(),
        );
        return;
      }
      if (limited(editLimiter, response, caller.userId)) return;
      const patch = Object.fromEntries(
        Object.entries(parsed.data).filter(([, value]) => value !== undefined),
      );
      const result = await bots.updateSettings(caller, String(request.params.id), patch);
      if (!result.ok) return fail(response, result);
      const overview = await bots.overview(caller.userId, String(request.params.id));
      if (!overview) return botNotFound(response);
      response.json(withShare(overview));
    }),
  );

  router.post(
    '/:id/bot/preview',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const parsed = botPreviewBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(
          response,
          400,
          'validation_failed',
          'Нужно сообщение клиента (до 1000 символов).',
        );
        return;
      }
      if (limited(actionLimiter, response, caller.userId)) return;
      const result = await bots.preview(caller, String(request.params.id), parsed.data.messages);
      if (!result.ok) return fail(response, result);
      const { ok: _ok, ...reply } = result;
      response.json({ reply });
    }),
  );

  router.get(
    '/:id/conversations',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const items = await bots.conversations(caller.userId, String(request.params.id));
      if (!items) return botNotFound(response);
      response.json({ conversations: items.map(ownerConversation) });
    }),
  );

  router.get(
    '/:id/conversations/:conversationId',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const found = await bots.conversationMessages(
        caller.userId,
        String(request.params.id),
        String(request.params.conversationId),
      );
      if (!found) {
        sendError(response, 404, 'not_found', 'Диалог не найден');
        return;
      }
      response.json({
        messages: found.messages.map(ownerBotMessage),
        takeover: found.takeover,
        channel: found.channel,
        draft: found.draft,
      });
    }),
  );

  // «Черновик» (docs/DRAFT_MODE.md, раздел 7): ждущие черновики, «Отправить», «Исправить».
  router.get(
    '/:id/drafts',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const found = await bots.drafts(caller.userId, String(request.params.id));
      if (!found) {
        sendError(response, 404, 'not_found', 'Решение не найдено');
        return;
      }
      response.json(found);
    }),
  );
  router.post(
    '/:id/drafts/:draftId/send',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await bots.decideDraft(
        caller.userId,
        String(request.params.draftId),
        { kind: 'send' },
        String(request.params.id),
      );
      if (!result.ok) return takeoverFail(response, result);
      response.json({ message: ownerBotMessage(result.message), draft: draftView(result.draft) });
    }),
  );
  router.post(
    '/:id/drafts/:draftId/edit',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const parsed = draftEditBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'validation_failed', 'Ожидается { content: 1–1000 символов }.');
        return;
      }
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await bots.decideDraft(
        caller.userId,
        String(request.params.draftId),
        { kind: 'edit', content: parsed.data.content },
        String(request.params.id),
      );
      if (!result.ok) return takeoverFail(response, result);
      response.json({ message: ownerBotMessage(result.message), draft: draftView(result.draft) });
    }),
  );

  // Напоминание замолчавшему клиенту (docs/PRODUCT_V2.md, 3.2): те же решения, что кнопки в боте.
  for (const [path, action, decide] of [
    ['send', 's', 'send'],
    ['owner-sent', 'o', 'ownerSent'],
    ['dismiss', 'x', 'dismiss'],
  ] as const) {
    router.post(
      `/:id/followups/:followupId/${path}`,
      handle(async (_builder, caller, request, response) => {
        const followups = deps.followupDecisions?.();
        if (!followups) {
          sendError(response, 404, 'followup_not_found', 'Напоминание не найдено');
          return;
        }
        if (limited(editLimiter, response, caller.userId)) return;
        const decision = await followups[decide](
          caller.userId,
          String(request.params.followupId),
          String(request.params.id),
        );
        const answer = followupAnswer(action, decision);
        if (!decision.ok) {
          sendError(
            response,
            decision.code === 'not_found' ? 404 : decision.reason === 'error' ? 502 : 409,
            `followup_${decision.code}`,
            answer.message,
          );
          return;
        }
        response.json({ ok: true, message: answer.message });
      }),
    );
  }

  // «Ответить самому» (docs/OWNER_TAKEOVER.md): взять разговор, вернуть агенту, ответить клиенту.
  const takeoverFail = (
    response: Response,
    result: { status: number; code: string; message: string },
  ) => sendError(response, result.status, result.code, result.message);
  router.post(
    '/:id/conversations/:conversationId/takeover',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await bots.takeOver(
        caller.userId,
        String(request.params.id),
        String(request.params.conversationId),
      );
      if (!result.ok) return takeoverFail(response, result);
      response.json({
        takeover: result.takeover,
        notice: result.notice ? ownerBotMessage(result.notice) : null,
      });
    }),
  );
  router.delete(
    '/:id/conversations/:conversationId/takeover',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await bots.release(
        caller.userId,
        String(request.params.id),
        String(request.params.conversationId),
      );
      if (!result.ok) return takeoverFail(response, result);
      response.json({ notice: result.notice ? ownerBotMessage(result.notice) : null });
    }),
  );
  router.post(
    '/:id/conversations/:conversationId/replies',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const parsed = ownerReplyBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(
          response,
          400,
          'validation_failed',
          'Ожидается { content: 1–1000 символов, clientMessageId: uuid }.',
        );
        return;
      }
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await bots.ownerReply(
        caller.userId,
        String(request.params.id),
        String(request.params.conversationId),
        parsed.data,
      );
      if (!result.ok) return takeoverFail(response, result);
      response.json({
        message: ownerBotMessage(result.message),
        notice: result.notice ? ownerBotMessage(result.notice) : null,
        takeover: result.takeover,
        duplicate: result.duplicate,
      });
    }),
  );

  // 👍/👎 ответу агента: оценка владельца в «Диалогах» (`null` — снять).
  router.put(
    '/:id/conversations/:conversationId/messages/:messageId/rating',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const parsed = messageRatingBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'validation_failed', 'Ожидается { rating: good | bad | null }.');
        return;
      }
      if (limited(editLimiter, response, caller.userId)) return;
      const message = await bots.rateMessage(
        caller.userId,
        String(request.params.id),
        String(request.params.conversationId),
        String(request.params.messageId),
        parsed.data.rating,
      );
      if (!message) {
        sendError(response, 404, 'not_found', 'Ответ агента не найден');
        return;
      }
      response.json({ message: ownerBotMessage(message) });
    }),
  );

  // ─── Агент-работник (docs/AGENT_WORKER_V1.md): настройки и записи ───────────────────────
  const workerReady = (response: Response): WorkerRuntime | null => {
    const value = runtime.worker();
    if (!value) sendError(response, 404, 'not_found', 'Запись клиентов недоступна');
    return value;
  };
  const ownerError = (
    response: Response,
    result: { status: number; code: string; message: string; problems?: string[] },
  ) =>
    response.status(result.status).json({
      error: {
        code: result.code,
        message: result.message,
        ...(result.problems ? { details: { problems: result.problems } } : {}),
      },
    });

  router.get(
    '/:id/worker',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      const view = await worker.view(caller.userId, String(request.params.id));
      if (!view) return botNotFound(response);
      response.json({ worker: view });
    }),
  );

  router.put(
    '/:id/worker',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await worker.save(
        caller.userId,
        String(request.params.id),
        request.body ?? {},
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({ worker: result.view });
    }),
  );

  // Таблица цен и наличия (5.4): файл из Google Picker → листы и заголовки → выбор колонок.
  router.post(
    '/:id/worker/catalog/preview',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(actionLimiter, response, caller.userId)) return;
      const result = await worker.catalogPreview(
        caller.userId,
        String(request.params.id),
        request.body ?? {},
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({ title: result.title, sheets: result.sheets });
    }),
  );

  router.put(
    '/:id/worker/catalog',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(actionLimiter, response, caller.userId)) return;
      const result = await worker.saveCatalog(
        caller.userId,
        String(request.params.id),
        request.body ?? {},
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({ worker: result.view });
    }),
  );

  router.delete(
    '/:id/worker/catalog',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await worker.removeCatalog(
        caller.userId,
        String(request.params.id),
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({ worker: result.view });
    }),
  );

  router.post(
    '/:id/worker/catalog/refresh',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(actionLimiter, response, caller.userId)) return;
      const result = await worker.refreshCatalog(
        caller.userId,
        String(request.params.id),
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({ rows: result.rows, readAt: result.readAt });
    }),
  );

  router.get(
    '/:id/bookings',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      const list = await worker.list(caller.userId, String(request.params.id));
      if (!list) return botNotFound(response);
      response.json({
        bookings: list.bookings.map((item) => ownerBooking(item, list.calendar[item.id] ?? null)),
      });
    }),
  );

  // Решение владельца по записи, ждущей его (6.1, 6.2): подтвердить или отклонить. Клиенту — итог.
  router.post(
    '/:id/bookings/:bookingId/decision',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const parsed = bookingDecisionSchema.safeParse(request.body);
      if (!parsed.success) {
        sendError(
          response,
          400,
          'validation_failed',
          'Укажите решение: подтвердить или отклонить.',
        );
        return;
      }
      const result = await worker.decide(
        caller.userId,
        String(request.params.id),
        String(request.params.bookingId),
        parsed.data.decision === 'confirm',
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({
        booking: ownerBooking(
          result.booking,
          result.booking.status === 'confirmed' && result.outcome === 'confirmed'
            ? result.booking.calendarSynced
              ? 'synced'
              : 'pending'
            : null,
        ),
        outcome: result.outcome,
        delivery: result.delivery,
        message: result.message,
      });
    }),
  );

  // Отмена владельцем: событие в Google — «отменено», клиенту — сообщение (6.1, пункт 5).
  router.post(
    '/:id/bookings/:bookingId/cancel',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await worker.cancel(
        caller.userId,
        String(request.params.id),
        String(request.params.bookingId),
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({
        booking: ownerBooking(result.booking, result.booking.calendarSynced ? 'synced' : 'pending'),
        clientNotified: result.delivery === 'sent' || result.delivery === 'in_chat',
        delivery: result.delivery,
        ...(result.message ? { message: result.message } : {}),
      });
    }),
  );

  // Отметка «клиент пришёл / не пришёл» (docs/CORE_V3.md, 5.2). Клиенту ничего не отправляется.
  router.post(
    '/:id/bookings/:bookingId/visit',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const parsed = visitSchema.safeParse(request.body);
      if (!parsed.success) {
        sendError(response, 400, 'validation_failed', 'Укажите, пришёл ли клиент.');
        return;
      }
      const booking = await worker.markVisit(
        caller.userId,
        String(request.params.id),
        String(request.params.bookingId),
        parsed.data.outcome,
      );
      if (!booking) {
        const message = 'Отметить можно подтверждённую запись, которая уже началась.';
        sendError(response, 409, 'not_markable', message);
        return;
      }
      response.json({ outcome: booking.visitOutcome });
    }),
  );

  // «Записать в календарь»: копия в Google не удалась (Google был отключён, календарь удалён).
  router.post(
    '/:id/bookings/:bookingId/sync',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await worker.resync(
        caller.userId,
        String(request.params.id),
        String(request.params.bookingId),
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({
        result: result.result,
        booking: ownerBooking(result.booking, result.calendar),
      });
    }),
  );

  // Удаление: будущую подтверждённую — сначала отменить; ожидающий перенос отклоняется (раздел 10).
  router.delete(
    '/:id/bookings/:bookingId',
    handle(async (_builder, caller, request, response) => {
      const worker = workerReady(response);
      if (!worker) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const result = await worker.remove(
        caller.userId,
        String(request.params.id),
        String(request.params.bookingId),
        caller.language,
      );
      if (!result.ok) return void ownerError(response, result);
      response.json({
        deleted: true,
        declinedReschedule: result.declinedReschedule,
        message: result.message,
      });
    }),
  );

  // Удалить разговор: сообщения, заявки из него и чат Telegram (privacy, раздел 9). Без возврата.
  router.delete(
    '/:id/conversations/:conversationId',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      if (limited(editLimiter, response, caller.userId)) return;
      const removed = await bots.deleteConversation(
        caller.userId,
        String(request.params.id),
        String(request.params.conversationId),
      );
      if (!removed) {
        sendError(response, 404, 'not_found', 'Диалог не найден');
        return;
      }
      response.json({ deleted: true, leads: removed.leads });
    }),
  );

  router.get(
    '/:id/leads',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const items = await bots.leads(caller.userId, String(request.params.id));
      if (!items) return botNotFound(response);
      response.json({ leads: items.map(ownerLead) });
    }),
  );

  router.patch(
    '/:id/leads/:leadId',
    handle(async (_builder, caller, request, response) => {
      const bots = botsReady(response);
      if (!bots) return;
      const parsed = leadStatusBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendError(response, 400, 'validation_failed', 'Ожидается { status: new | done }.');
        return;
      }
      const lead = await bots.setLeadStatus(
        caller.userId,
        String(request.params.id),
        String(request.params.leadId),
        parsed.data.status,
      );
      if (!lead) {
        sendError(response, 404, 'not_found', 'Заявка не найдена');
        return;
      }
      response.json({ lead: ownerLead(lead) });
    }),
  );

  return router;
}

/** Сообщения владельцу в Telegram (telegram/bot.ts): только если аккаунт привязан и бот настроен. */
export interface OwnerTelegram {
  canNotify(userId: string): boolean;
  /** Не дошло — исключение. */
  notifyOwner(userId: string, text: string): Promise<void>;
  /** «Черновик»: сообщение с кнопками решения (docs/DRAFT_MODE.md, раздел 5). */
  notifyDraft?(
    userId: string,
    html: string,
    draftId: string,
    link: string,
  ): Promise<{ chatId: number; messageId: number } | null>;
  /** «Черновик»: итог решения в том же сообщении, кнопки сняты. */
  closeDraft?(chatId: number, messageId: number, html: string, link: string): Promise<void>;
  /** «Ответить самому»: уведомление с кнопками «Ответить клиенту» и «Вернуть агенту». */
  notifyTakeover?(userId: string, html: string, link: string): Promise<void>;
}

/**
 * Уведомление владельцу «дневной предел расходов на ИИ исчерпан» (docs/COST_GUARD.md): письмо и
 * Telegram, раз в сутки UTC на канал; отметка — в счётчиках платформы.
 */
export function costAlertsFor(
  counters: CounterStore,
  owner: (ownerId: string) => BotOwner | null,
  channels: { mailer?: Mailer; telegram?: OwnerTelegram },
): CostOwnerAlerts {
  const list: CostAlertChannel[] = [];
  const { mailer, telegram } = channels;
  if (mailer) {
    list.push({
      name: 'email',
      available: (userId) => mailer.kind !== 'none' && Boolean(owner(userId)?.email),
      send: async (userId, notice) => {
        const email = owner(userId)?.email;
        if (!email) throw new Error('no owner email');
        const escape = (value: string) =>
          value.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
        await mailer.send({
          to: email,
          subject: notice.subject,
          text: notice.lines.join('\n'),
          html: notice.lines.map((line) => `<p>${escape(line)}</p>`).join(''),
        });
      },
    });
  }
  if (telegram) {
    list.push({
      name: 'telegram',
      available: (userId) => telegram.canNotify(userId),
      send: async (userId, notice) => {
        await telegram.notifyOwner(userId, costTelegramText(notice));
      },
    });
  }
  return new CostOwnerAlerts({
    channels: list,
    claim: (key) => counters.claim(key),
    release: (key) => counters.release(key),
    links: () => ({
      solutions: `${siteUrl()}/solutions`,
      support: `${siteUrl()}/contacts?topic=payment`,
    }),
  });
}

/**
 * Предупреждения владельцу об объёме тарифа (billing/tier-alerts.ts): письмо — тем же почтовым
 * ящиком, что и заявки, и сообщение в Telegram, если он привязан. «Отправлено» хранится в счётчиках
 * платформы (переживает перезапуск), у каждого канала своя отметка.
 */
export function tierAlertsFor(
  counters: CounterStore,
  owner: (ownerId: string) => BotOwner | null,
  channels: { mailer?: Mailer; telegram?: OwnerTelegram },
): TierAlerts {
  const links = () => ({
    solutions: `${siteUrl()}/solutions`,
    contacts: `${siteUrl()}/contacts?topic=payment`,
  });
  const list: TierAlertChannel[] = [];
  const { mailer, telegram } = channels;
  if (mailer) {
    list.push({
      name: 'email',
      // Почта не настроена (production без SMTP) — отметку не ставим: письмо уйдёт, когда настроят.
      available: (userId) => mailer.kind !== 'none' && Boolean(owner(userId)?.email),
      send: async (userId, kind, decision) => {
        const email = owner(userId)?.email;
        if (!email) throw new Error('no owner email');
        const mail = alertMail(kind, decision, links());
        const escape = (value: string) =>
          value.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
        await mailer.send({
          to: email,
          subject: mail.subject,
          text: mail.lines.join('\n'),
          html: mail.lines.map((line) => (line ? `<p>${escape(line)}</p>` : '')).join(''),
        });
      },
    });
  }
  if (telegram) {
    list.push({
      name: 'telegram',
      available: (userId) => telegram.canNotify(userId),
      send: async (userId, kind, decision) => {
        await telegram.notifyOwner(userId, alertTelegramText(alertMail(kind, decision, links())));
      },
    });
  }
  return new TierAlerts({
    claim: (key) => counters.claim(key),
    release: (key) => counters.release(key),
    channels: list,
  });
}
