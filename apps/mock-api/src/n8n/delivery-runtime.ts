/**
 * Сборка доставки через шаблоны n8n для сервера (routes/index.ts): журнал и заявки из хранилищ
 * платформы, письмо и Telegram владельцу о поломке, обход раз в минуту.
 */

import type { DiscoveryStores } from '../discovery/runtime.js';
import { PostgresDeliveryJournal } from '../google/delivery-journal.js';
import { sendOwnerNotice, type OwnerNoticeDeps } from '../google/delivery-runtime.js';
import type { N8nAdapter } from './adapter.js';
import type { IntegrationConnectionStore } from './connection-store.js';
import { N8nDelivery, type N8nNotice } from './delivery.js';
import type { AutomationDeploymentStore } from './deployment-store.js';
import type { RefreshResult } from './notion-connections.js';
import { n8nSchemaInMigrations, n8nTemplatesEnabledFor } from './switch.js';

export function n8nNoticeText(notice: N8nNotice, link: string): { subject: string; text: string } {
  const kept =
    'Новые заявки сохраняются в Ketner и приходят вам как раньше; в Notion они отправятся после исправления — кнопкой «Дописать пропущенные».';
  switch (notice) {
    case 'reconnect_required':
      return {
        subject: 'Заявки не отправляются в Notion',
        text: [
          'Ketner не может отправлять заявки в Notion: доступ к Notion отозван или устарел.',
          kept,
          `Подключите Notion снова в кабинете агента: ${link}`,
        ].join('\n'),
      };
    case 'database_missing':
      return {
        subject: 'База Notion для заявок недоступна',
        text: [
          'База Notion, в которую Ketner отправлял заявки, удалена или закрыта для Ketner.',
          kept,
          `Выберите базу заново в кабинете агента: ${link}`,
        ].join('\n'),
      };
    case 'fields_rejected':
      return {
        subject: 'Notion не принимает заявки',
        text: [
          'Notion отклоняет заявки: свойства базы изменились (переименованы, удалены или сменили тип).',
          kept,
          `Проверьте свойства базы в кабинете агента: ${link}`,
        ].join('\n'),
      };
  }
}

export interface N8nDeliveryRuntimeDeps extends OwnerNoticeDeps {
  stores: () => DiscoveryStores | null;
  deployments: AutomationDeploymentStore;
  connections: IntegrationConnectionStore;
  n8n: () => N8nAdapter | null;
  refresh: (connectionId: string) => Promise<RefreshResult>;
  siteUrl: () => string;
  tierActive?: (userId: string) => boolean;
  /** Подмена переключателя в тестах; по умолчанию — пилот (n8n/switch.ts) и таблицы 0018. */
  enabled?: (userId?: string) => boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Открыто ли хоть кому-то: переключатель или непустой пилот, и 0018 в списке миграций. */
function enabledByDefault(userId?: string): boolean {
  if (!n8nSchemaInMigrations()) return false;
  if (userId !== undefined) return n8nTemplatesEnabledFor(userId);
  return true;
}

export function createN8nDelivery(deps: N8nDeliveryRuntimeDeps): N8nDelivery {
  return new N8nDelivery({
    journal: () => deps.stores()?.n8nDeliveries ?? null,
    leads: () => deps.stores()?.builder ?? null,
    deployments: deps.deployments,
    connections: deps.connections,
    n8n: deps.n8n,
    refresh: deps.refresh,
    enabled: deps.enabled ?? enabledByDefault,
    siteUrl: deps.siteUrl,
    ...(deps.tierActive ? { tierActive: deps.tierActive } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    notify: async (userId, notice) => {
      await sendOwnerNotice(
        deps,
        userId,
        `[n8n] уведомление владельцу ${userId} (${notice})`,
        n8nNoticeText(notice, `${deps.siteUrl()}/solutions`),
      );
    },
  });
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Обход раз в минуту — только с журналом в Postgres и таблицами 0018 (тесты вызывают `sweep()`). */
export function startN8nDeliverySweep(
  delivery: N8nDelivery,
  stores: () => DiscoveryStores | null,
  intervalMs = 60_000,
): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    if (!delivery.available()) return;
    if (!(stores()?.n8nDeliveries instanceof PostgresDeliveryJournal)) return;
    delivery.sweep().catch((error: unknown) => {
      console.error(
        '[n8n] обход запусков шаблонов не выполнен:',
        error instanceof Error ? error.message : 'ошибка',
      );
    });
  }, intervalMs);
  sweepTimer.unref();
}
