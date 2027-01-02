import { config } from '../config.js';
import { createRevokedTokenStore } from './revoked-token-store.js';
import { createApiKeyStore } from './api-key-store.js';
import { createGithubConnectionStore } from '../github/connection-store.js';
import { createGoogleConnectionStore } from '../google/connection-store.js';
import { createGoogleVerifierStore } from '../google/verifier-store.js';
import { createMailStyleStore } from '../mail/style.js';
import { createGooglePrefsStore } from '../google/prefs.js';
import { createWaitlistStore } from '../discovery/waitlist.js';
import { createTelegramChannelStore } from '../telegram-channel/channel-store.js';
import { createTelegramChatStore } from '../telegram-channel/chat-store.js';
import { createWhatsAppChannelStore } from '../whatsapp-channel/channel-store.js';
import { createWhatsAppChatStore } from '../whatsapp-channel/chat-store.js';
import { createBitrix24Store } from '../bitrix24/store.js';
import { createIntegrationConnectionStore } from '../n8n/connection-store.js';
import { createNotionStateStore } from '../n8n/notion-state-store.js';
import { createNotionConnections } from '../n8n/notion-connections.js';
import { createAutomationDeploymentStore } from '../n8n/deployment-store.js';
import { createDeployments } from '../n8n/deployments.js';
import { getDiscoverySql, getDiscoveryStores } from '../discovery/runtime.js';
import { widgetInstallStore } from './widget-install-store.js';
import { notionOAuthSettings } from '../n8n/notion-oauth.js';
import { createGoogleTemplatesStateStore } from '../n8n/google-state-store.js';
import { createGoogleConnections } from '../n8n/google-connections.js';
import { googleTemplatesOAuthSettings } from '../n8n/google-oauth.js';
import { createAmocrmConnections } from '../n8n/amocrm-connections.js';
import { amocrmOAuthSettings } from '../n8n/amocrm-oauth.js';
import { DocStore } from './doc-store.js';
import type { NotionStateDoc } from '../n8n/notion-state-store.js';
import { automationEngine, n8nPurgeQueue } from '../n8n/runtime.js';
import { accountErasure } from '../platform/account-erasure.js';
import { accountTrialStore } from '../billing/trials.js';
import { paymentSubscriptions } from '../payments/subscriptions.js';
import { cancelAtServerProvider } from '../payments/runtime.js';
import { registerAccountErasure } from '../platform/account-erasure-setup.js';
import { createConversationStore } from './conversation-store.js';
import { createSubscriptionStore } from './subscription-store.js';
import { createUserStore } from './user-store.js';

/** Хранилище диалогов по умолчанию: файл из `config.storeFile`. */
export const conversationStore = createConversationStore(config.storeFile);

/** Хранилище пользователей по умолчанию: файл из `config.userStoreFile`. */
export const userStore = createUserStore(config.userStoreFile);

/** API-ключи для программирования (CLI, IDE): файл из `config.apiKeyStoreFile`. */
export const apiKeyStore = createApiKeyStore(config.apiKeyStoreFile);
export { createApiKeyStore } from './api-key-store.js';
export type { ApiKeyStore, PublicApiKey } from './api-key-store.js';

/** Токены входа, отозванные при выходе из аккаунта: файл из `config.revokedTokenStoreFile`. */
export const revokedTokenStore = createRevokedTokenStore(config.revokedTokenStoreFile);
export { createRevokedTokenStore } from './revoked-token-store.js';
export type { RevokedTokenStore } from './revoked-token-store.js';

/** Привязанные аккаунты GitHub (токены зашифрованы ключом из BETTER_AUTH_SECRET). */
export const githubConnectionStore = createGithubConnectionStore({
  file: config.githubConnectionStoreFile,
  secret: config.betterAuthSecret,
});
export type { GithubConnectionStore } from '../github/connection-store.js';

/**
 * Подключения Google Таблиц (этап F): только Postgres (миграция 0016), без файла — без базы
 * подключение живёт до перезапуска. Refresh-токен зашифрован ключом из BETTER_AUTH_SECRET.
 */
export const googleConnectionStore = createGoogleConnectionStore({
  secret: config.betterAuthSecret,
});
/** PKCE verifier подключения Google: `ketner_docs`, пространство `google_oauth`. */
export const googleVerifierStore = createGoogleVerifierStore();
/** Часовой пояс владельца для дат в Google Таблице: `ketner_docs`, пространство `google_prefs`. */
export const googlePrefsStore = createGooglePrefsStore();
/** Как владелец пишет письма — тон черновиков: `ketner_docs`, пространство `mail_style`. */
export const mailStyleStore = createMailStyleStore();
/** Лист ожидания «Хочу это» (анализ v2, B4): `ketner_docs`, пространство `waitlist`. */
export const waitlistStore = createWaitlistStore();
/**
 * Каналы Telegram владельцев (docs/TELEGRAM_CHANNEL.md): только Postgres (миграция 0017). Токен бота
 * зашифрован ключом из BETTER_AUTH_SECRET.
 */
export const telegramChannelStore = createTelegramChannelStore({
  secret: config.betterAuthSecret,
});
/** Чаты клиентов в каналах Telegram: Postgres (миграция 0017) после миграций, до того — память. */
export const telegramChatStore = createTelegramChatStore();
/** Каналы WhatsApp (docs/WHATSAPP_CHANNEL.md): Postgres (миграция 0020); на пилоте токена в базе нет. */
export const whatsappChannelStore = createWhatsAppChannelStore();
/** Чаты клиентов в каналах WhatsApp: Postgres (миграция 0020) после миграций, до того — память. */
export const whatsappChatStore = createWhatsAppChatStore();
/**
 * Подключения для шаблонов n8n (docs/N8N_TEMPLATES.md, 3): только Postgres (миграция 0018), без
 * неё раздел закрыт (n8n/switch.ts). Токены зашифрованы ключом из BETTER_AUTH_SECRET.
 */
export const integrationConnectionStore = createIntegrationConnectionStore({
  secret: config.betterAuthSecret,
});
/** Подключение Bitrix24 для сценариев (docs/BITRIX24.md): только Postgres (миграция 0031). */
export const bitrix24Store = createBitrix24Store({ secret: config.betterAuthSecret });
/** Одноразовые nonce подключения Notion: `ketner_docs`, пространство `notion_oauth`. */
export const notionStateStore = createNotionStateStore();
/** Шаблоны n8n у агентов (`automation_deployments`, миграция 0018): секреты вебхуков зашифрованы. */
export const automationDeploymentStore = createAutomationDeploymentStore({
  secret: config.betterAuthSecret,
});
export const notionConnections = createNotionConnections({
  store: integrationConnectionStore,
  n8n: () => automationEngine(),
  settings: () => notionOAuthSettings(),
  purge: n8nPurgeQueue,
  deployments: () => n8nDeployments,
});
/** Незавершённые подключения Google для шаблонов: `ketner_docs`, `google_templates_oauth`. */
export const googleTemplatesStateStore = createGoogleTemplatesStateStore();
/** Подключение Google для шаблонов n8n (docs/N8N_GOOGLE_TEMPLATES.md, 1). */
export const googleTemplateConnections = createGoogleConnections({
  store: integrationConnectionStore,
  n8n: () => automationEngine(),
  settings: () => googleTemplatesOAuthSettings(),
  purge: n8nPurgeQueue,
  deployments: () => n8nDeployments,
});
/** Незавершённые подключения amoCRM: `ketner_docs`, пространство `amocrm_oauth`. */
export const amocrmStateStore = createNotionStateStore(
  new DocStore<NotionStateDoc>('amocrm_oauth'),
);
/** Подключение amoCRM для шаблона «Заявка → amoCRM» (docs/N8N_AMOCRM.md, 2–3). */
export const amocrmConnections = createAmocrmConnections({
  store: integrationConnectionStore,
  n8n: () => automationEngine(),
  settings: () => amocrmOAuthSettings(),
  purge: n8nPurgeQueue,
  deployments: () => n8nDeployments,
});
export const n8nDeployments = createDeployments({
  deployments: automationDeploymentStore,
  connections: integrationConnectionStore,
  n8n: () => automationEngine(),
  purge: n8nPurgeQueue,
  refresh: (connectionId) => notionConnections.refresh(connectionId),
  google: () => googleTemplateConnections,
  amocrm: () => amocrmConnections,
  timeZoneOf: (userId) => googlePrefsStore.timeZoneOf(userId),
  getSolution: async (userId, solutionId) =>
    (await getDiscoveryStores()?.builder.getSolution(userId, solutionId)) ?? null,
});
// Удаление аккаунта: очистка Google — первая регистрация (platform/account-erasure.ts).
registerAccountErasure(accountErasure, {
  google: { store: googleConnectionStore, verifiers: googleVerifierStore, prefs: googlePrefsStore },
  waitlist: waitlistStore,
  trials: accountTrialStore,
  telegramChannels: telegramChannelStore,
  whatsappChannels: whatsappChannelStore,
  n8n: {
    store: integrationConnectionStore,
    connections: notionConnections,
    deployments: automationDeploymentStore,
    states: notionStateStore,
    google: googleTemplateConnections,
    googleStates: googleTemplatesStateStore,
    amocrm: amocrmConnections,
    amocrmStates: amocrmStateStore,
  },
  implementationRequests: { sql: getDiscoverySql },
  solutions: { sql: getDiscoverySql, widgetInstalls: widgetInstallStore },
  payments: {
    sql: getDiscoverySql,
    subscriptions: paymentSubscriptions,
    cancelAtProvider: cancelAtServerProvider,
  },
  mail: { sql: getDiscoverySql, styles: mailStyleStore },
  scenarios: { sql: getDiscoverySql },
  bitrix24: { sql: getDiscoverySql, store: bitrix24Store },
  skills: { sql: getDiscoverySql },
});

/** Хранилище подписок по умолчанию: файл из `config.subscriptionStoreFile`. */
export const subscriptionStore = createSubscriptionStore(config.subscriptionStoreFile);

/** Хранилище счетов (СБП, Telegram Stars). */
export { invoiceStore, createInvoiceStore } from './invoice-store.js';
export type { InvoiceStore } from './invoice-store.js';

/** Хранилище использования AI и себестоимости. */
import { UsageStore } from './usage-store.js';
export { UsageStore } from './usage-store.js';
export const usageStore = new UsageStore(config.usageStoreFile);
/** Хранилище обращений в службу поддержки (Telegram Support Bot). */
export { supportStore, createSupportStore } from './support-store.js';
export type { SupportStore, SupportTicket, SupportMessage } from './support-store.js';

/** Хранилище использованных блокчейн-транзакций (защита от replay-атак). */

/** Хранилище пользовательских оценок (лайки/дизлайки) и аналитика эскалации моделей. */
import { FeedbackStore } from './feedback-store.js';
export { FeedbackStore, createFeedbackStore } from './feedback-store.js';
export type {
  FeedbackRecord,
  FeedbackSummary,
  FeedbackAnalytics,
  EscalationStatus,
  PromptComplexityLevel,
  RecordFeedbackInput,
} from './feedback-store.js';
export const feedbackStore = new FeedbackStore(config.feedbackStoreFile);
