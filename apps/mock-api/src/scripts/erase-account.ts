/**
 * Удаление аккаунта по запросу владельца — скрипт поддержки.
 *
 *   npm run erase-account -- --user <id аккаунта>            сводка: что будет удалено (ничего не меняет)
 *   npm run erase-account -- --user <id аккаунта> --confirm  удалить
 *
 * Вызывает `eraseAccount` (platform/account-erasure.ts) со всеми зарегистрированными очистками
 * (platform/account-erasure-setup.ts) и печатает, что ещё не зарегистрировано — это удаляется
 * вручную. Нужны DATABASE_URL и BETTER_AUTH_SECRET (токены зашифрованы ключом из него); их значения
 * скрипт не печатает.
 */

import { pathToFileURL } from 'node:url';
import type { SqlRunner } from '../code/postgres-driver.js';
import { config } from '../config.js';
import { createGoogleConnectionStore } from '../google/connection-store.js';
import { attachGoogleStores } from '../google/db.js';
import { createTelegramChannelStore } from '../telegram-channel/channel-store.js';
import { attachTelegramChannelStore } from '../telegram-channel/db.js';
import { createWhatsAppChannelStore } from '../whatsapp-channel/channel-store.js';
import { attachWhatsAppChannelStore } from '../whatsapp-channel/db.js';
import { createGooglePrefsStore } from '../google/prefs.js';
import { createMailStyleStore } from '../mail/style.js';
import { createGoogleVerifierStore } from '../google/verifier-store.js';
import { createWaitlistStore } from '../discovery/waitlist.js';
import type { AccountTrial } from '../billing/trials.js';
import { attachDocStoreSql } from '../store/doc-store-sql.js';
import { createIntegrationConnectionStore } from '../n8n/connection-store.js';
import { attachIntegrationConnectionStore, sqlPurgeQueue } from '../n8n/db.js';
import { createAutomationDeploymentStore } from '../n8n/deployment-store.js';
import { createDeployments } from '../n8n/deployments.js';
import { createNotionConnections } from '../n8n/notion-connections.js';
import { notionOAuthSettings } from '../n8n/notion-oauth.js';
import { createNotionStateStore, type NotionStateDoc } from '../n8n/notion-state-store.js';
import { createAmocrmConnections } from '../n8n/amocrm-connections.js';
import { createGoogleConnections } from '../n8n/google-connections.js';
import { googleTemplatesOAuthSettings } from '../n8n/google-oauth.js';
import { createGoogleTemplatesStateStore } from '../n8n/google-state-store.js';
import { amocrmOAuthSettings } from '../n8n/amocrm-oauth.js';
import { DocStore } from '../store/doc-store.js';
import { WIDGET_INSTALLS_NAMESPACE, type WidgetInstall } from '../store/widget-install-store.js';
import type { N8nErasureDeps } from '../n8n/erasure.js';
import { automationEngine } from '../n8n/runtime.js';
import { n8nSchemaInMigrations } from '../n8n/switch.js';
import {
  AccountErasure,
  eraseAccount,
  formatErasureReport,
  previewAccountErasure,
  type ErasureReport,
} from '../platform/account-erasure.js';
import {
  UNREGISTERED_ACCOUNT_DATA,
  registerAccountErasure,
} from '../platform/account-erasure-setup.js';

export interface EraseAccountArgs {
  userId: string;
  confirm: boolean;
}

export function parseEraseAccountArgs(argv: string[]): EraseAccountArgs | string {
  let userId = '';
  let confirm = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--confirm') confirm = true;
    else if (arg === '--user') userId = argv[++index] ?? '';
    else if (arg?.startsWith('--user=')) userId = arg.slice('--user='.length);
    else return `неизвестный параметр: ${arg}`;
  }
  if (!userId) return 'не указан аккаунт: --user <id>';
  return { userId, confirm };
}

/** Загружает данные из базы, собирает реестр и выполняет сводку или удаление. */
export async function runEraseAccount(
  args: EraseAccountArgs,
  deps: { sql: SqlRunner; secret: string; fetchImpl?: typeof fetch; log?: (line: string) => void },
): Promise<{ report: ErasureReport; text: string }> {
  const connections = createGoogleConnectionStore({ secret: deps.secret });
  const verifiers = createGoogleVerifierStore();
  await attachGoogleStores(deps.sql, { connections, verifiers });
  const prefs = createGooglePrefsStore();
  await attachDocStoreSql(deps.sql, prefs.docs);
  const mailStyles = createMailStyleStore();
  await attachDocStoreSql(deps.sql, mailStyles.docs);
  const waitlist = createWaitlistStore();
  await attachDocStoreSql(deps.sql, waitlist.docs);
  const trials = new DocStore<AccountTrial>('account_trials');
  await attachDocStoreSql(deps.sql, trials);
  const telegramChannels = createTelegramChannelStore({ secret: deps.secret });
  await attachTelegramChannelStore(deps.sql, telegramChannels);
  const whatsappChannels = createWhatsAppChannelStore();
  await attachWhatsAppChannelStore(deps.sql, whatsappChannels);
  // Таблицы 0018 есть только после миграции с согласия владельца.
  let n8n: N8nErasureDeps | null = null;
  if (n8nSchemaInMigrations()) {
    const store = createIntegrationConnectionStore({ secret: deps.secret });
    const deployments = createAutomationDeploymentStore({ secret: deps.secret });
    await attachIntegrationConnectionStore(deps.sql, store, deployments);
    const states = createNotionStateStore();
    await attachDocStoreSql(deps.sql, states.docs);
    const purge = sqlPurgeQueue(deps.sql);
    const connections = createNotionConnections({
      store,
      n8n: () => automationEngine(),
      settings: () => notionOAuthSettings(),
      purge: () => purge,
      // Строки шаблонов удаляются до подключений; агентов скрипт не читает — включать нечего.
      deployments: () => flows,
      fetchImpl: deps.fetchImpl,
      log: deps.log,
    });
    const flows = createDeployments({
      deployments,
      connections: store,
      n8n: () => automationEngine(),
      purge: () => purge,
      refresh: (id) => connections.refresh(id),
      getSolution: async () => null,
      fetchImpl: deps.fetchImpl,
      log: deps.log,
    });
    // amoCRM: учётные данные в n8n и строки (отзыва у amoCRM нет), незавершённые подключения.
    const amocrmStates = createNotionStateStore(new DocStore<NotionStateDoc>('amocrm_oauth'));
    await attachDocStoreSql(deps.sql, amocrmStates.docs);
    const amocrm = createAmocrmConnections({
      store,
      n8n: () => automationEngine(),
      settings: () => amocrmOAuthSettings(),
      purge: () => purge,
      deployments: () => flows,
      fetchImpl: deps.fetchImpl,
      log: deps.log,
    });
    // Google для шаблонов: отзыв доступа у Google, учётные данные в n8n, строки, незавершённые
    // подключения (google_templates_oauth).
    const googleStates = createGoogleTemplatesStateStore();
    await attachDocStoreSql(deps.sql, googleStates.docs);
    const google = createGoogleConnections({
      store,
      n8n: () => automationEngine(),
      settings: () => googleTemplatesOAuthSettings(),
      purge: () => purge,
      deployments: () => flows,
      fetchImpl: deps.fetchImpl,
      log: deps.log,
    });
    n8n = {
      store,
      connections,
      deployments,
      states,
      google,
      googleStates,
      amocrm,
      amocrmStates,
    };
  }

  // Решения: одним запросом, остальное — каскад базы; отметки виджета — по адресам ботов.
  const widgetInstalls = new DocStore<WidgetInstall>(WIDGET_INSTALLS_NAMESPACE);
  await attachDocStoreSql(deps.sql, widgetInstalls);

  const registry = new AccountErasure();
  registerAccountErasure(registry, {
    google: { store: connections, verifiers, prefs, fetchImpl: deps.fetchImpl, log: deps.log },
    waitlist,
    trials,
    telegramChannels,
    whatsappChannels,
    n8n,
    implementationRequests: { sql: () => deps.sql },
    solutions: { sql: () => deps.sql, widgetInstalls },
    payments: { sql: () => deps.sql },
    mail: { sql: () => deps.sql, styles: mailStyles },
    scenarios: { sql: () => deps.sql },
    bitrix24: { sql: () => deps.sql, store: null },
    skills: { sql: () => deps.sql },
  });

  const report = args.confirm
    ? await eraseAccount(args.userId, registry)
    : await previewAccountErasure(args.userId, registry);
  const lines = [formatErasureReport(report), '', 'Ещё без очистки в реестре — удалить вручную:'];
  for (const item of UNREGISTERED_ACCOUNT_DATA) lines.push(`- ${item.area}: ${item.where}`);
  if (!args.confirm) lines.push('', 'Это проверка. Удалить: добавьте --confirm.');
  return { report, text: lines.join('\n') };
}

async function main(): Promise<void> {
  const args = parseEraseAccountArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    console.error(`Ошибка: ${args}`);
    console.error('Использование: npm run erase-account -- --user <id> [--confirm]');
    process.exit(2);
  }
  const url = (config.databaseUrl || process.env.DATABASE_URL || '').trim();
  if (!url.startsWith('postgres://') && !url.startsWith('postgresql://')) {
    console.error('Ошибка: DATABASE_URL не задан или не похож на адрес Postgres.');
    process.exit(2);
  }
  const { default: postgres } = await import('postgres');
  const sql = postgres(url, { max: 2, connect_timeout: 15, onnotice: () => {}, infer: true });
  try {
    const runner: SqlRunner = {
      query: async <T>(text: string, params?: unknown[]) =>
        (await sql.unsafe(text, (params ?? []) as never[])) as unknown as T[],
    };
    const { report, text } = await runEraseAccount(args, {
      sql: runner,
      secret: config.betterAuthSecret,
    });
    console.log(text);
    process.exitCode = report.complete ? 0 : 1;
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Только сообщение: без адреса базы и параметров подключения.
    console.error('Ошибка:', error instanceof Error ? error.message : 'неизвестная');
    process.exit(1);
  });
}
