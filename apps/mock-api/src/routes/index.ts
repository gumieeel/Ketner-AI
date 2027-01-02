import { createSpeech } from '../ai/speech.js';
import {
  googleSheetsEnabledForAnyone,
  productSwitch,
  requireFeature,
  sendFeatureUnavailable,
} from '../product-switches.js';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { LowCreditsNotifier } from '../services/low-credits-notifier.js';
import { siteUrl } from '../seo/pages.js';
import { BusinessConnections } from '../telegram/business-connections.js';
import { BusinessReplies, startBusinessRepliesSweep } from '../telegram/business-replies.js';
import { DIGEST_HOUR, DIGEST_TIME_ZONE, startMailDigestSweep } from '../mail/digest.js';
import { ImapMailbox, type Mailbox } from '../mail/mailbox.js';
import { mailInboxEnabled, mailInboxEnabledFor } from '../mail/switch.js';
import { startMailWorker } from '../mail/mail-worker.js';
import { BusinessFollowups, startFollowupSweep } from '../telegram/business-followups.js';
import {
  telegramBusinessAutoEnabled,
  telegramBusinessEnabled,
  telegramBusinessFollowupsEnabled,
} from '../telegram/business-observer.js';
import { PostgresCounterStore } from '../billing/cost-counters.js';
import { startWeeklyLeadsSweep } from '../builder/weekly-leads.js';
import { conversationLink } from '../builder/owner-takeover.js';
import { activationSwitch, startActivationSweep } from '../builder/activation-emails.js';
import { createEmailRouter } from './email.js';
import { config, isProduction } from '../config.js';
import type { AiConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import type { ConversationStore } from '../store/conversation-store.js';
import {
  apiKeyStore as defaultApiKeyStore,
  invoiceStore as defaultInvoiceStore,
  subscriptionStore as defaultSubscriptionStore,
  userStore as defaultUserStore,
} from '../store/index.js';
import type { ApiKeyStore } from '../store/api-key-store.js';
import {
  githubConnectionStore as defaultGithubConnectionStore,
  googleConnectionStore as defaultGoogleConnectionStore,
  googleVerifierStore as defaultGoogleVerifierStore,
  googlePrefsStore as defaultGooglePrefsStore,
  mailStyleStore,
  waitlistStore as defaultWaitlistStore,
  telegramChannelStore as defaultTelegramChannelStore,
  telegramChatStore as defaultTelegramChatStore,
  whatsappChannelStore as defaultWhatsAppChannelStore,
  whatsappChatStore as defaultWhatsAppChatStore,
  integrationConnectionStore as defaultIntegrationConnectionStore,
  notionStateStore as defaultNotionStateStore,
  notionConnections as defaultNotionConnections,
  automationDeploymentStore as defaultAutomationDeploymentStore,
  n8nDeployments as defaultN8nDeployments,
  googleTemplatesStateStore as defaultGoogleTemplatesStateStore,
  googleTemplateConnections as defaultGoogleTemplateConnections,
  amocrmStateStore as defaultAmocrmStateStore,
  amocrmConnections as defaultAmocrmConnections,
  bitrix24Store as defaultBitrix24Store,
} from '../store/index.js';
import type { AmocrmConnections } from '../n8n/amocrm-connections.js';
import type { AmocrmOAuthSettings } from '../n8n/amocrm-oauth.js';
import { createAmocrmIntegrationRouter } from './amocrm-integration.js';
import type { Bitrix24Store } from '../bitrix24/store.js';
import { bitrix24EnabledFor } from '../bitrix24/switch.js';
import { createBitrix24Router } from './bitrix24.js';
import { startAmocrmRefreshSweep } from '../n8n/amocrm-runtime.js';
import { amocrmTemplateEnabledFor } from '../n8n/amocrm-switch.js';
import type { GoogleTemplatesStateStore } from '../n8n/google-state-store.js';
import type { GoogleConnections } from '../n8n/google-connections.js';
import { createGoogleTemplatesRouter } from './google-templates-integration.js';
import type { IntegrationConnectionStore } from '../n8n/connection-store.js';
import type { NotionStateStore } from '../n8n/notion-state-store.js';
import type { NotionConnections } from '../n8n/notion-connections.js';
import type { NotionOAuthSettings } from '../n8n/notion-oauth.js';
import { createN8nIntegrationRouter } from './n8n-integration.js';
import { createN8nDelivery, startN8nDeliverySweep } from '../n8n/delivery-runtime.js';
import {
  decisionRequestText,
  ownerSendsText,
  workerNoticeText,
} from '../builder/worker/notices.js';
import { startDraftSweep } from '../builder/draft-mode.js';
import { startWorkerSweep } from '../builder/worker/runtime.js';
import { PostgresBookingStore, type Booking } from '../builder/worker/store.js';
import { agentWorkerAccess, agentWorkerEnabledForAnyone } from '../builder/worker/worker-switch.js';
import { providerOf, type N8nDelivery } from '../n8n/delivery.js';
import type { AutomationDeploymentStore } from '../n8n/deployment-store.js';
import type { Deployments } from '../n8n/deployments.js';
import { automationEngine } from '../n8n/runtime.js';
import { n8nSchemaInMigrations } from '../n8n/switch.js';
import {
  SITE_LEAD_START,
  TelegramChannelRuntime,
  startTelegramChannelSweep,
} from '../telegram-channel/runtime.js';
import {
  telegramChannelEnabledFor,
  telegramChannelEnabledForAnyone,
} from '../telegram-channel/switch.js';
import type { TelegramChatStore } from '../telegram-channel/chat-store.js';
import type { TelegramChannelStore } from '../telegram-channel/channel-store.js';
import type { GithubConnectionStore } from '../github/connection-store.js';
import type { GithubOAuthSettings } from '../github/oauth.js';
import type { GoogleConnectionStore } from '../google/connection-store.js';
import type { GoogleOAuthSettings, GooglePickerConfig } from '../google/oauth.js';
import type { GoogleVerifierStore } from '../google/verifier-store.js';
import type { GooglePrefsStore } from '../google/prefs.js';
import { BillingService, createBillingLedger } from '../billing/billing-service.js';
import { billingService as defaultBillingService } from '../billing/index.js';
import type { InvoiceStore } from '../store/invoice-store.js';
import type { SubscriptionStore } from '../store/subscription-store.js';
import type { UserStore } from '../store/user-store.js';
import { createApiKeysRouter } from './api-keys.js';
import { createGithubRouter } from './github.js';
import { createGoogleIntegrationRouter } from './google-integration.js';
import { channelWebhookUrl, createTelegramChannelRouter } from './telegram-channel.js';
import { createMailAccountsRouter } from './mail-accounts.js';
import { createFormIntakeRouter, type FormRoutesDeps } from './scenario-forms.js';
import { createAgentFactsRouter } from './agent-facts.js';
import { createAltegioClient } from '../booking-systems/altegio.js';
import { createBookingCatalog, type BookingCatalog } from '../booking-systems/catalog.js';
import { createRequestQueue } from '../booking-systems/queue.js';
import type { BookingConnection } from '../booking-systems/store.js';
import { createVisits, type Visits } from '../booking-systems/visits.js';
import { bookingSystemsEnabledFor } from '../booking-systems/switch.js';
import { createBookingSystemsRouter } from './booking-systems.js';
import { createCustomersRouter } from './customers.js';
import { createDealsRouter } from './deals.js';
import { createExportsRouter } from './exports.js';
import { createDebtsRouter } from './debts.js';
import { createReviewsRouter } from './reviews.js';
import { createWinbackRouter } from './winback.js';
import { createLedgerRouter } from './ledger.js';
import { createStaffRouter } from './staff.js';
import { createStockRouter } from './stock.js';
import { createDocumentTemplatesRouter } from './document-templates.js';
import { createDocumentsRouter } from './documents.js';
import { createBusinessFilesRouter } from './business-files.js';
import { FileCommands } from '../skills/file-commands.js';
import { createPapersRouter } from './papers.js';
import { createScenariosRouter } from './scenarios.js';
import { ScenarioConversations } from '../scenarios/conversations.js';
import { readWorkerSettings } from '../builder/worker/settings.js';
import { BusinessEvents } from '../scenarios/business-events.js';
import { bookingTimeZone, dayCounts, ownerTimeZone } from '../scenarios/day-counts.js';
import { stepReader } from '../scenarios/decide.js';
import { enableScenario } from '../scenarios/enable.js';
import { ScenarioSchedule } from '../scenarios/schedule.js';
import { replyComposer } from '../scenarios/first-reply.js';
import { NO_SHOW, VisitMessages } from '../owner-commands/visit-messages.js';
import { VisitMarks } from '../owner-commands/visits.js';
import { OwnerCommands, siteLink } from '../owner-commands/run.js';
import { buildInbox } from '../builder/inbox.js';
import type { SavedScenariosDeps } from './scenarios-saved.js';
import { FormIntake } from '../scenarios/form-intake.js';
import { factReader } from '../knowledge/facts.js';
import { learnFromEdits, type OwnerEdit } from '../knowledge/learn.js';
import { decideProposal, proposalHtml, proposalLinks } from '../knowledge/proposal-notice.js';
import { actionAllowance, activeScenarioLimit, monthlyActionLimit } from '../scenarios/limits.js';
import { createScenarioRuntime, startScenarioSweep } from '../scenarios/runtime.js';
import { scenariosEnabledFor, scenariosMode } from '../scenarios/switch.js';
import type { DealDeps } from '../scenarios/crm-deal.js';
import { crmLink } from '../skills/crm-link.js';
import { CustomerErase } from '../skills/customer-erase.js';
import { StaffCommands } from '../skills/staff-commands.js';
import { CustomerCommands } from '../skills/customer-commands.js';
import { StockCommands } from '../skills/stock-commands.js';
import { SalesSummary } from '../skills/sales-totals.js';
import { CrmSetup } from '../skills/crm-setup.js';
import { CrmSync } from '../skills/crm-sync.js';
import { DealSync, startSkillsSweep } from '../skills/deal-sync.js';
import { isToolConfig } from '../builder/types.js';
import { LedgerCommands } from '../skills/ledger-commands.js';
import { businessFacts } from '../skills/business-facts.js';
import { OfferCommands } from '../skills/offer-commands.js';
import { PaperCommands } from '../skills/paper-commands.js';
import { PaperReminders } from '../skills/paper-reminders.js';
import { dayOf } from '../skills/ledger.js';
import { SheetExport } from '../skills/sheet-export.js';
import { DealCommands } from '../skills/deal-commands.js';
import { DebtCommands } from '../skills/debt-commands.js';
import { REVIEW_BUTTON, Reviews } from '../skills/reviews.js';
import { DealReading } from '../skills/deal-reading.js';
import { Nudges, businessCalendar } from '../skills/nudges.js';
import { createSkillsPlanRouter, SkillsPlan } from '../skills/plan.js';
import { skillsEnabledFor, skillsOpenTo } from '../skills/switch.js';
import { createTelegramBusinessRouter } from './telegram-business.js';
import { notifyBrokenChannel } from '../telegram-channel/notices.js';
import type { WhatsAppChannelStore } from '../whatsapp-channel/channel-store.js';
import type { WhatsAppChatStore } from '../whatsapp-channel/chat-store.js';
import { WhatsAppChannelRuntime, startWhatsAppChannelSweep } from '../whatsapp-channel/runtime.js';
import {
  whatsappChannelEnabledFor,
  whatsappChannelEnabledForAnyone,
  whatsappPilotConfig,
} from '../whatsapp-channel/switch.js';
import { notifyBrokenWhatsApp } from '../whatsapp-channel/notices.js';
import { createWhatsAppChannelRouter } from './whatsapp-channel.js';
import { createPaymentsRouter } from './payments.js';
import { createTrialRouter } from './trial.js';
import { TrialDesk } from '../billing/trials.js';
import { startTrialReminders } from '../billing/trial-reminders.js';
import { escapeHtml } from '../builder/lead-notify.js';
import type { PaymentService } from '../payments/service.js';
import { createServerPaymentService } from '../payments/runtime.js';
import { paymentSubscriptions } from '../payments/subscriptions.js';
import { startPaymentSweep } from '../payments/sweep.js';
import type { PaymentMailDeps } from '../payments/emails.js';
import { opsMonitor } from '../ops/runtime.js';
import {
  type OwnerNoticeDeps,
  createSheetsDelivery,
  sendOwnerNotice,
  startSheetsSweep,
} from '../google/delivery-runtime.js';
import type { SheetsDelivery } from '../google/delivery.js';
import { googleOAuthSettings } from '../google/oauth.js';
import { createAuthRouter } from './auth.js';
import { createBillingRouter } from './billing.js';
import { createContactRouter } from './contact.js';
import { telegramBotService } from '../telegram/bot.js';
import type { AIGateway } from '../ai/gateway.js';
import type { CompareVoteStore } from '../store/compare-vote-store.js';
import type { RevokedTokenStore } from '../store/revoked-token-store.js';
import { mailer as defaultMailer, type Mailer } from '../services/mailer.js';
import { createChatRouter } from './chat.js';
import { createAnalysesRouter, type AnalysesRouterDeps } from './analyses.js';
import { createWaitlistAdminRouter, createWaitlistRouter } from './waitlist.js';
import type { WaitlistStore } from '../discovery/waitlist.js';
import { createBuilderRuntime, createSolutionsRouter } from './solutions.js';
import { createDemoRouter } from './demo.js';
import { createBotsRouter } from './bots.js';
import { createSharedDocumentsRouter } from './shared-documents.js';
import type { BuilderService } from '../builder/service.js';
import { createCompareRouter } from './compare.js';
import { createReviewRouter } from './review.js';
import { createCodeRouter } from './code.js';
import { createImagesRouter } from './images.js';
import { createUsageRouter } from './usage.js';
import { createConversationsRouter } from './conversations.js';
import { healthRouter } from './health.js';
import { createMetaRouter } from './meta.js';
import { createStatusRouter } from './status.js';
import { createTelegramRouter } from './telegram.js';
import { createAdminRouter } from './admin.js';
import { createPricingAdminRouter } from './pricing-admin.js';
import { createPlatformAdminRouter } from './platform-admin.js';
import { createRequestsRouter } from './requests.js';
import { createWebhookRouter } from './webhooks.js';
import { usageStore as defaultUsageStore, type UsageStore } from '../store/index.js';

import type { TelegramBotService } from '../telegram/bot.js';
import type { TelegramSupportBotService } from '../telegram/support-bot.js';
import type { SupportStore } from '../store/support-store.js';
import type { defaultBetterAuth } from '../auth/better-auth.js';
import {
  widgetInstalls as defaultWidgetInstalls,
  type WidgetInstalls,
} from '../store/widget-install-store.js';
import {
  accountTiers as defaultAccountTiers,
  type AccountTiers,
} from '../billing/account-tiers.js';
import { TierUsage, tierEnforced } from '../billing/tier-usage.js';
import { getDiscoverySql, getDiscoveryStores } from '../discovery/runtime.js';
import { allowanceOver, budgetAlertText } from '../billing/build-allowance.js';

/** Зависимости роутеров: подменяются в тестах. */
export interface ApiDeps {
  store: ConversationStore;
  /**
   * «Проверка агента» (builder/auto-check.ts): пауза перед автопрогоном тест-кейсов, мс. Задаёт
   * server.ts; нет — автопроверки нет (тесты приложения не запускают фоновых прогонов).
   */
  autoCheckDelayMs?: number;
  /** Тарифы аккаунтов, назначенные администратором (P3); в тестах — своё хранилище без файла. */
  accountTiers?: AccountTiers;
  /** Оплата подписок (docs/PAYMENTS_CORE.md); в тестах — с поддельным Dodo. */
  payments?: PaymentService;
  /** Служба оплаты этого сервера (server.ts ждёт её письма при остановке процесса). */
  onPaymentService?: (service: PaymentService) => void;
  /** Где установлен виджет бота (P10); в тестах — своё хранилище без файла. */
  widgetInstalls?: WidgetInstalls;
  userStore?: UserStore;
  subscriptionStore?: SubscriptionStore;
  invoiceStore?: InvoiceStore;
  usageStore?: UsageStore;
  botService?: TelegramBotService;
  supportBotService?: TelegramSupportBotService;
  supportStore?: SupportStore;
  apiKeyStore?: ApiKeyStore;
  /** Привязанные аккаунты GitHub (OAuth, токен только на сервере). */
  githubConnectionStore?: GithubConnectionStore;
  /** Запросы к GitHub; в тестах подменяется. */
  githubFetch?: typeof fetch;
  /** Настройки OAuth GitHub; в тестах подменяются. */
  githubSettings?: () => GithubOAuthSettings | null;
  /** Подключения Google Таблиц (этап F); в тестах — в памяти. */
  googleConnectionStore?: GoogleConnectionStore;
  /** PKCE verifier подключения Google (одноразовые записи); в тестах — в памяти. */
  googleVerifierStore?: GoogleVerifierStore;
  /** Запросы к Google (OAuth, Sheets); в тестах подменяется. */
  googleFetch?: typeof fetch;
  /** Вход в почтовый ящик при подключении (тесты); по умолчанию — настоящий IMAP. */
  mailbox?: Pick<Mailbox, 'check'>;
  /** Настройки OAuth Google Таблиц; в тестах подменяются. */
  googleSettings?: () => GoogleOAuthSettings | null;
  /** Настройки Google Picker («Выбрать прежнюю таблицу»); в тестах подменяются. */
  googlePicker?: () => GooglePickerConfig | null;
  /** Другие подключённые внешние сервисы аккаунта для лимита тарифа (CRM, календарь — пока нет). */
  otherExternalServices?: (userId: string) => number;
  /** Доставка заявок в Google Таблицу; в тестах — своя (обход вызывается вручную). */
  googleDelivery?: SheetsDelivery;
  /** Часовой пояс владельца для дат в Google Таблице; в тестах — в памяти. */
  googlePrefsStore?: GooglePrefsStore;
  /** Лист ожидания «Хочу это» (анализ v2, B4); в тестах — своё хранилище без базы. */
  waitlist?: WaitlistStore;
  /** Каналы Telegram владельцев (docs/TELEGRAM_CHANNEL.md); в тестах — в памяти. */
  telegramChannelStore?: TelegramChannelStore;
  /** Подключения шаблонов n8n (docs/N8N_TEMPLATES.md, 3); в тестах — свои. */
  n8nConnections?: {
    store: IntegrationConnectionStore;
    states: NotionStateStore;
    connections: NotionConnections;
    settings?: () => NotionOAuthSettings | null;
    n8nConfigured?: () => boolean;
    fetchImpl?: typeof fetch;
    /** Шаблоны у агентов и доставка заявок (шаг 5b); в тестах — свои. */
    templates?: {
      store: AutomationDeploymentStore;
      service: Deployments;
      delivery: N8nDelivery;
    };
  };
  /** Подключение Google для шаблонов n8n (docs/N8N_GOOGLE_TEMPLATES.md); в тестах — своё. */
  googleTemplates?: {
    states: GoogleTemplatesStateStore;
    connections: GoogleConnections;
    settings?: () => GoogleOAuthSettings | null;
    n8nConfigured?: () => boolean;
    fetchImpl?: typeof fetch;
  };
  /** Подключение amoCRM для шаблона «Заявка → amoCRM» (docs/N8N_AMOCRM.md); в тестах — своё. */
  amocrm?: {
    states: NotionStateStore;
    connections: AmocrmConnections;
    settings?: () => AmocrmOAuthSettings | null;
    n8nConfigured?: () => boolean;
    fetchImpl?: typeof fetch;
    now?: () => number;
  };
  /** Подключение Bitrix24 для сценариев (docs/BITRIX24.md); в тестах — своё. */
  bitrix24?: {
    store: Bitrix24Store;
    enabledFor: (userId: string) => boolean;
    fetchImpl?: typeof fetch;
  };
  /** Запросы к Bot API Telegram для ботов владельцев; в тестах подменяется. */
  telegramChannelFetch?: typeof fetch;
  /** Чаты клиентов в каналах Telegram; в тестах — в памяти. */
  telegramChatStore?: TelegramChatStore;
  /** Адрес сайта для вебхуков ботов владельцев; в тестах подменяется. */
  telegramWebhookBase?: () => string;
  /** Приём сообщений каналов Telegram этого сервера (тесты ждут фоновую обработку). */
  onTelegramRuntime?: (runtime: TelegramChannelRuntime) => void;
  /** Каналы WhatsApp (docs/WHATSAPP_CHANNEL.md); в тестах — в памяти. */
  whatsappChannelStore?: WhatsAppChannelStore;
  /** Чаты клиентов в каналах WhatsApp; в тестах — в памяти. */
  whatsappChatStore?: WhatsAppChatStore;
  /** Запросы к WhatsApp Cloud API; в тестах подменяется. */
  whatsappChannelFetch?: typeof fetch;
  /** Приём сообщений канала WhatsApp (тесты ждут фоновую обработку). */
  onWhatsAppRuntime?: (runtime: WhatsAppChannelRuntime) => void;
  /** Платежи, подписки и возвраты. */
  billingService?: BillingService;
  ai: AiConfig;
  userId: string;
  betterAuth?: typeof defaultBetterAuth;
  /** Шлюз ИИ для чата; в тестах — с явно включённым шаблонным движком. */
  chatGateway?: AIGateway;
  /** Голоса за лучший ответ в сравнении; в тестах — временный файл. */
  compareVoteStore?: CompareVoteStore;
  /** Токены входа, отозванные при выходе; в тестах — временный файл. */
  revokedTokenStore?: RevokedTokenStore;
  /** Отправка писем (коды регистрации и привязки Telegram); в тестах — перехватчик. */
  mailer?: Mailer;
  /** Платформа решений (DISCOVERY_ENABLED); в тестах задаётся явно. */
  discoveryEnabled?: boolean;
  /** Подмена частей анализа задач в тестах (хранилища, время, бюджет). */
  discovery?: Partial<AnalysesRouterDeps>;
  /** Готовый сервис Builder (тесты). */
  builder?: BuilderService;
}

/**
 * Описание контракта API.
 *
 * Список отражает целевой набор эндпоинтов продукта. Реализованные помечены как
 * ready, остальные — как planned: они наполняются на этапах 3-4, при этом пути
 * и форматы ответов остаются неизменными при переходе на реальные сервисы.
 */
export const API_ENDPOINTS = [
  { method: 'GET', path: '/api/health', status: 'ready', description: 'Проверка живости' },
  { method: 'GET', path: '/api/meta', status: 'ready', description: 'Модели и лимиты' },
  {
    method: 'POST',
    path: '/api/chat/completions',
    status: 'ready',
    description: 'Ответ ИИ (SSE)',
  },
  { method: 'GET', path: '/api/conversations', status: 'ready', description: 'Список диалогов' },
  { method: 'POST', path: '/api/conversations', status: 'ready', description: 'Создать диалог' },
  {
    method: 'GET',
    path: '/api/conversations/:id',
    status: 'ready',
    description: 'Диалог с сообщениями',
  },
  {
    method: 'PATCH',
    path: '/api/conversations/:id',
    status: 'ready',
    description: 'Переименовать диалог',
  },
  {
    method: 'DELETE',
    path: '/api/conversations/:id',
    status: 'ready',
    description: 'Удалить диалог',
  },
  {
    method: 'POST',
    path: '/api/auth/signup',
    status: 'ready',
    description: 'Регистрация: отправляет код подтверждения на почту',
  },
  {
    method: 'POST',
    path: '/api/auth/signup/verify',
    status: 'ready',
    description: 'Подтверждение регистрации кодом из письма',
  },
  {
    method: 'POST',
    path: '/api/auth/signup/resend',
    status: 'ready',
    description: 'Повторная отправка кода регистрации',
  },
  {
    method: 'POST',
    path: '/api/auth/login/verify',
    status: 'ready',
    description: 'Подтверждение входа кодом из письма',
  },
  {
    method: 'POST',
    path: '/api/auth/login/resend',
    status: 'ready',
    description: 'Повторная отправка кода входа',
  },
  {
    method: 'POST',
    path: '/api/auth/login',
    status: 'ready',
    description: 'Вход: почта и пароль, затем код из письма',
  },
  {
    method: 'POST',
    path: '/api/auth/password-reset',
    status: 'ready',
    description: 'Забыли пароль: отправляет код сброса на почту',
  },
  {
    method: 'POST',
    path: '/api/auth/password-reset/verify',
    status: 'ready',
    description: 'Код сброса пароля: выдаёт одноразовый токен для нового пароля',
  },
  {
    method: 'POST',
    path: '/api/auth/password-reset/resend',
    status: 'ready',
    description: 'Повторная отправка кода сброса пароля',
  },
  {
    method: 'POST',
    path: '/api/auth/password-reset/complete',
    status: 'ready',
    description: 'Новый пароль: завершает прежние сессии и открывает новую',
  },
  { method: 'GET', path: '/api/auth/me', status: 'ready', description: 'Текущий пользователь' },
  { method: 'GET', path: '/api/plans', status: 'ready', description: 'Каталог тарифов' },
  {
    method: 'GET',
    path: '/api/billing/subscription',
    status: 'ready',
    description: 'Текущая подписка пользователя',
  },
  {
    method: 'POST',
    path: '/api/billing/cancel',
    status: 'ready',
    description: 'Отмена подписки',
  },
  {
    method: 'GET',
    path: '/api/code/capabilities',
    status: 'ready',
    description: 'Ketner Code: лимиты тарифа и возможности',
  },
  {
    method: 'GET',
    path: '/api/code/projects',
    status: 'ready',
    description: 'Ketner Code: проекты пользователя',
  },
  {
    method: 'POST',
    path: '/api/code/projects/:id/run',
    status: 'ready',
    description: 'Ketner Code: запуск агента (SSE)',
  },
  {
    method: 'GET',
    path: '/api/usage/credits',
    status: 'ready',
    description: 'Остаток кредитов, их сроки и цена запроса по моделям тарифа',
  },
  { method: 'GET', path: '/api/keys', status: 'ready', description: 'API-ключи пользователя' },
  {
    method: 'POST',
    path: '/api/keys',
    status: 'ready',
    description: 'Создать API-ключ (секрет виден один раз)',
  },
  { method: 'DELETE', path: '/api/keys/:id', status: 'ready', description: 'Отозвать API-ключ' },
  {
    method: 'GET',
    path: '/api/github/status',
    status: 'ready',
    description: 'Привязанный аккаунт GitHub',
  },
  {
    method: 'GET',
    path: '/api/github/connect-url',
    status: 'ready',
    description: 'Ссылка на подключение GitHub (OAuth)',
  },
  {
    method: 'POST',
    path: '/api/github/confirm',
    status: 'ready',
    description: 'Завершить подключение GitHub',
  },
  {
    method: 'DELETE',
    path: '/api/github/connection',
    status: 'ready',
    description: 'Отключить GitHub',
  },
  {
    method: 'GET',
    path: '/api/github/api/*',
    status: 'ready',
    description: 'Прокси к GitHub REST от имени пользователя',
  },
  {
    method: 'GET',
    path: '/v1/models',
    status: 'ready',
    description: 'Модели для агента (OpenAI-формат, ключ API)',
  },
  {
    method: 'GET',
    path: '/v1/usage',
    status: 'ready',
    description: 'Бюджет и расход по ключу API',
  },
  {
    method: 'POST',
    path: '/v1/chat/completions',
    status: 'ready',
    description: 'Чат с вызовом инструментов (OpenAI-формат, SSE, ключ API)',
  },
] as const;

/**
 * Описание сервиса.
 *
 * Одинаково отдаётся на `GET /api` и на `GET /`: корень API открывают в
 * браузере по ошибке, и там уместнее подсказка, чем 404.
 */
export function describeService() {
  // Карта API в production не публикуется: она только облегчает разведку.
  if (isProduction) {
    return { service: 'ketner-api', version: config.version };
  }
  return {
    service: config.serviceName,
    version: config.version,
    endpoints: API_ENDPOINTS,
  };
}

/**
 * Картинки закрыты (product-switches.ts), но готовые файлы отдаются и удаляются: на них ссылаются
 * ответы помощников Builder (картинка в чате помощника генерируется сервисом напрямую).
 */
function imagesGate(request: Request, response: Response, next: NextFunction): void {
  const ownFile = request.method === 'GET' && /^\/[^/]+\/file\/?$/.test(request.path);
  const remove = request.method === 'DELETE' && /^\/[^/]+\/?$/.test(request.path);
  if (productSwitch('images') || ownFile || remove) {
    next();
    return;
  }
  sendFeatureUnavailable(response, 'images');
}

/**
 * Почта для писем владельцам (заявки, предупреждения об объёме тарифа). server.ts её не передаёт —
 * берётся общая из services/mailer.ts, как у входа по коду (routes/auth.ts). Раньше без явной почты
 * эти письма в production не подключались вовсе.
 */
export function ownerMailer(deps: Pick<ApiDeps, 'mailer'>): Mailer {
  return deps.mailer ?? defaultMailer;
}

export function createApiRouter(deps: ApiDeps): Router {
  const router = Router();
  const activeUserStore = deps.userStore ?? defaultUserStore;
  const activeSubscriptionStore = deps.subscriptionStore ?? defaultSubscriptionStore;
  const activeInvoiceStore = deps.invoiceStore ?? defaultInvoiceStore;
  const activeUsageStore = deps.usageStore ?? defaultUsageStore;
  // Тарифы и счётчик обращений (P3): одно хранилище тарифов на сервер; журнал — из хранилищ платформы.
  const activeAccountTiers = deps.accountTiers ?? defaultAccountTiers;
  const tierUsage = new TierUsage({
    tiers: activeAccountTiers,
    journal: () => (deps.discovery?.stores?.() ?? getDiscoveryStores())?.journal ?? null,
    mail: () => (deps.discovery?.stores?.() ?? getDiscoveryStores())?.mail ?? null,
    publishedBots: async () =>
      (await (deps.discovery?.stores?.() ?? getDiscoveryStores())?.builder?.listPublishedBots()) ??
      [],
  });
  // Бесплатный лимит создания и проверки (P2): один на сервер — Builder, анализы и администратор.
  // Бюджет сервиса прошёл 80% за сутки — сигнал администраторам (раз в сутки) и строка в логе.
  const platformStores = () => (deps.discovery?.stores ?? getDiscoveryStores)();
  const allowance = allowanceOver(platformStores, {
    tierOf: (userId) => activeAccountTiers.tierOf(userId),
    onTrial: (userId) => activeAccountTiers.onTrial(userId),
    onServiceBudgetHigh: async (status) => {
      const text = budgetAlertText(status);
      console.warn(`[allowance] ${text}`);
      await (deps.botService ?? telegramBotService).notifyAdminsText(text);
    },
  });
  const activeWidgetInstalls = deps.widgetInstalls ?? defaultWidgetInstalls;
  // Доставка заявок в Google Таблицу (этап F, шаг 4): одна на сервер — для ботов и для кабинета.
  const activeGoogleStore = deps.googleConnectionStore ?? defaultGoogleConnectionStore;
  const activeGooglePrefs = deps.googlePrefsStore ?? defaultGooglePrefsStore;
  const activeWaitlist = deps.waitlist ?? defaultWaitlistStore;
  const sheetsDelivery =
    deps.googleDelivery ??
    createSheetsDelivery({
      stores: platformStores,
      connections: activeGoogleStore,
      settings: deps.googleSettings ?? googleOAuthSettings,
      siteUrl,
      timeZoneOf: (userId) => activeGooglePrefs.timeZoneOf(userId),
      ownerEmail: (userId) => activeUserStore.findById(userId)?.email ?? null,
      // Тариф снят — запись в таблицу ждёт (заявки сохраняются, уведомления владельцу идут).
      tierActive: (userId) => !tierEnforced() || activeAccountTiers.tierOf(userId) !== null,
      mailer: ownerMailer(deps),
      telegram: {
        canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
        notifyOwner: (userId, text) =>
          (deps.botService ?? telegramBotService).notifyOwner(userId, text),
      },
      ...(deps.googleFetch ? { fetchImpl: deps.googleFetch } : {}),
    });
  // Обход — если Google Таблицы открыты хоть кому-то (переключатель или пилот, шаг 5a).
  if (googleSheetsEnabledForAnyone()) startSheetsSweep(sheetsDelivery, platformStores);
  // Журнал платежей работает с теми же хранилищами, что и роутеры (в тестах — с временными).
  const activeBilling =
    deps.billingService ??
    (activeUserStore === defaultUserStore && activeSubscriptionStore === defaultSubscriptionStore
      ? defaultBillingService
      : new BillingService({
          userStore: activeUserStore,
          subscriptionStore: activeSubscriptionStore,
          usageStore: activeUsageStore,
          ledger: createBillingLedger(),
        }));

  // Письмо «кредиты на исходе» (этап C): после списания, один раз на набор начислений. Пока пакеты
  // не продаются (задача 0b), письмо не отправляется: пополнить баланс нечем.
  const notices = activeBilling.ledger.lowCreditNotices;
  const mailer = ownerMailer(deps);
  if (productSwitch('packs') && mailer.kind !== 'none' && notices) {
    const notifier = new LowCreditsNotifier({
      credits: activeBilling.credits.store,
      notices,
      users: activeUserStore,
      mailer,
      remindersOff: (userId) => activeBilling.ledger.prefs.get(userId)?.reminders === false,
      siteUrl: siteUrl(),
    });
    activeBilling.credits.onCharged = (userId) => notifier.check(userId);
  }

  // Сводка заявок за неделю (builder/weekly-leads.ts): обход раз в час, письма и короткий отчёт в
  // боте Ketner — по понедельникам. Без почты — только бот (вход через Telegram). Только с
  // хранилищами в Postgres: отметка «отправлено» должна пережить перезапуск и второй процесс.
  startWeeklyLeadsSweep(
    {
      store: () => platformStores()?.builder ?? null,
      // Записи агентов — строка «записали» отчёта о пользе (4a).
      bookings: () => platformStores()?.bookings ?? null,
      followups: () => platformStores()?.followups ?? null,
      mail: () => (mailInboxEnabled() ? (platformStores()?.mail ?? null) : null),
      claims: () => platformStores()?.counters ?? null,
      users: activeUserStore,
      optedOut: (userId) => activeBilling.prefsOf(userId).weeklyLeads === false,
      mailer,
      telegram: {
        canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
        notifyOwner: (userId, html) =>
          (deps.botService ?? telegramBotService).notifyOwner(userId, html),
      },
      siteUrl,
      // Бот-канарейка (ops/canary.ts) — служебный: его вопросы без ответа владельцу не нужны.
      skipSolutions: async () => {
        const slug = config.canaryBotSlug?.trim().toLowerCase();
        const canary = slug ? await platformStores()?.builder.getSolutionBySlug(slug) : null;
        return new Set(canary ? [canary.id] : []);
      },
    },
    () => platformStores()?.counters instanceof PostgresCounterStore,
  );
  if (mailer.kind !== 'none') {
    // Письма активации (очередь J, builder/activation-emails.ts): обход раз в час, пока выключатель
    // в /admin не включён — ничего. Тоже только с хранилищами в Postgres.
    startActivationSweep(
      {
        users: activeUserStore,
        solutions: () => platformStores()?.builder ?? null,
        claims: () => platformStores()?.counters ?? null,
        settings: () => activationSwitch.get(),
        optedOut: (userId) => activeBilling.prefsOf(userId).activation === false,
        isAdmin: (user) => user.isAdmin === true,
        mailer,
        siteUrl,
        unsubscribeSecret: config.activationUnsubscribeSecret,
      },
      () => platformStores()?.counters instanceof PostgresCounterStore,
    );
  }

  router.use(
    createAuthMiddleware(
      activeUserStore,
      deps.betterAuth,
      activeSubscriptionStore,
      deps.revokedTokenStore,
      activeBilling.credits,
    ),
  );

  router.get('/', (_request: Request, response: Response) => {
    response.json(describeService());
  });
  router.use(
    createEmailRouter({
      secret: config.activationUnsubscribeSecret,
      users: activeUserStore,
      optOut: (userId) => void activeBilling.setPrefs(userId, { activation: false }),
    }),
  );

  router.use(healthRouter);
  // Оплата (очередь I, docs/PAYMENTS_CORE.md): письма владельцу — с отметками в счётчиках
  // платформы, только когда они в Postgres (отметка переживает перезапуск и второй процесс).
  const paymentMail: PaymentMailDeps = {
    mailer,
    claims: () => {
      const counters = platformStores()?.counters;
      return counters instanceof PostgresCounterStore ? counters : null;
    },
    owner: (userId) => activeUserStore.findById(userId),
    siteUrl,
  };
  if (!deps.payments) {
    startPaymentSweep({ subscriptions: paymentSubscriptions, mail: paymentMail });
  }
  const paymentService =
    deps.payments ??
    createServerPaymentService({
      ownerEmail: (userId) => activeUserStore.findById(userId)?.email ?? null,
      userExists: (userId) => Boolean(activeUserStore.findById(userId)),
      returnUrl: () => `${siteUrl()}/billing/return`,
      alert: (alert) => opsMonitor.payments(alert),
      mail: paymentMail,
    });
  deps.onPaymentService?.(paymentService);
  router.use(createPaymentsRouter({ service: paymentService, tiers: activeAccountTiers }));
  // Пробный период (billing/trials.ts): 7 дней тарифа Start, один раз на аккаунт.
  const { trials } = activeAccountTiers;
  const trialDesk =
    trials &&
    new TrialDesk({
      trials,
      tiers: activeAccountTiers,
      users: activeUserStore,
      onStarted: async (userId, trial) => {
        const email = activeUserStore.findById(userId)?.email ?? userId;
        await (deps.botService ?? telegramBotService).notifyAdminsText(
          `🆕 <b>Начат пробный период</b>\n${escapeHtml(email)} — до ${trial.endsAt.slice(0, 10)}.`,
        );
      },
    });
  if (trialDesk) {
    router.use(createTrialRouter({ desk: trialDesk, sectionsOpen: skillsOpenTo }));
  }
  router.use(createStatusRouter());
  router.use(createMetaRouter());
  router.use(
    '/auth',
    createAuthRouter(activeUserStore, deps.betterAuth, deps.revokedTokenStore, {
      mailer: deps.mailer,
    }),
  );
  router.use(
    createContactRouter({
      notify: (message) =>
        (deps.botService ?? telegramBotService).notifyAdminsAboutContact(message),
    }),
  );
  // Пакеты кредитов не продаются, звёзды не принимаются (задача 0b): кода выставления счетов больше
  // нет, прежние адреса отвечают 503 с понятным сообщением. Статус и подтверждение уже выставленных
  // счетов, вебхуки оплаты и возвраты работают.
  router.post('/billing/telegram-stars/create-invoice', (_request, response) =>
    sendFeatureUnavailable(response, 'stars'),
  );
  for (const [method, path] of [
    ['post', '/billing/crypto/create-invoice'],
    ['post', '/billing/checkout'],
    ['get', '/packs'],
  ] as const) {
    router[method](path, (_request, response) => sendFeatureUnavailable(response, 'packs'));
  }
  router.use(
    createBillingRouter({
      subscriptionStore: activeSubscriptionStore,
      userStore: activeUserStore,
      invoiceStore: activeInvoiceStore,
      billingService: activeBilling,
    }),
  );
  router.use(
    createTelegramRouter({
      subscriptionStore: activeSubscriptionStore,
      userStore: activeUserStore,
      invoiceStore: activeInvoiceStore,
      botService: deps.botService,
      billingService: activeBilling,
      supportBotService: deps.supportBotService,
      supportStore: deps.supportStore,
      mailer: deps.mailer,
    }),
  );
  router.use(
    '/webhooks',
    createWebhookRouter({
      subscriptionStore: activeSubscriptionStore,
      userStore: activeUserStore,
    }),
  );
  // Сметы и заявки на внедрение: админка — раньше общего /admin (у обоих своя проверка прав).
  router.use(
    '/admin/pricing',
    createPricingAdminRouter({
      ...(deps.discovery?.stores ? { stores: deps.discovery.stores } : {}),
    }),
  );
  // Проверка пути платформы ботов: последние исполнения решения (только администратор, только чтение).
  router.use(
    '/admin/platform',
    createPlatformAdminRouter({
      ...(deps.discovery?.stores
        ? { journal: () => deps.discovery?.stores?.()?.journal ?? null }
        : {}),
    }),
  );
  router.use(
    '/requests',
    createRequestsRouter({
      ...(deps.discoveryEnabled !== undefined ? { enabled: deps.discoveryEnabled } : {}),
      ...(deps.discovery?.stores ? { stores: deps.discovery.stores } : {}),
    }),
  );
  // Раздел «Спрос» (лист ожидания «Хочу это») — раньше общего админского роутера.
  router.use(
    '/admin/waitlist',
    createWaitlistAdminRouter({ waitlist: activeWaitlist, userStore: activeUserStore }),
  );
  router.use(
    '/waitlist',
    createWaitlistRouter({
      waitlist: activeWaitlist,
      ...(deps.discovery?.service ? { service: deps.discovery.service } : {}),
      ...(deps.discovery?.stores ? { stores: deps.discovery.stores } : {}),
    }),
  );
  const canaryId = async () => {
    const slug = config.canaryBotSlug?.trim().toLowerCase();
    const canary = slug ? await platformStores()?.builder.getSolutionBySlug(slug) : null;
    return canary?.id ?? null;
  };
  router.use(
    '/admin',
    createAdminRouter({
      canaryId,
      usageStore: activeUsageStore,
      subscriptionStore: activeSubscriptionStore,
      userStore: activeUserStore,
      tierUsage,
      allowance,
      // Воронка D3: по хранилищу решений; канарейка (ops/canary.ts) — не путь нового человека.
      funnel: {
        facts: async (ownerIds) => {
          const builder = platformStores()?.builder;
          if (!builder) return [];
          const canary = await canaryId();
          return builder.funnelFacts(ownerIds, canary ? [canary] : []);
        },
      },
    }),
  );
  // API для разработчиков закрыт (product-switches.ts): новые ключи не выпускаются; список и отзыв — да.
  router.post('/keys', requireFeature('developerApi'));
  router.use(createApiKeysRouter({ apiKeyStore: deps.apiKeyStore ?? defaultApiKeyStore }));
  const activeGithubStore = deps.githubConnectionStore ?? defaultGithubConnectionStore;
  router.use(
    createGithubRouter({
      store: activeGithubStore,
      fetchImpl: deps.githubFetch,
      settings: deps.githubSettings,
    }),
  );
  const n8nDeps = deps.n8nConnections ?? {
    store: defaultIntegrationConnectionStore,
    states: defaultNotionStateStore,
    connections: defaultNotionConnections,
    // Шаблоны у агентов и доставка заявок через n8n (шаг 5b): за тем же закрытием, что подключение.
    templates: {
      store: defaultAutomationDeploymentStore,
      service: defaultN8nDeployments,
      delivery: createN8nDelivery({
        stores: platformStores,
        deployments: defaultAutomationDeploymentStore,
        connections: defaultIntegrationConnectionStore,
        n8n: () => automationEngine(),
        refresh: (connectionId) => defaultNotionConnections.refresh(connectionId),
        google: () => defaultGoogleTemplateConnections,
        amocrm: () => defaultAmocrmConnections,
        timeZoneOf: (userId) => activeGooglePrefs.timeZoneOf(userId),
        siteUrl,
        tierActive: (userId) => !tierEnforced() || activeAccountTiers.tierOf(userId) !== null,
        ownerEmail: (userId) => activeUserStore.findById(userId)?.email ?? null,
        mailer: ownerMailer(deps),
        telegram: {
          canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
          notifyOwner: (userId, text) =>
            (deps.botService ?? telegramBotService).notifyOwner(userId, text),
        },
      }),
    },
  };
  const n8nTemplates = n8nDeps.templates;
  // Обход запусков шаблонов — только когда таблицы 0018 в списке миграций (с согласия владельца).
  if (n8nTemplates && !deps.n8nConnections && n8nSchemaInMigrations()) {
    startN8nDeliverySweep(n8nTemplates.delivery, platformStores);
    // Пары токенов amoCRM старше 30 дней — обновить (refresh-токен живёт 3 месяца).
    if (!deps.amocrm) startAmocrmRefreshSweep(defaultAmocrmConnections);
  }
  // Внешние сервисы аккаунта для места в тарифе: один аккаунт Google — одно место, Таблица и шаблоны
  // на нём — тоже одно (docs/N8N_GOOGLE_TEMPLATES.md, 1.3); Notion — своё место.
  // amoCRM или Bitrix24 — своё место (docs/N8N_AMOCRM.md, 0; docs/BITRIX24.md, 2); считается вместе с
  // Notion во всех разделах.
  const bitrix24 = deps.bitrix24 ?? {
    store: defaultBitrix24Store,
    enabledFor: (userId: string) => bitrix24EnabledFor(userId) && scenariosEnabledFor(userId),
  };
  /** Можно ли подключить CRM: amoCRM для всех ждёт публичной интеграции (docs/N8N_AMOCRM.md, 1). */
  const crmOpen = (userId: string) =>
    amocrmTemplateEnabledFor(userId) || bitrix24.enabledFor(userId);
  const crmServicesOf = (userId: string) =>
    (n8nDeps.store.activeOf(userId, 'amocrm') ? 1 : 0) + (bitrix24.store.activeOf(userId) ? 1 : 0);
  const notionServicesOf = (userId: string) =>
    (n8nDeps.store.activeOf(userId, 'notion') ? 1 : 0) + crmServicesOf(userId);
  const sheetsSubOf = (userId: string) => {
    const connection = activeGoogleStore.get(userId);
    return connection && connection.status !== 'disconnected' ? connection.googleSub : null;
  };
  // Аккаунт Google шаблонов занимает место, только когда на нём включён шаблон Google: без шаблонов
  // он «только для записей» агента-работника (решение владельца 16.12.2026, AGENT_WORKER_V1, 13).
  // Место проверяется при включении первого шаблона Google (routes/google-templates-integration.ts).
  const googleTemplatesInUse = (userId: string) =>
    n8nDeps.templates?.store
      .listOf(userId)
      .some((item) => item.status !== 'removed' && providerOf(item) === 'google') ?? false;
  const templatesAccountOf = (userId: string) => {
    const templates = n8nDeps.store.activeOf(userId, 'google');
    return templates && googleTemplatesInUse(userId) ? templates.accountRef : null;
  };
  const googleAccountsOf = (userId: string) => {
    const subs = new Set<string>();
    const sheets = sheetsSubOf(userId);
    if (sheets) subs.add(sheets);
    const templates = templatesAccountOf(userId);
    if (templates) subs.add(templates);
    return [...subs];
  };
  /** Для Таблицы: всё, кроме её собственного места (шаблоны на том же аккаунте — не в счёт). */
  const besidesSheetsOf = (userId: string) => {
    const sheets = sheetsSubOf(userId);
    const templates = templatesAccountOf(userId);
    return notionServicesOf(userId) + (templates && templates !== sheets ? 1 : 0);
  };
  /** Аккаунт шаблонов уже занимает место: на нём есть шаблон Google или это аккаунт Таблицы. */
  const templatesAccountCounted = (userId: string) => {
    const templates = n8nDeps.store.activeOf(userId, 'google');
    if (!templates) return false;
    return googleTemplatesInUse(userId) || templates.accountRef === sheetsSubOf(userId);
  };
  // Google Таблицы (этап F): выключено переключателем googleSheets — все адреса отвечают 503,
  // заявки в таблицу не пишутся, обход не идёт.
  router.use(
    createGoogleIntegrationRouter({
      store: activeGoogleStore,
      verifiers: deps.googleVerifierStore ?? defaultGoogleVerifierStore,
      fetchImpl: deps.googleFetch,
      settings: deps.googleSettings,
      picker: deps.googlePicker,
      delivery: sheetsDelivery,
      leads: () => platformStores()?.builder ?? null,
      prefs: activeGooglePrefs,
      tiers: {
        enforced: tierEnforced,
        tierOf: (userId) => activeAccountTiers.tierOf(userId),
        otherServices: (userId) =>
          besidesSheetsOf(userId) + (deps.otherExternalServices?.(userId) ?? 0),
      },
    }),
  );
  // Подключение Notion для шаблонов n8n (шаг 5a): закрыто, пока нет переключателя или аккаунта
  // пилота, миграции 0018, настроек Notion и n8n (n8n/switch.ts) — все адреса отвечают 503.
  router.use(
    createN8nIntegrationRouter({
      ...n8nDeps,
      tiers: {
        enforced: tierEnforced,
        tierOf: (userId) => activeAccountTiers.tierOf(userId),
        otherServices: (userId) =>
          googleAccountsOf(userId).length +
          crmServicesOf(userId) +
          (deps.otherExternalServices?.(userId) ?? 0),
      },
    }),
  );
  // Подключение amoCRM и «Заявка → amoCRM» (шаг C2): пилот (n8n/amocrm-switch.ts) и всё, что
  // нужно разделу n8n; иначе 503.
  router.use(
    createAmocrmIntegrationRouter({
      store: n8nDeps.store,
      ...(deps.amocrm ?? {
        states: defaultAmocrmStateStore,
        connections: defaultAmocrmConnections,
      }),
      ...(n8nDeps.templates ? { templates: n8nDeps.templates } : {}),
      otherCrm: (userId) => bitrix24.store.activeOf(userId) !== undefined,
      tiers: {
        enforced: tierEnforced,
        tierOf: (userId) => activeAccountTiers.tierOf(userId),
        servicesUsed: (userId) =>
          notionServicesOf(userId) +
          googleAccountsOf(userId).length +
          (deps.otherExternalServices?.(userId) ?? 0),
      },
    }),
  );
  // Подключение Bitrix24 для сценариев: выключатель `BITRIX24` (bitrix24/switch.ts); иначе 503.
  router.use(
    createBitrix24Router({
      ...bitrix24,
      otherCrm: (userId) => n8nDeps.store.activeOf(userId, 'amocrm') !== undefined,
      tiers: {
        enforced: tierEnforced,
        tierOf: (userId) => activeAccountTiers.tierOf(userId),
        servicesUsed: (userId) =>
          notionServicesOf(userId) +
          googleAccountsOf(userId).length +
          (deps.otherExternalServices?.(userId) ?? 0),
      },
    }),
  );
  // Подключение Google для шаблонов и «Заявка → Google Календарь» (шаг 7b-2): пилот
  // (n8n/google-switch.ts) и всё, что нужно разделу n8n; иначе 503.
  router.use(
    createGoogleTemplatesRouter({
      store: n8nDeps.store,
      ...(deps.googleTemplates ?? {
        states: defaultGoogleTemplatesStateStore,
        connections: defaultGoogleTemplateConnections,
      }),
      ...(n8nDeps.templates ? { templates: n8nDeps.templates } : {}),
      tiers: {
        enforced: tierEnforced,
        tierOf: (userId) => activeAccountTiers.tierOf(userId),
        servicesUsed: (userId) =>
          notionServicesOf(userId) +
          googleAccountsOf(userId).length +
          (deps.otherExternalServices?.(userId) ?? 0),
        templatesAccountCounted,
      },
    }),
  );
  // Чат закрыт (product-switches.ts): диалоги остаются в базе, API отвечает 503.
  router.use('/conversations', requireFeature('chat'));
  router.use(createConversationsRouter(deps.store, deps.userId));
  router.use(
    '/code',
    requireFeature('code'),
    createCodeRouter({
      userId: deps.userId,
      userStore: activeUserStore,
      subscriptionStore: activeSubscriptionStore,
      usageStore: activeUsageStore,
      gateway: deps.chatGateway,
      credits: activeBilling.credits,
      githubTokenOf: (userId) => activeGithubStore.tokenOf(userId),
      fetchImpl: deps.githubFetch,
    }),
  );
  router.use(
    '/usage',
    createUsageRouter({
      usageStore: activeUsageStore,
      userStore: activeUserStore,
      subscriptionStore: activeSubscriptionStore,
      credits: activeBilling.credits,
    }),
  );
  router.use(
    '/images',
    imagesGate,
    createImagesRouter({
      userId: deps.userId,
      userStore: activeUserStore,
      subscriptionStore: activeSubscriptionStore,
      usageStore: activeUsageStore,
      credits: activeBilling.credits,
    }),
  );
  // Сравнение ответов моделей: монтируется раньше /chat, чтобы путь не попал в общий роутер чата.
  router.use(
    '/chat/compare',
    requireFeature('modelCompare'),
    createCompareRouter({
      ...deps,
      votes: deps.compareVoteStore,
      gateway: deps.chatGateway,
      credits: activeBilling.credits,
      subscriptionStore: activeSubscriptionStore,
      userStore: activeUserStore,
      usageStore: activeUsageStore,
    }),
  );
  // Проверка ответа моделью другой компании: тоже раньше общего роутера чата.
  // Анализ задач (платформа решений): за флагом DISCOVERY_ENABLED.
  router.use(
    '/analyses',
    createAnalysesRouter({
      ai: deps.ai,
      accountTiers: activeAccountTiers,
      allowance,
      userStore: activeUserStore,
      subscriptionStore: activeSubscriptionStore,
      usageStore: activeUsageStore,
      credits: activeBilling.credits,
      ...(deps.chatGateway ? { gateway: deps.chatGateway } : {}),
      githubConnected: (userId) => activeGithubStore.tokenOf(userId) !== undefined,
      waitlist: activeWaitlist,
      ...(deps.discoveryEnabled !== undefined ? { enabled: deps.discoveryEnabled } : {}),
      ...deps.discovery,
    }),
  );
  // Каналы клиентов для сообщений агента-работника об итоге решения владельца: создаются ниже.
  const customerChannels: {
    telegram?: TelegramChannelRuntime;
    whatsapp?: WhatsAppChannelRuntime;
    business?: BusinessReplies;
    followups?: BusinessFollowups;
  } = {};
  // Сообщение клиенту не в ответ на его сообщение: итог решения по записи и «Ответить самому».
  const notifyCustomer = async (
    channel: 'telegram' | 'whatsapp' | 'telegram_business',
    solutionId: string,
    visitorId: string,
    text: string,
    options?: { offerContact?: boolean; agent?: boolean; automatic?: boolean; check?: boolean },
  ): Promise<string> => {
    // Личный чат владельца (Telegram Business, `tgb:`) — от имени владельца, без диалога заявки.
    if (channel === 'telegram_business' || visitorId.startsWith('tgb:')) {
      const business = telegramBusinessEnabled() ? customerChannels.business : undefined;
      return business
        ? business.notifyCustomer(solutionId, visitorId, text, {
            agent: options?.agent === true,
            automatic: options?.automatic === true,
            check: options?.check === true,
          })
        : 'no_channel';
    }
    const runtime = channel === 'telegram' ? customerChannels.telegram : customerChannels.whatsapp;
    return runtime ? runtime.notifyCustomer(solutionId, visitorId, text, options) : 'no_channel';
  };
  const ownerNoticeDeps = (
    telegram: (userId: string, text: string) => Promise<void> = (userId, text) =>
      (deps.botService ?? telegramBotService).notifyOwner(userId, text),
  ) => ({
    ownerEmail: (id: string) => activeUserStore.findById(id)?.email ?? null,
    mailer: ownerMailer(deps),
    telegram: {
      canNotify: (id: string) => (deps.botService ?? telegramBotService).canNotifyUser(id),
      notifyOwner: telegram,
    },
  });
  // Один клиент на процесс: предел запросов Altegio — на адрес сервера, общий для всех владельцев.
  const altegio = createAltegioClient({ queue: createRequestQueue() });
  const onRejected = (connection: BookingConnection) => {
    void sendOwnerNotice(
      ownerNoticeDeps(),
      connection.userId,
      `[booking] уведомление владельцу ${connection.userId} (booking_key_rejected)`,
      workerNoticeText('booking_key_rejected', `${siteUrl()}/solutions/${connection.solutionId}`),
    ).catch(() => console.error('[booking] уведомление о ключе Altegio не отправлено'));
  };
  let bookingVisits: Visits | null = null;
  let bookingCatalog: BookingCatalog | null = null;
  const agentVisits = () => {
    const stores = platformStores();
    if (stores?.bookingConnections && stores.visits) {
      bookingVisits ??= createVisits({
        client: altegio,
        connections: stores.bookingConnections,
        store: stores.visits,
        onRejected,
      });
    }
    return bookingVisits;
  };
  const agentCatalog = () => {
    const connections = platformStores()?.bookingConnections;
    if (connections) {
      bookingCatalog ??= createBookingCatalog({ client: altegio, connections, onRejected });
    }
    return bookingCatalog;
  };
  let conversations: ScenarioConversations | null = null;
  let events: BusinessEvents | null = null;
  let reviews: Reviews | null = null;
  let learn: ((edit: OwnerEdit) => Promise<void>) | null = null;
  /** Разговор удалён: чат клиента в канале больше ни к чему не привязан. */
  const forgetChats = async (conversationId: string) => {
    await (deps.telegramChatStore ?? defaultTelegramChatStore).forgetConversation(conversationId);
    await (deps.whatsappChatStore ?? defaultWhatsAppChatStore).forgetConversation(conversationId);
    await platformStores()?.businessChats?.forgetConversation(conversationId);
  };
  // Builder (этап 6): помощники и боты для клиентов — после входа, за тем же флагом. Один runtime
  // на оба роутера: кабинет владельца (/solutions) и публичная страница бота (/b).
  const builderRuntime = createBuilderRuntime({
    ai: deps.ai,
    // Агент-работник (docs/AGENT_WORKER_V1.md): Календарь — подключение Google шаблонов.
    worker: {
      connections: n8nDeps.store,
      google: () => deps.googleTemplates?.connections ?? defaultGoogleTemplateConnections,
      timeZoneOf: (userId) => activeGooglePrefs.timeZoneOf(userId),
      // Доступ к новым записям: тариф, в который входит запись (Start, Growth) — worker-switch.ts.
      tierOf: (userId) => activeAccountTiers.tierOf(userId),
      notify: async (userId, notice) => {
        await sendOwnerNotice(
          ownerNoticeDeps(),
          userId,
          `[booking] уведомление владельцу ${userId} (${notice})`,
          workerNoticeText(notice, `${siteUrl()}/solutions`),
        );
      },
      // «Ждёт владельца» (6.1): письмо со ссылкой на «Записи», в Telegram — кнопки решения.
      notifyDecision: async (userId, request) => {
        await sendOwnerNotice(
          ownerNoticeDeps((id, text) =>
            (deps.botService ?? telegramBotService).notifyOwnerDecision(
              id,
              text,
              request.bookingId,
            ),
          ),
          userId,
          `[booking] решение владельцу ${userId} (${request.change})`,
          decisionRequestText(request, `${siteUrl()}/solutions/${request.solutionId}#bookings`),
        );
      },
      visits: agentVisits,
      bookingCatalog: agentCatalog,
      bookingSystemOpen: (userId) => bookingSystemsEnabledFor(userId),
      onBooked: async (booking) => events?.booked(booking),
      onMissed: async (booking) => events?.missed(booking),
      // Таблица цен (5.4): токен подключения Google Таблицы (`drive.file`, только выбранные файлы).
      catalogToken: (userId) => sheetsDelivery.pickerToken(userId),
      // Тексты о записи пишет Ketner, а не владелец: первый в личном чате — с подписью ИИ.
      customers: (channel, solutionId, visitorId, text, options) =>
        notifyCustomer(channel, solutionId, visitorId, text, { ...options, agent: true }),
      ownerSends: (userId, request) =>
        (deps.botService ?? telegramBotService).notifyOwnerSends(
          userId,
          ownerSendsText(request),
          conversationLink(siteUrl(), request.solutionId, request.conversationId),
        ),
    },
    reviews: { answer: async (input) => (await reviews?.answer(input)) ?? null },
    // «Ответить самому» (docs/OWNER_TAKEOVER.md): ответ владельца — в канал клиента.
    customers: notifyCustomer,
    followups: () => customerChannels.followups ?? null,
    ...(deps.autoCheckDelayMs !== undefined ? { autoCheckDelayMs: deps.autoCheckDelayMs } : {}),
    accountTiers: activeAccountTiers,
    userStore: activeUserStore,
    subscriptionStore: activeSubscriptionStore,
    usageStore: activeUsageStore,
    credits: activeBilling.credits,
    ...(deps.chatGateway ? { gateway: deps.chatGateway } : {}),
    ...(deps.discovery?.stores ? { stores: deps.discovery.stores } : {}),
    ...(deps.builder ? { service: deps.builder } : {}),
    mailer: ownerMailer(deps),
    // Сценарии подключаются ниже: им нужен шлюз этого же набора сервисов.
    scenarios: {
      before: async (input) => conversations?.before(input) ?? [],
      after: async (input) => conversations?.after(input),
      lead: async (lead) => conversations?.lead(lead),
    },
    learn: async (edit) => learn?.(edit),
    onLetter: async (letter, triage) => events?.letter(letter, triage),
    // Заявка: Google Таблица и шаблоны n8n — независимо, в фоне; каждый сам пишет сбои в лог.
    onLeadCreated: async (lead) => {
      await Promise.allSettled([
        sheetsDelivery.onLeadCreated(lead),
        n8nTemplates?.delivery.onLeadCreated(lead),
      ]);
    },
    // Агент удалён: шаблоны n8n у него снимаются (в базе — каскад и очередь очистки 0018).
    onSolutionDeleted: async (userId, solutionId) => {
      await n8nTemplates?.service.forgetSolution(userId, solutionId);
    },
    onConversationDeleted: forgetChats,
    // Схема бота: Google Таблица подключена, требует действия или на паузе из-за тарифа.
    googleSheetState: (userId) => {
      const connection = activeGoogleStore.get(userId);
      if (!connection || connection.status === 'disconnected') return 'not_connected';
      if (connection.status !== 'connected') return connection.status;
      if (tierEnforced() && activeAccountTiers.tierOf(userId) === null) return 'tier_inactive';
      return connection.spreadsheetId ? 'connected' : 'sheet_missing';
    },
    ownerTelegram: {
      canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
      notifyOwner: (userId, text) =>
        (deps.botService ?? telegramBotService).notifyOwner(userId, text),
      notifyDraft: (userId, html, draftId, link) =>
        (deps.botService ?? telegramBotService).notifyDraft(userId, html, draftId, link),
      closeDraft: (chatId, messageId, html, link) =>
        (deps.botService ?? telegramBotService).closeDraft(chatId, messageId, html, link),
      notifyTakeover: (userId, html, link) =>
        (deps.botService ?? telegramBotService).notifyTakeover(userId, html, link),
    },
  });
  const followupDecisions = () =>
    telegramBusinessEnabled() && telegramBusinessFollowupsEnabled()
      ? (customerChannels.followups ?? null)
      : null;
  router.use(
    '/solutions',
    createSolutionsRouter({
      ai: deps.ai,
      accountTiers: activeAccountTiers,
      allowance,
      tierUsage,
      widgetInstalls: activeWidgetInstalls,
      userStore: activeUserStore,
      subscriptionStore: activeSubscriptionStore,
      usageStore: activeUsageStore,
      credits: activeBilling.credits,
      ...(deps.chatGateway ? { gateway: deps.chatGateway } : {}),
      ...(deps.discoveryEnabled !== undefined ? { enabled: deps.discoveryEnabled } : {}),
      ...(deps.discovery?.stores ? { stores: deps.discovery.stores } : {}),
      runtime: builderRuntime,
      followupDecisions,
    }),
  );
  const mailDigestHour = (userId: string) => {
    const hour = activeBilling.prefsOf(userId).mailDigestHour;
    return hour === undefined ? DIGEST_HOUR : hour;
  };
  // Почта владельцев (docs/PRODUCT_V2.md, 2.5): разбор очереди — за MAIL_INBOX_ENABLED.
  if (mailInboxEnabled()) startMailWorker(builderRuntime.mail);
  router.use(
    createMailAccountsRouter({
      enabledFor: mailInboxEnabledFor,
      store: () => platformStores()?.mail ?? null,
      solutions: () => platformStores()?.builder ?? null,
      mailbox: deps.mailbox ?? new ImapMailbox({ timeoutMs: 20_000 }),
      hasTier: (userId) => !tierEnforced() || activeAccountTiers.tierOf(userId) !== null,
      styles: mailStyleStore,
      digest: {
        of: (userId) => ({
          hour: mailDigestHour(userId),
          timeZone: activeGooglePrefs.timeZoneOf(userId) ?? DIGEST_TIME_ZONE,
          telegram: (deps.botService ?? telegramBotService).canNotifyUser(userId),
        }),
        setHour: (userId, hour) => void activeBilling.setPrefs(userId, { mailDigestHour: hour }),
        rememberTimeZone: (userId, timeZone) =>
          void activeGooglePrefs.rememberTimeZone(userId, timeZone),
      },
    }),
  );
  // Сценарии (docs/CORE_V3.md) — за SCENARIOS, по умолчанию выключено.
  const scenarioNotice: OwnerNoticeDeps = {
    ownerEmail: (userId) => activeUserStore.findById(userId)?.email ?? null,
    mailer: ownerMailer(deps),
    telegram: {
      canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
      notifyOwner: (userId, html) =>
        (deps.botService ?? telegramBotService).notifyOwner(userId, html),
    },
  };
  const leadChatUrl = (userId: string, agentId: string): string | null => {
    const channel = (deps.telegramChannelStore ?? defaultTelegramChannelStore).forSolution(agentId);
    return channel?.userId === userId &&
      channel.status === 'connected' &&
      telegramChannelEnabledFor(userId)
      ? `https://t.me/${channel.username}?start=${SITE_LEAD_START}`
      : null;
  };
  const inboxOf = async (userId: string) => {
    const stores = platformStores();
    if (!stores) return null;
    return buildInbox(userId, {
      store: stores.builder,
      bookings: stores.bookings ?? null,
      followups: followupDecisions() ? (stores.followups ?? null) : null,
      mail: mailInboxEnabledFor(userId) ? (stores.mail ?? null) : null,
      now: new Date(),
    });
  };
  const customerLanguage = async (userId: string, agentId: string) =>
    (await builderRuntime.worker()?.customerLanguage(userId, agentId)) ?? 'ru';
  const customerMessages = {
    conversation: async (agentId: string, id: string) =>
      (await platformStores()?.builder.getConversation(agentId, id)) ?? null,
    reach: async (booking: Booking) =>
      (await builderRuntime.worker()?.canWrite(booking)) ?? 'no_channel',
    write: async (booking: Booking, text: string) =>
      (await builderRuntime.worker()?.writeCustomer(booking, text)) ?? 'no_channel',
  };
  /** Доступ к CRM владельца: у сценариев и «Продаж» он один. */
  const crmAccess = {
    bitrix24,
    amocrm: {
      access: async (userId: string, renew?: boolean) =>
        amocrmTemplateEnabledFor(userId)
          ? (deps.amocrm?.connections ?? defaultAmocrmConnections).direct(userId, renew)
          : 'disconnected',
      ...(deps.amocrm?.fetchImpl ? { fetchImpl: deps.amocrm.fetchImpl } : {}),
    } satisfies DealDeps,
  };
  const scenarios = createScenarioRuntime({
    store: () => platformStores()?.scenarios ?? null,
    enabled: () => scenariosMode() !== 'off',
    sheets: sheetsDelivery,
    notice: scenarioNotice,
    crm: crmAccess,
    reply: {
      composeReply: replyComposer({
        gateway: builderRuntime.gateway,
        callerOf: builderRuntime.caller,
        solutions: () => platformStores()?.builder ?? null,
        facts: factReader(() => platformStores()?.facts ?? null),
      }),
      sendWithLinks: (userId, html, buttons) =>
        (deps.botService ?? telegramBotService).notifyWithLinks(userId, html, buttons),
    },
    visitMessages: {
      booking: async (agentId, id) => (await platformStores()?.bookings?.get(agentId, id)) ?? null,
      ...customerMessages,
    },
    read: stepReader({ gateway: builderRuntime.gateway, callerOf: builderRuntime.caller }),
    askInTelegram: (userId, html, actionId) =>
      (deps.botService ?? telegramBotService).notifyScenarioDecision(userId, html, actionId),
    siteUrl,
    leadChat: (userId, agentId) => leadChatUrl(userId, agentId) !== null,
    schedule: () => schedule,
    visits: () => visits,
    marks: () => marks,
    ...(deps.googleFetch ? { fetchImpl: deps.googleFetch } : {}),
  });
  const actionLimitOf = (userId: string) =>
    monthlyActionLimit(activeAccountTiers.tierOf(userId), { enforced: tierEnforced() });
  const scenarioAllowed = actionAllowance({
    store: scenarios.store,
    limitOf: actionLimitOf,
    claims: () => platformStores()?.counters ?? null,
    tellOwner: scenarios.tellOwner,
  });
  const schedule = new ScenarioSchedule({
    store: scenarios.store,
    runner: scenarios.runner,
    enabledFor: scenariosEnabledFor,
    allowed: scenarioAllowed,
    timeZoneOf: (userId, agentId) =>
      ownerTimeZone(
        {
          timeZoneOf: (id) => activeGooglePrefs.timeZoneOf(id),
          solutions: () => platformStores()?.builder ?? null,
        },
        userId,
        agentId,
      ),
    counts: dayCounts({
      solutions: () => platformStores()?.builder ?? null,
      bookings: () => platformStores()?.bookings ?? null,
      scenarios: scenarios.store,
      inbox: inboxOf,
    }),
  });
  const visits = new BusinessEvents({
    store: scenarios.store,
    runner: scenarios.runner,
    enabledFor: scenariosEnabledFor,
    allowed: scenarioAllowed,
    timeZoneOf: async (userId, agentId) =>
      bookingTimeZone(await platformStores()?.builder.getSolution(userId, agentId)),
    languageOf: customerLanguage,
  });
  events = visits;
  const noShows = new VisitMessages({
    topic: NO_SHOW,
    bookings: () => platformStores()?.bookings ?? null,
    ...customerMessages,
    journal: scenarios.store,
    languageOf: customerLanguage,
    timeZoneOf: async (userId, agentId) =>
      bookingTimeZone(await platformStores()?.builder.getSolution(userId, agentId)),
    allowed: scenarioAllowed,
    tell: (userId, message) =>
      (deps.botService ?? telegramBotService).sendOwnerQuestion(userId, message),
  });
  // «Как всё прошло?» после визита (docs/SKILLS_V4.md, 2.5).
  // Умения — на любом тарифе, без него воронка и учёт с пределами (docs/SKILLS_V4.md, раздел 10).
  const skillsPlan = new SkillsPlan({
    tierOf: (userId) => activeAccountTiers.tierOf(userId),
    deals: () => platformStores()?.deals ?? null,
    ledger: () => platformStores()?.ledger ?? null,
    claims: () => platformStores()?.counters ?? null,
    tellOwner: scenarios.tellOwner,
    trialAvailable: (userId) => trialDesk?.available(userId) ?? false,
  });
  if (trials) {
    startTrialReminders({
      trials: () => trials.all(),
      paidTierOf: (userId) => activeAccountTiers.paidTierOf(userId),
      tellOwner: scenarios.tellOwner,
      claims: () => platformStores()?.counters ?? null,
      siteUrl,
    });
  }
  const onPlan = (userId: string) => skillsEnabledFor(userId) && skillsPlan.full(userId);
  const { dealRoom, ledgerRoom } = skillsPlan;
  const visitReviews = (reviews = new Reviews({
    enabledFor: onPlan,
    store: () => platformStores()?.reviews ?? null,
    bookings: () => platformStores()?.bookings ?? null,
    ...customerMessages,
    journal: scenarios.store,
    languageOf: customerLanguage,
    timeZoneOf: async (userId, agentId) =>
      bookingTimeZone(await platformStores()?.builder.getSolution(userId, agentId)),
    allowed: scenarioAllowed,
    tell: (userId, message) =>
      (deps.botService ?? telegramBotService).sendOwnerQuestion(userId, message),
    link: (path) => siteLink(siteUrl(), path),
  }));
  const marks = new VisitMarks({
    askHow: (userId) => (visitReviews.open(userId) ? REVIEW_BUTTON : null),
    enabledFor: scenariosEnabledFor,
    bookings: () => platformStores()?.bookings ?? null,
    mark: async (userId, id, outcome) =>
      (await builderRuntime.worker()?.markVisit(userId, null, id, outcome)) ?? null,
    timeZoneOf: async (userId, agentId) =>
      bookingTimeZone(await platformStores()?.builder.getSolution(userId, agentId)),
    claims: () => platformStores()?.counters ?? null,
    canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
    send: (userId, message) =>
      (deps.botService ?? telegramBotService).sendOwnerQuestion(userId, message),
  });
  startScenarioSweep(scenarios);
  // Воронка продаж (docs/SKILLS_V4.md, 2.1): заявки, разговоры и записи — по этапам, без модели.
  const deals = new DealSync({
    store: () => platformStores()?.deals ?? null,
    customers: () => platformStores()?.customers ?? null,
    enabledFor: skillsEnabledFor,
    plan: skillsPlan,
  });
  /** Чем занимается агент — словами владельца, и его язык. */
  const agentPurpose = async (userId: string, agentId: string) => {
    const builder = platformStores()?.builder;
    const agent = await builder?.getSolution(userId, agentId);
    if (!builder || !agent) return null;
    const number = agent.activeVersion ?? agent.currentVersion;
    const config = (await builder.getVersion(userId, agentId, number))?.config;
    return {
      purpose: config && !isToolConfig(config) ? config.purpose : agent.name,
      language: await customerLanguage(userId, agentId),
    };
  };
  // Чего код не видит — читает дешёвая модель, когда разговор затих.
  const dealReading = new DealReading({
    store: () => platformStores()?.deals ?? null,
    claims: () => platformStores()?.counters ?? null,
    gateway: builderRuntime.gateway,
    callerOf: builderRuntime.caller,
    enabledFor: skillsEnabledFor,
    dealRoom,
    agentOf: agentPurpose,
    timeZoneOf: async (userId, agentId) =>
      bookingTimeZone(await platformStores()?.builder.getSolution(userId, agentId)),
  });
  const calendarOf = async (userId: string) => {
    const agents = (await platformStores()?.builder.listSolutions(userId)) ?? [];
    return businessCalendar(agents, activeGooglePrefs.timeZoneOf(userId));
  };
  // «Кому написать сегодня» (docs/SKILLS_V4.md, 2.2): утром — владельцу, клиенту — по кнопке.
  const salesSummary = new SalesSummary({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.deals ?? null,
    timeZoneOf: async (userId) => (await calendarOf(userId)).timeZone,
    link: (path) => siteLink(siteUrl(), path),
  });
  const nudges: Nudges = new Nudges({
    weekly: (userId) => salesSummary.weekly(userId),
    enabledFor: onPlan,
    deals: () => platformStores()?.deals ?? null,
    nudges: () => platformStores()?.nudges ?? null,
    winback: () => platformStores()?.winback ?? null,
    journal: scenarios.store,
    solutions: () => platformStores()?.builder ?? null,
    gateway: builderRuntime.gateway,
    callerOf: builderRuntime.caller,
    agentOf: async (userId, agentId) => {
      const agent = await agentPurpose(userId, agentId);
      if (!agent) return null;
      const facts = (await platformStores()?.facts?.active(userId, agentId)) ?? [];
      return { ...agent, rules: facts.map(({ text }) => text) };
    },
    calendarOf,
    customers: notifyCustomer,
    debts: () => debtCommands,
    allowed: scenarioAllowed,
    canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
    send: (userId, message) =>
      (deps.botService ?? telegramBotService).sendOwnerQuestion(userId, message),
    link: (path) => siteLink(siteUrl(), path),
  });
  // «Кто мне должен?» (docs/SKILLS_V4.md, 3.3).
  const debtCommands: DebtCommands = new DebtCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.debts ?? null,
    ledger: () => platformStores()?.ledger ?? null,
    deals: () => platformStores()?.deals ?? null,
    nudges: () => nudges,
    link: (path) => siteLink(siteUrl(), path),
    ledgerRoom,
  });
  // Те же сделки — в amoCRM или Bitrix24 владельца, если он это включил.
  const dealCrm = {
    store: () => platformStores()?.dealCrm ?? null,
    link: (userId: string) => crmLink(crmAccess, userId),
    templateOn: (userId: string) =>
      n8nDeps.templates?.store
        .listOf(userId)
        .some(
          (item) =>
            providerOf(item) === 'amocrm' && item.status !== 'removed' && item.status !== 'pending',
        ) ?? false,
  };
  const crmSync = new CrmSync({
    ...dealCrm,
    enabledFor: skillsEnabledFor,
    deals: () => platformStores()?.deals ?? null,
    allowed: scenarioAllowed,
  });
  const zoneOf = async (userId: string) => (await calendarOf(userId)).timeZone;
  const sheetExport = new SheetExport({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.exports ?? null,
    deals: () => platformStores()?.deals ?? null,
    ledger: () => platformStores()?.ledger ?? null,
    stock: () => platformStores()?.stock ?? null,
    sheets: sheetsDelivery,
    connection: (userId) => activeGoogleStore.get(userId),
    ...(deps.googleFetch ? { fetchImpl: deps.googleFetch } : {}),
    timeZoneOf: zoneOf,
  });
  // КП (docs/SKILLS_V4.md, 4.2): цены — из услуг записи, таблицы цен и знаний агента.
  const offerCommands = new OfferCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.outgoing ?? null,
    deals: () => platformStores()?.deals ?? null,
    factsOf: businessFacts({
      builder: () => platformStores()?.builder ?? null,
      facts: () => platformStores()?.facts ?? null,
      catalog: () => builderRuntime.worker()?.catalog ?? null,
    }),
    gateway: builderRuntime.gateway,
    callerOf: builderRuntime.caller,
    url: (path) => `${siteUrl()}${path}`,
  });
  // Документ по ссылке клиента: без входа, право — секрет в адресе.
  router.use(
    createSharedDocumentsRouter({
      store: () => platformStores()?.outgoing ?? null,
      enabledFor: skillsEnabledFor,
      onViewed: async (offer) => {
        const bot = deps.botService ?? telegramBotService;
        if (!bot.canNotifyUser(offer.userId)) return;
        await bot.sendOwnerQuestion(offer.userId, offerCommands.opened(offer));
      },
    }),
  );
  const fileCommands = new FileCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.files ?? null,
    gateway: builderRuntime.gateway,
    callerOf: builderRuntime.caller,
    link: (path) => siteLink(siteUrl(), path),
  });
  const paperCommands = new PaperCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.papers ?? null,
    ledger: () => platformStores()?.ledger ?? null,
    deals: () => platformStores()?.deals ?? null,
    gateway: builderRuntime.gateway,
    callerOf: builderRuntime.caller,
  });
  const paperReminders = new PaperReminders({
    store: () => platformStores()?.papers ?? null,
    papers: paperCommands,
    canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
    send: (userId, message) =>
      (deps.botService ?? telegramBotService).sendOwnerQuestion(userId, message),
    timeZoneOf: zoneOf,
  });
  startSkillsSweep({
    sweep: async () => {
      void sheetExport.sweep().catch(() => console.error('[skills] обход таблиц упал'));
      void staffCommands.sweep().catch(() => console.error('[skills] обход поручений упал'));
      void paperReminders.sweep().catch(() => console.error('[skills] обход сроков упал'));
      // Своим ходом: CRM, которая долго отвечает, не задерживает воронку.
      void crmSync.sweep().catch(() => console.error('[skills] обход CRM упал'));
      await deals.sweep();
      await dealReading.sweep();
      await nudges.sweep();
    },
  });
  conversations = new ScenarioConversations({
    store: scenarios.store,
    runner: scenarios.runner,
    enabledFor: scenariosEnabledFor,
    allowed: scenarioAllowed,
    gateway: builderRuntime.gateway,
    callerOf: builderRuntime.caller,
  });
  (deps.botService ?? telegramBotService).attachScenarioDecisions(scenarios);
  // Правки владельца → «Запомнить?» (docs/CORE_V3.md, раздел 4).
  learn = learnFromEdits({
    store: () => platformStores()?.facts ?? null,
    solutions: () => platformStores()?.builder ?? null,
    enabledFor: (userId) => scenariosEnabledFor(userId),
    gateway: builderRuntime.gateway,
    callerOf: builderRuntime.caller,
    notify: async (userId, notice) => {
      const bot = deps.botService ?? telegramBotService;
      if (!bot.canNotifyUser(userId)) return;
      const links = proposalLinks(siteUrl(), notice);
      await bot.notifyFactProposal(userId, proposalHtml(notice), notice.fact.id, links);
    },
  });
  (deps.botService ?? telegramBotService).attachFactDecisions({
    decide: (userId, factId, remember) =>
      decideProposal(platformStores()?.facts ?? null, userId, factId, remember),
  });
  const forms: FormRoutesDeps = {
    hooks: () => platformStores()?.formHooks ?? null,
    enabledFor: (userId) => scenariosEnabledFor(userId),
    agentExists: async (userId, agentId) =>
      Boolean(await platformStores()?.builder.getSolution(userId, agentId)),
    siteUrl,
    continueUrl: leadChatUrl,
    intake: new FormIntake({
      hooks: () => platformStores()?.formHooks ?? null,
      store: () => platformStores()?.scenarios ?? null,
      claims: () => platformStores()?.counters ?? null,
      kick: async (runId) => scenarios.runner()?.kick(runId),
      tellOwner: scenarios.tellOwner,
      allowed: scenarioAllowed,
      submitted: (input) => deals.form(input),
    }),
  };
  const saved: SavedScenariosDeps = {
    runtime: scenarios,
    agentExists: forms.agentExists,
    connected: {
      customer_chat: async (userId, agentId) => {
        const agent = await platformStores()?.builder.getSolution(userId, agentId);
        return agent?.type === 'customer_bot' && agent.status === 'active';
      },
      site_form: async (userId, agentId) =>
        ((await forms.hooks()?.list(userId)) ?? []).some(
          (hook) => hook.agentId === agentId && hook.status === 'connected',
        ),
      google_sheet: (userId) =>
        sheetsDelivery.available(userId) && activeGoogleStore.get(userId)?.status === 'connected',
      mailbox: async (userId, agentId) =>
        ((await platformStores()?.mail?.accountsOf(userId)) ?? []).some(
          ({ status, solutionId }) =>
            status === 'connected' && (solutionId === null || solutionId === agentId),
        ),
      booking: async (userId, agentId) => {
        const agent = await platformStores()?.builder.getSolution(userId, agentId);
        return (
          agent?.status === 'active' && readWorkerSettings(agent.bot?.worker)?.enabled === true
        );
      },
      crm: (userId) =>
        n8nDeps.store.activeOf(userId, 'amocrm')?.status === 'connected' ||
        bitrix24.store.activeOf(userId)?.status === 'connected',
      owner_notice: (userId) =>
        scenarioNotice.telegram!.canNotify(userId) ||
        (scenarioNotice.mailer?.kind !== 'none' && scenarioNotice.ownerEmail(userId) !== null),
    },
    openTo: (userId, connection) =>
      connection === 'crm'
        ? crmOpen(userId)
        : connection !== 'mailbox' || mailInboxEnabledFor(userId),
    actionLimitOf,
    limitOf: (userId) =>
      activeScenarioLimit(activeAccountTiers.tierOf(userId), { enforced: tierEnforced() }),
  };
  const dealCommands = new DealCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.deals ?? null,
    link: (path) => siteLink(siteUrl(), path),
    income: (deal) => debtCommands.incomeButtons(deal),
    dealRoom,
  });
  const ledgerCommands = new LedgerCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.ledger ?? null,
    deals: () => platformStores()?.deals ?? null,
    link: (path) => siteLink(siteUrl(), path),
    ledgerRoom,
  });
  const customerCommands = new CustomerCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.customers ?? null,
    debts: async (userId) => debtCommands.all(userId, dayOf(Date.now(), await zoneOf(userId))),
    link: (path) => siteLink(siteUrl(), path),
  });
  const stockCommands = new StockCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.stock ?? null,
  });
  // Поручения сотрудникам (docs/SKILLS_V4.md, раздел 5): сами они пишут тому же боту.
  const staffBot = deps.botService ?? telegramBotService;
  const staffCommands: StaffCommands = new StaffCommands({
    enabledFor: skillsEnabledFor,
    store: () => platformStores()?.staff ?? null,
    timeZoneOf: zoneOf,
    botUsername: () => staffBot.botUsername,
    businessName: async (userId) =>
      (await platformStores()?.outgoing?.business(userId))?.name ?? null,
    canNotify: (userId) => staffBot.canNotifyUser(userId),
    tell: (userId, message) => staffBot.sendOwnerQuestion(userId, message),
    send: (chatId, message) => staffBot.sendToStaff(chatId, message),
    link: (path) => siteLink(siteUrl(), path),
  });
  staffBot.attachStaff(staffCommands);
  // Поручения владельца в боте Ketner (docs/CORE_V3.md, раздел 5).
  (deps.botService ?? telegramBotService).attachOwnerCommands(
    new OwnerCommands({
      enabledFor: (userId) => scenariosEnabledFor(userId),
      gateway: builderRuntime.gateway,
      callerOf: builderRuntime.caller,
      solutions: () => platformStores()?.builder ?? null,
      bookings: () => platformStores()?.bookings ?? null,
      scenarios: () => scenarios.store(),
      facts: () => platformStores()?.facts ?? null,
      enable: (userId, { id, version, activeVersion, currentVersion }) =>
        enableScenario(saved, scenarios.store()!, userId, id, {
          expected: version,
          number: activeVersion ?? currentVersion,
        }),
      inbox: inboxOf,
      visits: () => marks,
      noShows: () => noShows,
      deals: () => dealCommands,
      ledger: () => ledgerCommands,
      papers: () => paperCommands,
      offers: () => offerCommands,
      files: () => fileCommands,
      debts: () => debtCommands,
      customers: () => customerCommands,
      reviews: () => visitReviews,
      sales: () => salesSummary,
      fullPlan: skillsPlan.full,
      trialAvailable: (userId) => trialDesk?.available(userId) ?? false,
      stock: () => stockCommands,
      staff: () => staffCommands,
      nudges: () => nudges,
      speech: createSpeech({ usage: activeUsageStore }),
      saveBooking: async (userId, agentId, body) =>
        (await builderRuntime.worker()?.save(userId, agentId, body, 'ru')) ?? {
          ok: false,
          message: 'Запись сейчас недоступна.',
        },
      discount: {
        open: skillsEnabledFor,
        save: async (userId, agentId, discount) => {
          const caller = builderRuntime.caller(userId);
          const bots = builderRuntime.bots();
          if (!caller || !bots) return { ok: false, message: 'Настройки сейчас недоступны.' };
          return bots.updateSettings({ ...caller, language: 'ru' }, agentId, { discount });
        },
      },
      timeZoneOf: (userId) => activeGooglePrefs.timeZoneOf(userId),
      siteUrl,
    }),
  );
  router.use(createFormIntakeRouter(forms));
  router.use(
    createAgentFactsRouter({
      facts: () => platformStores()?.facts ?? null,
      solutions: () => platformStores()?.builder ?? null,
      enabledFor: (userId) => scenariosEnabledFor(userId),
    }),
  );
  // Запись в систему бизнеса: выключатель `BOOKING_SYSTEMS` и тот же тариф, что у записи клиентов.
  router.use(
    createBookingSystemsRouter({
      store: () => platformStores()?.bookingConnections ?? null,
      solutions: () => platformStores()?.builder ?? null,
      client: altegio,
      access: (userId) =>
        bookingSystemsEnabledFor(userId)
          ? agentWorkerAccess(userId, (id) => activeAccountTiers.tierOf(id))
          : 'off',
    }),
  );
  router.use(createSkillsPlanRouter({ plan: skillsPlan, enabledFor: skillsEnabledFor }));
  /** «Стереть данные клиента»: разговор удаляется так же, как кнопкой в кабинете агента. */
  const customerErase = () => {
    const sql = getDiscoverySql();
    const builder = platformStores()?.builder;
    if (!sql || !builder) return null;
    return new CustomerErase({
      sql,
      dropConversation: async (userId, agentId, conversationId) => {
        if (await builder.deleteConversation(userId, agentId, conversationId)) {
          await forgetChats(conversationId);
        }
      },
    });
  };
  router.use(
    createDealsRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.deals ?? null,
      solutions: () => platformStores()?.builder ?? null,
      crm: new CrmSetup(dealCrm),
      totals: salesSummary,
      erase: customerErase,
      customers: () => platformStores()?.customers ?? null,
      income: {
        record: (userId, deal, today) => debtCommands.recordDeal(userId, deal, today),
        today: async (userId) => dayOf(Date.now(), await zoneOf(userId)),
      },
    }),
  );
  router.use(
    createCustomersRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.customers ?? null,
      debts: async (userId) => debtCommands.all(userId, dayOf(Date.now(), await zoneOf(userId))),
      auto: async (userId) => (await platformStores()?.deals?.settings(userId))?.enabled ?? false,
      erase: customerErase,
    }),
  );
  router.use(
    createExportsRouter({
      enabledFor: skillsEnabledFor,
      ledger: () => platformStores()?.ledger ?? null,
      deals: () => platformStores()?.deals ?? null,
      stock: () => platformStores()?.stock ?? null,
      customers: () => platformStores()?.customers ?? null,
      sheet: sheetExport,
      timeZoneOf: zoneOf,
    }),
  );
  router.use(
    createWinbackRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.winback ?? null,
    }),
  );
  router.use(
    createReviewsRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.reviews ?? null,
    }),
  );
  router.use(
    createDebtsRouter({
      debts: debtCommands,
      today: async (userId) => dayOf(Date.now(), await zoneOf(userId)),
    }),
  );
  router.use(
    createStaffRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.staff ?? null,
      commands: () => staffCommands,
      botUsername: () => staffBot.botUsername,
    }),
  );
  router.use(
    createStockRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.stock ?? null,
    }),
  );
  router.use(
    createLedgerRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.ledger ?? null,
      deals: () => platformStores()?.deals ?? null,
      today: async (userId) => dayOf(Date.now(), await zoneOf(userId)),
    }),
  );
  router.use(
    createDocumentsRouter({
      offers: offerCommands,
      store: () => platformStores()?.outgoing ?? null,
      today: async (userId) => dayOf(Date.now(), await zoneOf(userId)),
      url: (path) => `${siteUrl()}${path}`,
      erase: customerErase,
    }),
  );
  router.use(
    createBusinessFilesRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.files ?? null,
    }),
  );
  router.use(
    createDocumentTemplatesRouter({
      enabledFor: skillsEnabledFor,
      store: () => platformStores()?.outgoing ?? null,
      gateway: builderRuntime.gateway,
      callerOf: builderRuntime.caller,
    }),
  );
  router.use(
    createPapersRouter({
      papers: paperCommands,
      store: () => platformStores()?.papers ?? null,
      deals: () => platformStores()?.deals ?? null,
      today: async (userId) => dayOf(Date.now(), await zoneOf(userId)),
    }),
  );
  router.use(
    createScenariosRouter({
      enabledFor: (userId) => scenariosEnabledFor(userId),
      gateway: () => builderRuntime.gateway,
      solutions: () => platformStores()?.builder ?? null,
      callerOf: builderRuntime.caller,
      analyses: () => platformStores()?.store ?? null,
      crmOpen,
      forms,
      saved,
    }),
  );
  // Утренняя сводка по почте в боте Ketner (2b). В памяти отметки не переживают перезапуск.
  if (mailInboxEnabled()) {
    startMailDigestSweep(
      {
        store: () => platformStores()?.mail ?? null,
        claims: () => platformStores()?.counters ?? null,
        allowed: mailInboxEnabledFor,
        hourOf: mailDigestHour,
        timeZoneOf: (userId) => activeGooglePrefs.timeZoneOf(userId),
        telegram: {
          canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
          send: (userId, html) =>
            (deps.botService ?? telegramBotService).notifyMailDigest(userId, html),
        },
      },
      () => platformStores()?.counters instanceof PostgresCounterStore,
    );
  }
  // Обход записей агента-работника: копия в Google и срок хранения — только с таблицей 0022 в Postgres.
  const workerRuntime = builderRuntime.worker();
  if (workerRuntime) {
    // Кнопки «Подтвердить»/«Отклонить» в боте Ketner (6.1): решает владелец записи.
    (deps.botService ?? telegramBotService).attachBookingDecisions({
      decide: async (userId, bookingId, approve) => {
        const result = await workerRuntime.decide(userId, null, bookingId, approve, 'ru');
        return { ok: result.ok, message: result.message };
      },
    });
    startWorkerSweep(
      workerRuntime,
      () =>
        agentWorkerEnabledForAnyone() && platformStores()?.bookings instanceof PostgresBookingStore,
    );
  }
  // «Черновик» (docs/DRAFT_MODE.md): кнопки и «Исправить» в боте Ketner — решает владелец
  // черновика; обход сроков раз в минуту.
  (deps.botService ?? telegramBotService).attachDraftDecisions({
    send: async (userId, draftId) => {
      const bots = builderRuntime.bots();
      if (!bots)
        return { ok: false, message: 'Сейчас решить нельзя — откройте «Диалоги» в кабинете' };
      const result = await bots.decideDraft(userId, draftId, { kind: 'send' });
      return result.ok
        ? { ok: true, message: '✅ Отправлено клиенту' }
        : { ok: false, message: result.message };
    },
    editable: async (userId, draftId) => {
      const bots = builderRuntime.bots();
      if (!bots)
        return { ok: false, message: 'Сейчас решить нельзя — откройте «Диалоги» в кабинете' };
      const result = await bots.draftEditable(userId, draftId);
      return result.ok ? { ok: true, message: '' } : { ok: false, message: result.message };
    },
    rememberPrompt: async (userId, draftId, promptMessageId) =>
      (await builderRuntime.bots()?.rememberDraftPrompt(userId, draftId, promptMessageId)) ?? false,
    edit: async (userId, chatId, promptMessageId, text) =>
      (await builderRuntime.bots()?.draftEditFromTelegram(userId, chatId, promptMessageId, text)) ??
      null,
    awaitingEdit: async (userId) =>
      (await builderRuntime.bots()?.awaitingDraftEdit(userId)) ?? false,
  });
  startDraftSweep(() => builderRuntime.bots()?.expireDrafts() ?? null);
  // Telegram Business (docs/PRODUCT_V2.md, 1c-1): подключение сохраняется в базе и привязывается к
  // агенту. Работает только при TELEGRAM_BUSINESS_ENABLED — проверка внутри бота.
  {
    const bot = deps.botService ?? telegramBotService;
    bot.attachBusinessConnections(
      new BusinessConnections({
        store: () => platformStores()?.businessConnections ?? null,
        userByTelegram: (telegramUserId) => activeUserStore.findByTelegramChatId(telegramUserId),
        agentsOf: async (userId) =>
          ((await platformStores()?.builder.listSolutions(userId)) ?? [])
            .filter((solution) => solution.type === 'customer_bot')
            .map((solution) => ({ id: solution.id, name: solution.name })),
        botUsername: () => bot.botUsername,
        siteUrl,
      }),
    );
    // Шаг 1c-2a: сообщения клиентов → черновик владельцу → ответ от имени владельца.
    const business = new BusinessReplies({
      connections: () => platformStores()?.businessConnections ?? null,
      chats: () => platformStores()?.businessChats ?? null,
      bots: builderRuntime.bots,
      journal: () => platformStores()?.journal ?? null,
      send: (connectionId, chatId, text) => bot.sendBusinessMessage(connectionId, chatId, text),
      autoEnabled: telegramBusinessAutoEnabled,
    });
    customerChannels.business = business;
    bot.attachBusinessReplies(business);
    // Шаг 1e-2: напоминания замолчавшему клиенту. Клиент ответил — ждущие шаги снимаются и при
    // выключенном выключателе; новые цепочки и обход — только с ним.
    const followups = new BusinessFollowups({
      followups: () => platformStores()?.followups ?? null,
      solutions: () => platformStores()?.builder ?? null,
      connections: () => platformStores()?.businessConnections ?? null,
      chats: () => platformStores()?.businessChats ?? null,
      send: (solutionId, visitorId, text) =>
        business.notifyCustomer(solutionId, visitorId, text, { agent: true }),
      // Шаг 1e-3b: фраза о разговоре — от модели, за счёт Ketner; не вышло — шаблон.
      write: async (solution, taskId, language, turns) =>
        (await builderRuntime.bots()?.followupLine(solution, taskId, language, turns)) ?? {
          line: null,
          code: 'no_agent',
        },
      notify: (userId, notice) =>
        bot.notifyFollowup(
          userId,
          notice,
          conversationLink(siteUrl(), notice.solutionId, notice.conversationId),
        ),
      enabled: () => telegramBusinessEnabled() && telegramBusinessFollowupsEnabled(),
      autoEnabled: telegramBusinessAutoEnabled,
      timeZoneOf: (userId) => activeGooglePrefs.timeZoneOf(userId),
      inMorningList: (userId) => nudges.active(userId),
    });
    customerChannels.followups = followups;
    bot.attachFollowups(followups);
    // Шаг 1c-3: карточка «Мой Telegram» — агент, режим, исключённые чаты.
    router.use(
      createTelegramBusinessRouter({
        enabled: telegramBusinessEnabled,
        connections: () => platformStores()?.businessConnections ?? null,
        chats: () => platformStores()?.businessChats ?? null,
        solutions: () => platformStores()?.builder ?? null,
        replies: () => business,
        botUsername: () => bot.botUsername,
        autoEnabled: telegramBusinessAutoEnabled,
        followupsEnabled: telegramBusinessFollowupsEnabled,
      }),
    );
    if (telegramBusinessEnabled()) {
      startBusinessRepliesSweep(
        () => (telegramBusinessEnabled() ? business : null),
        () => platformStores()?.journal ?? null,
      );
      startFollowupSweep(() => followups);
    }
  }
  // «Ответить самому» из Telegram (docs/OWNER_TAKEOVER.md, раздел 13): ответ на уведомление или на
  // вопрос «Ответить клиенту» уходит клиенту; кнопка «Вернуть агенту».
  (deps.botService ?? telegramBotService).attachTakeoverReplies({
    prompt: async (userId, botText) =>
      (await builderRuntime.bots()?.telegramReplyPrompt(userId, botText)) ?? null,
    reply: async (userId, botText, content, key) =>
      (await builderRuntime.bots()?.telegramReply(userId, botText, content, key)) ?? null,
    release: async (userId, botText) =>
      (await builderRuntime.bots()?.telegramRelease(userId, botText)) ?? null,
  });
  // Демо-агенты на лендинге (docs/DEMO_AGENTS.md): без входа, только бесплатная модель, без записи.
  router.use(
    '/demo',
    createDemoRouter({ ...(deps.chatGateway ? { gateway: deps.chatGateway } : {}) }),
  );
  // Публичная страница бота для клиентов: без входа, за тем же флагом.
  router.use(
    '/b',
    createBotsRouter({
      bots: builderRuntime.bots,
      widgetInstalls: activeWidgetInstalls,
      ...(deps.discoveryEnabled !== undefined ? { enabled: deps.discoveryEnabled } : {}),
    }),
  );
  // Канал Telegram для клиентов (docs/TELEGRAM_CHANNEL.md): выключен переключателем
  // telegram-channel/switch.ts — адреса кабинета отвечают 503, вебхук — 404, обхода нет.
  const activeTelegramChannels = deps.telegramChannelStore ?? defaultTelegramChannelStore;
  const telegramRuntime = new TelegramChannelRuntime({
    channels: activeTelegramChannels,
    chats: deps.telegramChatStore ?? defaultTelegramChatStore,
    bots: builderRuntime.bots,
    journal: () => platformStores()?.journal ?? null,
    enabledFor: telegramChannelEnabledFor,
    siteLeads: {
      openTo: (userId) => scenariosEnabledFor(userId),
      link: async (input) => conversations?.link(input),
    },
    webhookUrl: (channelId) =>
      channelWebhookUrl((deps.telegramWebhookBase ?? siteUrl)(), channelId),
    notifyBroken: (channel, code) =>
      notifyBrokenChannel(
        {
          siteUrl,
          ownerEmail: (userId) => activeUserStore.findById(userId)?.email ?? null,
          mailer: ownerMailer(deps),
          telegram: {
            canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
            notifyOwner: (userId, text) =>
              (deps.botService ?? telegramBotService).notifyOwner(userId, text),
          },
        },
        channel,
        code,
      ),
    ...(deps.telegramChannelFetch ? { fetchImpl: deps.telegramChannelFetch } : {}),
  });
  customerChannels.telegram = telegramRuntime;
  deps.onTelegramRuntime?.(telegramRuntime);
  if (telegramChannelEnabledForAnyone()) startTelegramChannelSweep(telegramRuntime, platformStores);
  router.use(
    createTelegramChannelRouter({
      store: activeTelegramChannels,
      solutions: () => platformStores()?.builder ?? null,
      fetchImpl: deps.telegramChannelFetch,
      runtime: () => telegramRuntime,
      ...(deps.telegramWebhookBase ? { webhookBase: deps.telegramWebhookBase } : {}),
    }),
  );
  // Канал WhatsApp для клиентов (docs/WHATSAPP_CHANNEL.md): пилот, whatsapp-channel/switch.ts. Без
  // пилота или переменных окружения — кабинет 503, вебхук `200` без действий, обхода нет.
  const activeWhatsAppChannels = deps.whatsappChannelStore ?? defaultWhatsAppChannelStore;
  const whatsappRuntime = new WhatsAppChannelRuntime({
    channels: activeWhatsAppChannels,
    chats: deps.whatsappChatStore ?? defaultWhatsAppChatStore,
    bots: builderRuntime.bots,
    journal: () => platformStores()?.journal ?? null,
    config: whatsappPilotConfig,
    enabledFor: whatsappChannelEnabledFor,
    notifyBroken: (channel, code) =>
      notifyBrokenWhatsApp(
        {
          siteUrl,
          ownerEmail: (userId) => activeUserStore.findById(userId)?.email ?? null,
          mailer: ownerMailer(deps),
          telegram: {
            canNotify: (userId) => (deps.botService ?? telegramBotService).canNotifyUser(userId),
            notifyOwner: (userId, text) =>
              (deps.botService ?? telegramBotService).notifyOwner(userId, text),
          },
        },
        channel,
        code,
      ),
    ...(deps.whatsappChannelFetch ? { fetchImpl: deps.whatsappChannelFetch } : {}),
  });
  customerChannels.whatsapp = whatsappRuntime;
  deps.onWhatsAppRuntime?.(whatsappRuntime);
  if (whatsappChannelEnabledForAnyone()) startWhatsAppChannelSweep(whatsappRuntime, platformStores);
  router.use(
    createWhatsAppChannelRouter({
      store: activeWhatsAppChannels,
      solutions: () => platformStores()?.builder ?? null,
      runtime: () => whatsappRuntime,
      ...(deps.whatsappChannelFetch ? { fetchImpl: deps.whatsappChannelFetch } : {}),
    }),
  );
  router.use(
    '/chat/review',
    requireFeature('answerReview'),
    createReviewRouter({
      ...deps,
      gateway: deps.chatGateway,
      credits: activeBilling.credits,
      subscriptionStore: activeSubscriptionStore,
      userStore: activeUserStore,
      usageStore: activeUsageStore,
    }),
  );
  router.use(
    '/chat',
    requireFeature('chat'),
    createChatRouter({
      ...deps,
      gateway: deps.chatGateway,
      credits: activeBilling.credits,
      subscriptionStore: activeSubscriptionStore,
      userStore: activeUserStore,
      usageStore: activeUsageStore,
    }),
  );

  return router;
}
