/**
 * Сборка доставки через шаблоны n8n для сервера (routes/index.ts): журнал и заявки из хранилищ
 * платформы, письмо и Telegram владельцу о поломке, обход раз в минуту.
 */

import type { DiscoveryStores } from '../discovery/runtime.js';
import { PostgresDeliveryJournal } from '../google/delivery-journal.js';
import { sendOwnerNotice, type OwnerNoticeDeps } from '../google/delivery-runtime.js';
import type { AutomationEngine } from './adapter.js';
import type { N8nProvider } from './catalogue.js';
import type { AmocrmTokenSource, GoogleTokenSource } from './deployments.js';
import { amocrmOAuthSettings } from './amocrm-oauth.js';
import { amocrmTemplateEnabledFor } from './amocrm-switch.js';
import { googleTemplatesEnabledFor } from './google-switch.js';
import { GMAIL_DAILY_LIMIT_PER_AGENT } from './gmail-message.js';
import type { IntegrationConnectionStore } from './connection-store.js';
import { N8nDelivery, type N8nNotice } from './delivery.js';
import type { AutomationDeploymentStore } from './deployment-store.js';
import type { RefreshResult } from './notion-connections.js';
import { n8nSchemaInMigrations, n8nTemplatesEnabledFor } from './switch.js';

function googleNoticeText(notice: N8nNotice, link: string): { subject: string; text: string } {
  if (notice === 'daily_limit') {
    return {
      subject: 'Лимит писем клиентам на сегодня',
      text: [
        `Агент отправил сегодня ${GMAIL_DAILY_LIMIT_PER_AGENT} подтверждений из Gmail — это предел на сутки. Он защищает ваш аккаунт Google от пометки как рассылающего спам.`,
        'Заявки по-прежнему сохраняются в Ketner и приходят вам. Подтверждения клиентам снова пойдут завтра; новым заявкам до конца суток письмо не отправляется, у них отметка «лимит писем на сегодня».',
        `Заявки агента: ${link}`,
      ].join('\n'),
    };
  }
  if (notice === 'calendar_missing') {
    return {
      subject: 'Календарь «Заявки Ketner» удалён',
      text: [
        'Календарь «Заявки Ketner», в который Ketner ставил события по заявкам, удалён или недоступен.',
        'Новые заявки сохраняются в Ketner и приходят вам как раньше; в Google Календарь они попадут после исправления — кнопкой «Дописать пропущенные».',
        `Нажмите «Создать календарь снова» в кабинете агента: ${link}`,
      ].join('\n'),
    };
  }
  return {
    subject: 'Шаблоны Google не работают',
    text: [
      'Ketner не может ставить события в Google Календарь и отправлять письма из Gmail: доступ к Google отозван или устарел.',
      'Новые заявки сохраняются в Ketner и приходят вам как раньше; после исправления их можно отправить кнопкой «Дописать пропущенные».',
      `Подключите Google снова в кабинете агента: ${link}`,
    ].join('\n'),
  };
}

function amocrmNoticeText(notice: N8nNotice, link: string): { subject: string; text: string } {
  const kept =
    'Новые заявки сохраняются в Ketner и приходят вам как раньше; в amoCRM они отправятся после исправления — кнопкой «Дописать пропущенные».';
  switch (notice) {
    case 'amocrm_unpaid':
      return {
        subject: 'amoCRM не принимает заявки: подписка закончилась',
        text: [
          'amoCRM отказывает в записи: оплаченный период аккаунта amoCRM закончился.',
          kept,
          `После оплаты amoCRM нажмите «Дописать пропущенные» в кабинете агента: ${link}`,
        ].join('\n'),
      };
    case 'amocrm_forbidden':
      return {
        subject: 'amoCRM запретила доступ Ketner',
        text: [
          'amoCRM отказывает Ketner в доступе: у интеграции нет прав на сделки или аккаунт amoCRM заблокирован.',
          kept,
          `Проверьте интеграцию Ketner AI в amoCRM (Настройки → Интеграции) и подключите amoCRM снова: ${link}`,
        ].join('\n'),
      };
    case 'fields_rejected':
    case 'database_missing':
      return {
        subject: 'amoCRM не принимает заявки',
        text: [
          'amoCRM отклоняет заявки: воронка или этап, выбранные для заявок, удалены или изменены.',
          kept,
          `Выберите воронку и этап заново в кабинете агента: ${link}`,
        ].join('\n'),
      };
    default:
      return {
        subject: 'Заявки не отправляются в amoCRM',
        text: [
          'Ketner не может отправлять заявки в amoCRM: доступ отключён или устарел.',
          kept,
          `Подключите amoCRM снова в кабинете агента: ${link}`,
        ].join('\n'),
      };
  }
}

export function n8nNoticeText(
  notice: N8nNotice,
  link: string,
  provider: N8nProvider = 'notion',
): { subject: string; text: string } {
  if (provider === 'google') return googleNoticeText(notice, link);
  if (provider === 'amocrm') return amocrmNoticeText(notice, link);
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
    case 'calendar_missing':
    case 'daily_limit':
    case 'amocrm_unpaid':
    case 'amocrm_forbidden':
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
  n8n: () => AutomationEngine | null;
  refresh: (connectionId: string) => Promise<RefreshResult>;
  google?: () => GoogleTokenSource | null;
  amocrm?: () => AmocrmTokenSource | null;
  timeZoneOf?: (userId: string) => string | null;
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
    ...(deps.google ? { google: deps.google } : {}),
    ...(deps.amocrm ? { amocrm: deps.amocrm } : {}),
    ...(deps.timeZoneOf ? { timeZoneOf: deps.timeZoneOf } : {}),
    providerEnabled: (provider, userId) =>
      provider === 'notion' ||
      (provider === 'google' && googleTemplatesEnabledFor(userId)) ||
      // amoCRM без AMOCRM_CLIENT_SECRET в окружении — выключена и для отправки, не только для карточки.
      (provider === 'amocrm' && amocrmTemplateEnabledFor(userId) && amocrmOAuthSettings() !== null),
    enabled: deps.enabled ?? enabledByDefault,
    siteUrl: deps.siteUrl,
    ...(deps.tierActive ? { tierActive: deps.tierActive } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    notify: async (userId, notice, provider) => {
      await sendOwnerNotice(
        deps,
        userId,
        `[n8n] уведомление владельцу ${userId} (${notice})`,
        n8nNoticeText(notice, `${deps.siteUrl()}/solutions`, provider),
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
