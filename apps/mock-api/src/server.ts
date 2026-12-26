import { defaultBetterAuth, initAuthDatabase } from './auth/better-auth.js';
import { removeLegacySemanticCacheFile } from './ai/cache.js';
import { createApp } from './app.js';
import { config } from './config.js';
import { accountTiers } from './billing/account-tiers.js';
import { serverPaymentsSetup } from './payments/runtime.js';
import { paymentSubscriptions } from './payments/subscriptions.js';
import { startPilotReminders } from './billing/pilot-reminders.js';
import { telegramBotService } from './telegram/bot.js';
import { telegramSupportBotService } from './telegram/support-bot.js';
import { hasPostgresConfig, initDatabaseSync } from './db/sync.js';
import { modelRegistry } from './ai/model-registry.js';
import { getMigrationState } from './db/migrate.js';
import { getDiscoverySql, getDiscoveryStores } from './discovery/runtime.js';
import { ImapMailbox } from './mail/mailbox.js';
import { MailSweep, startMailSweep } from './mail/mail-sweep.js';
import { notifyMailAuthFailed } from './mail/notices.js';
import { mailInboxEnabled, mailInboxEnabledFor } from './mail/switch.js';
import { siteUrl } from './seo/pages.js';
import { n8nAdapter } from './n8n/runtime.js';
import { checkModels } from './ops/models.js';
import { openRouterRemaining, opsMonitor, startCanary, startOpsSweep } from './ops/runtime.js';
import { usageStore, userStore } from './store/index.js';
import { mailer } from './services/mailer.js';
import { costGuard, utcDayStart } from './billing/cost-guard.js';
import { notificationChannelsLine } from './services/notification-channels.js';
import { installProcessSafetyNet } from './process-safety.js';
import { AUTO_CHECK_DELAY_MS } from './builder/auto-check.js';
import { installGracefulShutdown, type ShutdownTask } from './graceful-shutdown.js';

// Первым делом — страховка процесса: временный обрыв соединения с базой (Supabase закрыл его,
// код 57P01) не роняет сервер; любая другая необработанная ошибка — выход с кодом 1, как раньше.
installProcessSafetyNet();

// 0. Семантический кэш ответов выключен: файл прежнего кэша (вопросы и ответы открытым текстом)
// удаляется при старте.
removeLegacySemanticCacheFile();

// 1. Синхронизируем базу данных Supabase / PostgreSQL и таблицы
const databaseReady = await initDatabaseSync();

// 1.1. Первичный администратор из SEED_ADMIN_* (после загрузки пользователей из БД)
userStore.ensureSeedAdmin?.();

// 2. Инициализируем Better Auth
await initAuthDatabase(defaultBetterAuth);
// Фоновая работа, начатая после ответа на запрос: её ждём при остановке процесса.
const shutdownTasks: ShutdownTask[] = [];
const app = createApp({
  // «Проверка агента»: тест-кейсы агента прогоняются сами после изменений (builder/auto-check.ts).
  autoCheckDelayMs: AUTO_CHECK_DELAY_MS,
  botService: telegramBotService,
  supportBotService: telegramSupportBotService,
  onPaymentService: (service) =>
    shutdownTasks.push({ name: 'payments', idle: () => service.idle() }),
  onTelegramRuntime: (runtime) =>
    shutdownTasks.push({ name: 'telegram-channel', idle: () => runtime.idle() }),
  onWhatsAppRuntime: (runtime) =>
    shutdownTasks.push({ name: 'whatsapp-channel', idle: () => runtime.idle() }),
});

const server = app.listen(config.port, () => {
  void startRuntime().catch((error: unknown) => {
    console.error('[mock-api] Ошибка запуска фоновых служб:', error);
  });
});
// SIGTERM от Render (выкладывание, перезапуск): дождаться писем об оплате и обработки сообщений
// клиентов в каналах, не дольше 20 секунд (graceful-shutdown.ts).
installGracefulShutdown({ tasks: () => shutdownTasks, stopAccepting: () => server.close() });

async function startRuntime(): Promise<void> {
  console.log(`[mock-api] ${config.serviceName} слушает http://127.0.0.1:${config.port}`);
  console.log(`[mock-api] контракт API: http://127.0.0.1:${config.port}/api`);
  // Почта и Telegram для уведомлений владельцам (заявки, поломки Google Таблицы, объём тарифа).
  console.log(notificationChannelsLine(mailer.kind, telegramBotService.isConfigured));

  if (telegramBotService.isConfigured) {
    try {
      await telegramBotService.initRuntime();
    } catch (error) {
      console.error('[mock-api] Ошибка инициализации Telegram бота:', error);
    }
  }

  if (telegramSupportBotService.isConfigured) {
    try {
      await telegramSupportBotService.initRuntime();
    } catch (error) {
      console.error('[mock-api] Ошибка инициализации Telegram Support бота:', error);
    }
  }

  await startOpsAlerts();
}

/**
 * Оповещения из продакшена (docs/OPS_ALERTS.md): в бот поддержки или администраторам в Telegram,
 * отметки «уже отправлено» — в общем хранилище счётчиков. Без бота Ketner монитор только считает.
 */
async function startOpsAlerts(): Promise<void> {
  if (!telegramBotService.isConfigured && !telegramSupportBotService.isConfigured) return;
  opsMonitor.configure({
    send: (text) => telegramBotService.notifyAdminsText(text),
    claim: async (key) => {
      const counters = getDiscoveryStores()?.counters;
      if (!counters) throw new Error('нет хранилища счётчиков'); // монитор поставит отметку в памяти
      return counters.claim(key);
    },
    release: async (key) => getDiscoveryStores()?.counters?.release(key),
  });
  const payments = serverPaymentsSetup();
  if (payments.mode !== 'off' && !payments.enabled) {
    console.error(
      `❌ [payments] оплата (${payments.mode}) не включена: ${payments.problems.join('; ')}`,
    );
  }
  await opsMonitor.payments({
    kind: 'setup',
    mode: payments.mode,
    enabled: payments.enabled,
    problems: payments.problems,
    durable: paymentSubscriptions.current.durable,
  });
  const migrations = getMigrationState();
  await opsMonitor.migrationsAtBoot({
    database: !hasPostgresConfig() || databaseReady,
    status: migrations.status,
    ...(migrations.status === 'failed' ? { error: migrations.error } : {}),
  });
  // Сторож расходов (docs/COST_GUARD.md): 80% и достигнутые пределы — администратору.
  costGuard.configure({
    blocked: (block) => void opsMonitor.costCeiling(block),
    spendWarning: (warning) => void opsMonitor.spendWarning(warning),
  });
  // Почта владельцев (docs/PRODUCT_V2.md, 2.3): чтение — за MAIL_INBOX_ENABLED, сроки хранения — всегда.
  startMailSweep(
    new MailSweep({
      store: () => getDiscoveryStores()?.mail ?? null,
      counters: () => getDiscoveryStores()?.counters ?? null,
      mailbox: new ImapMailbox(),
      enabled: () => mailInboxEnabled(),
      allowed: mailInboxEnabledFor,
      onAuthFailed: (account) =>
        notifyMailAuthFailed(
          {
            siteUrl,
            ownerEmail: (userId) => userStore.findById(userId)?.email ?? null,
            mailer,
            telegram: {
              canNotify: (userId) => telegramBotService.canNotifyUser(userId),
              notifyOwner: (userId, text) => telegramBotService.notifyOwner(userId, text),
            },
          },
          account,
        ),
    }),
  );
  startOpsSweep({
    modelSpend: () =>
      config.costGuard.serviceDailyUsd > 0
        ? {
            spentUsd: usageStore.serviceSpendSince(utcDayStart(Date.now())),
            limitUsd: config.costGuard.serviceDailyUsd,
            ...(config.costGuard.freeDailyUsd > 0
              ? {
                  free: {
                    spentUsd: costGuard.freeSpend(usageStore),
                    limitUsd: config.costGuard.freeDailyUsd,
                  },
                }
              : {}),
          }
        : null,
    unreadMailboxes: async (since) => {
      const mail = getDiscoveryStores()?.mail;
      if (!mail || !mailInboxEnabled()) return null;
      const stuck = await mail.unread(since);
      return stuck.filter(({ userId }) => mailInboxEnabledFor(userId)).map(({ code }) => code);
    },
    sql: getDiscoverySql,
    n8nHealthy: async () => (await n8nAdapter()?.healthy()) ?? null,
    serviceKeyRemaining: () =>
      openRouterRemaining(config.openRouterBaseUrl, config.openRouterApiKey),
    models: () =>
      checkModels({
        baseUrl: config.openRouterBaseUrl,
        apiKey: config.openRouterApiKey,
        models: modelRegistry
          .getAll()
          .filter(({ id, provider }) => id !== 'auto' && provider === 'openrouter')
          .map(({ providerModelId }) => providerModelId),
      }),
  });
  // Пилоты (docs/PILOTS.md): за 3 дня до конца тарифа с датой окончания и в день окончания.
  startPilotReminders(() => {
    const counters = getDiscoveryStores()?.counters;
    if (!counters) return null;
    return {
      tiers: accountTiers,
      users: userStore,
      send: (html) => telegramBotService.notifyAdminsText(html),
      claim: (key) => counters.claim(key),
      release: (key) => counters.release(key),
    };
  });
  // Канарейка: скрытый бот Ketner, вопросы — себе же по публичному адресу бота (docs/OPS_CANARY.md).
  startCanary({ slug: config.canaryBotSlug, baseUrl: `http://127.0.0.1:${config.port}` });
}
