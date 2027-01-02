/**
 * Доставка заявки через шаблоны n8n (docs/N8N_TEMPLATES.md, 4; шаг 5b) — тот же путь, что запись в
 * Google Таблицу (google/delivery.ts), чтобы владелец не учил второй способ.
 *
 * - Заявка сохранена → для каждого шаблона агента — исполнение `n8n:<шаблон>:<заявка>` в журнале и
 *   попытка сразу, в фоне: посетитель и агент не ждут, сбой n8n или Notion заявку не теряет.
 * - n8n недоступен — шаг ждёт в `reserved` и попыток не тратит; через 72 часа после заявки —
 *   `stale_event` (раздел 9). Повторы — только Ketner: `rate_limit`, `provider_5xx`, «n8n не принял»
 *   через 1, 5, 30 минут, всего 4 попытки (4.3).
 * - Notion ответил 401 — пара токенов обновляется в Ketner и запуск повторяется один раз; не вышло —
 *   подключение `reconnect_required`. База удалена или свойства не те — шаблон `needs_attention`.
 *   Такие заявки не повторяются: ждут исправления и «Дописать пропущенные». Владельцу — письмо и
 *   Telegram один раз за поломку.
 * - Неясный исход (n8n принял запрос и не ответил) вслепую не повторяется: сверка по свойству
 *   «ID заявки» в базе Notion (4.4).
 *
 * В журнал и лог — только коды и id, без данных заявки, токенов, адреса и секрета вебхука.
 */

import type { LeadSource } from '../google/delivery.js';
import {
  MAX_ATTEMPTS,
  isFinalFailure,
  nextStepKey,
  type DeliveryEffect,
  type DeliveryJournal,
  N8N_DELIVERY,
  type DeliveryMeta,
} from '../google/delivery-journal.js';
import type { AutomationEngine } from './adapter.js';
import {
  amocrmLeadMark,
  buildAmocrmLead,
  buildCalendarLeadEvent,
  buildNotionLeadPage,
  parseAmocrmFields,
  parseGmailFields,
  parseGoogleCalendarFields,
  parseNotionLeadFields,
  type AmocrmLeadFields,
  type GmailLeadFields,
  type GoogleCalendarLeadFields,
  type N8nProvider,
  type NotionLeadFields,
} from './catalogue.js';
import { MESSAGE_SEND_ACTION } from '../google/delivery-journal.js';
import {
  GMAIL_DAILY_LIMIT_PER_AGENT,
  GMAIL_PER_RECIPIENT_WINDOW_MS,
  buildRawMessage,
  recipientOf,
  renderConfirmation,
  startOfDayIn,
} from './gmail-message.js';
import { grantsOf } from './google-oauth.js';
import { gmailTemplateEnabledFor, templateApprovalInMigrations } from './google-switch.js';
import type { IntegrationConnectionStore } from './connection-store.js';
import type { AutomationDeployment, AutomationDeploymentStore } from './deployment-store.js';
import {
  DeploymentError,
  templateSpec,
  withAmocrmToken,
  withGoogleToken,
  withNotionToken,
  type AmocrmTokenSource,
  type GoogleTokenSource,
} from './deployments.js';
import { amocrmLeadUrl, findAmocrmLead } from './amocrm-api.js';
import {
  GOOGLE_CALENDAR_URL,
  GOOGLE_RATE_REASONS,
  GoogleApiError,
  findLeadEvent,
} from './google-calendar-api.js';

export { N8N_DELIVERY };
import { NotionApiError, findNotionLeadPage, notionPageUrl } from './notion-api.js';
import type { RefreshResult } from './notion-connections.js';

export const RECONCILE_RESOLVER = 'reconcile:notion_lead_id';
/** Сверка события Google Календаря по `extendedProperties.private.ketnerLeadId`. */
export const GOOGLE_RECONCILE_RESOLVER = 'reconcile:google_lead_id';
/** Сверка неясного исхода amoCRM: поиск сделки по метке `K-<id>` в названии. */
export const AMOCRM_RECONCILE_RESOLVER = 'reconcile:amocrm_lead_mark';
/** n8n недоступен дольше — заявка не отправляется сама (`stale_event`), только «повторить». */
export const STALE_EVENT_MS = 72 * 60 * 60_000;
/** Сверка неясного исхода — не раньше, чем через 2 минуты: Notion мог ещё не показать страницу. */
export const RECONCILE_DELAY_MS = 2 * 60_000;
/** Сколько помнить, что n8n готов (проверка `/healthz/readiness` перед отправкой). */
const HEALTH_TTL_MS = 30_000;
export const TIER_RESUME_PER_SWEEP = 20;
const RESUME_SCAN = 500;

/**
 * `skipped` — письмо Gmail не отправлялось по правилу (нет почты, лимит, заявка до одобрения);
 * `unknown` — письмо могло уйти, сверки нет: решает владелец («Отправить ещё раз»).
 */
export type N8nLeadState = 'sent' | 'sending' | 'failed' | 'waiting' | 'skipped' | 'unknown';

/** Поломка, о которой владелец получает письмо и Telegram (один раз). */
export type N8nNotice =
  | 'reconnect_required'
  | 'database_missing'
  | 'fields_rejected'
  /** Google: календарь «Заявки Ketner» удалён владельцем. */
  | 'calendar_missing'
  /** Gmail: у агента 30 подтверждений за сутки, дальше — завтра (одно уведомление в сутки). */
  | 'daily_limit'
  /** amoCRM: подписка аккаунта закончилась (402) — запись запрещена до оплаты. */
  | 'amocrm_unpaid'
  /** amoCRM: доступ запрещён (403) — аккаунт заблокирован или у интеграции нет прав. */
  | 'amocrm_forbidden';

export type N8nRetryResult =
  | 'started'
  | 'retrying'
  | 'sent'
  | 'in_progress'
  | 'limit'
  | 'not_found'
  | 'not_connected'
  | 'needs_attention'
  | 'tier_inactive';

/** Сбои, которые ждут действия владельца (подключить снова, выбрать базу), а не повтора. */
const WAITING_CODES = new Set([
  'reconnect_required',
  'disconnected',
  'tier_inactive',
  'database_missing',
  'fields_rejected',
  'fields_invalid',
  'template_removed',
  'paused',
  'needs_attention',
  'n8n_not_configured',
  'workflow_mismatch',
  'secret_unreadable',
  'calendar_missing',
  'scope_revoked',
  'scope_missing',
  'feature_off',
  'amocrm_unpaid',
  'amocrm_forbidden',
]);

/**
 * Письмо Gmail не отправлялось по правилу (N8N_GOOGLE_TEMPLATES, 4 и 4.1): автоматических повторов
 * нет, «Дописать пропущенные» их не берёт; «Отправить ещё раз» проходит те же проверки.
 */
export const SKIP_CODES: ReadonlySet<string> = new Set([
  'no_email',
  'recipient_recent',
  'daily_limit',
  'before_approval',
]);

/** Владелец решил, что письмо с неясным исходом не дошло, и отправляет ещё раз. */
export const OWNER_RESEND_RESOLVER = 'owner_resend';

export interface N8nDeliveryDeps {
  journal: () => DeliveryJournal | null;
  leads: () => LeadSource | null;
  deployments: AutomationDeploymentStore;
  connections: IntegrationConnectionStore;
  n8n: () => AutomationEngine | null;
  refresh: (connectionId: string) => Promise<RefreshResult>;
  /** Токен Google для шаблонов Google (n8n/google-connections.ts). */
  google?: () => GoogleTokenSource | null;
  /** Токен и адрес аккаунта amoCRM (n8n/amocrm-connections.ts). */
  amocrm?: () => AmocrmTokenSource | null;
  /** Открыт ли провайдер аккаунту (шаблоны Google — пилот, n8n/google-switch.ts). */
  providerEnabled?: (provider: N8nProvider, userId: string) => boolean;
  /** Часовой пояс владельца для времени события. */
  timeZoneOf?: (userId: string) => string | null;
  /** Включено ли для аккаунта (переключатель или пилот, таблицы 0018); без аккаунта — хоть для кого-то. */
  enabled: (userId?: string) => boolean;
  siteUrl: () => string;
  /** Активен ли тариф: нет — запуск ждёт с `tier_inactive`, после продления обход отправит сам. */
  tierActive?: (userId: string) => boolean;
  notify?: (userId: string, notice: N8nNotice, provider: N8nProvider) => Promise<void>;
  /** Запросы к Notion для сверки (не через n8n). */
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

/** Предмет доставки в журнале: `<шаблон>:<заявка>`. */
export function deliverySubject(deploymentId: string, leadId: string): string {
  return `${deploymentId}:${leadId}`;
}

export function parseSubject(subject: string): { deploymentId: string; leadId: string } | null {
  const at = subject.indexOf(':');
  if (at <= 0 || at === subject.length - 1) return null;
  return { deploymentId: subject.slice(0, at), leadId: subject.slice(at + 1) };
}

export interface N8nLeadDelivery {
  deploymentId: string;
  templateId: string;
  state: N8nLeadState;
  code: string | null;
  /** Ссылка на созданную запись (страница Notion), если сервис дал её id. */
  url: string | null;
}

export class N8nDelivery {
  private readonly busy = new Set<string>();
  private readonly tierWaiting = new Set<string>();
  private tierWaitingSeeded = false;
  /** Подключения, о поломке которых владелец уже узнал (снимается, когда подключение снова работает). */
  private readonly connectionNoticed = new Set<string>();
  private healthyAt = 0;
  private downLogged = false;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: N8nDeliveryDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message) => console.warn(message));
  }

  private providerEnabled(provider: N8nProvider, userId: string): boolean {
    return this.deps.providerEnabled?.(provider, userId) ?? provider === 'notion';
  }

  /** Шаблон открыт аккаунту: провайдер, а письмам Gmail — ещё пилот Gmail и миграция 0019. */
  private templateOpen(deployment: AutomationDeployment, userId: string): boolean {
    if (!this.providerEnabled(providerOf(deployment), userId)) return false;
    return (
      !sendsMessage(deployment) ||
      (templateApprovalInMigrations() && gmailTemplateEnabledFor(userId))
    );
  }

  private tierActive(userId: string): boolean {
    return this.deps.tierActive?.(userId) ?? true;
  }

  available(userId?: string): boolean {
    return this.deps.enabled(userId) && this.deps.n8n() !== null;
  }

  /** n8n готов принимать запуски; удачная проверка помнится 30 секунд. */
  private async n8nUp(n8n: AutomationEngine): Promise<boolean> {
    if (this.now() - this.healthyAt < HEALTH_TTL_MS) return true;
    const up = await n8n.healthy();
    if (up) {
      this.healthyAt = this.now();
      if (this.downLogged) this.log('[n8n] n8n снова доступен — запуски шаблонов продолжаются');
      this.downLogged = false;
    } else if (!this.downLogged) {
      this.downLogged = true;
      this.log('[n8n] n8n недоступен — запуски шаблонов ждут, попытки не тратятся');
    }
    return up;
  }

  // --- поломки -----------------------------------------------------------------------------

  private async notify(userId: string, notice: N8nNotice, provider: N8nProvider): Promise<void> {
    this.log(`[n8n] поломка у аккаунта ${userId}: ${notice}`);
    await this.deps.notify?.(userId, notice, provider).catch((error: unknown) => {
      this.log(`[n8n] уведомление владельцу ${userId} не отправлено: ${String(error)}`);
    });
  }

  /** Подключение перестало работать (обновление токена не удалось): уведомление один раз. */
  private async connectionBroken(
    connectionId: string,
    userId: string,
    provider: N8nProvider,
  ): Promise<void> {
    if (this.connectionNoticed.has(connectionId)) return;
    this.connectionNoticed.add(connectionId);
    await this.notify(userId, 'reconnect_required', provider);
  }

  /** Google снял разрешение (403 без лимита): подключение `reconnect_required`, уведомление. */
  private async scopeRevoked(connectionId: string, userId: string): Promise<void> {
    await this.deps.connections
      .update(connectionId, { status: 'reconnect_required', lastErrorCode: 'scope_revoked' })
      .catch(() => undefined);
    await this.connectionBroken(connectionId, userId, 'google');
  }

  /** Шаблон требует действия владельца; уведомление — только при переходе из `active`. */
  private async needsAttention(
    deployment: AutomationDeployment,
    code:
      | 'database_missing'
      | 'fields_rejected'
      | 'workflow_mismatch'
      | 'secret_unreadable'
      | 'calendar_missing',
  ): Promise<void> {
    const changed = await this.deps.deployments
      .update(
        deployment.id,
        { status: 'needs_attention', lastErrorCode: code },
        new Date(this.now()),
      )
      .catch((error: unknown) => {
        this.log(`[n8n] статус шаблона ${deployment.id} не записан: ${String(error)}`);
        return undefined;
      });
    if (!changed || changed.before.status !== 'active') return;
    if (code === 'database_missing' || code === 'fields_rejected' || code === 'calendar_missing') {
      await this.notify(deployment.userId, code, providerOf(deployment));
    } else {
      // Копия в n8n не та или секрет не читается: исправляет команда (снять и включить шаблон).
      this.log(`[n8n] шаблон ${deployment.id}: ${code} — нужно снять и включить заново`);
    }
  }

  /**
   * amoCRM отказал не из-за данных (402 — подписка, 403 — доступ): заявки ждут, владельцу — одно
   * уведомление, пока код у шаблона не сменится (удачная запись его снимает).
   */
  private async amocrmBlocked(
    deployment: AutomationDeployment,
    code: 'amocrm_unpaid' | 'amocrm_forbidden',
  ): Promise<void> {
    const changed = await this.deps.deployments
      .update(deployment.id, { lastErrorCode: code }, new Date(this.now()))
      .catch(() => undefined);
    if (!changed || changed.before.lastErrorCode === code) return;
    await this.notify(deployment.userId, code, 'amocrm');
  }

  /**
   * Суточный предел писем у агента: владельцу — одно уведомление в сутки. Отметка — код
   * `daily_limit` у шаблона с временем в те же сутки (N8N_GOOGLE_TEMPLATES, 4.1).
   */
  private async dailyLimitReached(deployment: AutomationDeployment): Promise<void> {
    const now = this.now();
    const daySince = startOfDayIn(this.deps.timeZoneOf?.(deployment.userId) ?? null, now);
    const changed = await this.deps.deployments
      .update(deployment.id, { lastErrorCode: 'daily_limit' }, new Date(now))
      .catch(() => undefined);
    if (!changed) return;
    const before = changed.before;
    if (
      before.lastErrorCode === 'daily_limit' &&
      Date.parse(before.lastErrorAt ?? '') >= daySince
    ) {
      return;
    }
    this.log(`[n8n] Gmail: у агента ${deployment.solutionId} лимит писем на сегодня`);
    await this.notify(deployment.userId, 'daily_limit', 'google');
  }

  // --- одна попытка ------------------------------------------------------------------------

  /** Новая заявка: исполнение на каждый шаблон агента и попытка сразу. Ошибки — только в лог. */
  async onLeadCreated(lead: { id: string; ownerId: string; solutionId: string }): Promise<void> {
    if (!this.available(lead.ownerId)) return;
    const journal = this.deps.journal();
    if (!journal) return;
    const deployments = this.deps.deployments
      .liveOf(lead.solutionId)
      .filter(
        (deployment) =>
          deployment.userId === lead.ownerId &&
          deployment.status !== 'pending' &&
          this.templateOpen(deployment, lead.ownerId),
      );
    for (const deployment of deployments) {
      try {
        const { created, effect } = await journal.start({
          userId: lead.ownerId,
          solutionId: lead.solutionId,
          leadId: lead.id,
          subject: deliverySubject(deployment.id, lead.id),
          ...stepAuthority(deployment),
        });
        if (created && effect) await this.attempt(effect);
      } catch (error) {
        this.log(
          `[n8n] заявка ${lead.id}, шаблон ${deployment.id}: запуск не начат: ${String(error)}`,
        );
      }
    }
  }

  /** Попытка шага в статусе `reserved`. `afterRefresh` — повтор после обновления токена Notion. */
  async attempt(effect: DeliveryEffect, afterRefresh = false): Promise<void> {
    const journal = this.deps.journal();
    const source = this.deps.leads();
    if (!journal || !source || effect.status !== 'reserved') return;
    const key = `${effect.executionId}:${effect.stepKey}`;
    if (this.busy.has(key)) return;
    this.busy.add(key);
    try {
      await this.run(journal, source, effect, afterRefresh);
    } finally {
      this.busy.delete(key);
    }
  }

  private async run(
    journal: DeliveryJournal,
    source: LeadSource,
    effect: DeliveryEffect,
    afterRefresh: boolean,
  ): Promise<void> {
    const failBefore = (meta: DeliveryMeta) => journal.fail(effect, meta);
    const subject = parseSubject(effect.leadId);
    const deployment = subject ? this.deps.deployments.get(subject.deploymentId) : undefined;
    if (!subject || !deployment || deployment.userId !== effect.userId) {
      await failBefore({ code: 'template_removed', retry: false });
      return;
    }
    if (deployment.status !== 'active') {
      const code =
        deployment.status === 'needs_attention'
          ? (deployment.lastErrorCode ?? 'needs_attention')
          : deployment.status === 'paused'
            ? 'paused'
            : 'template_removed';
      await failBefore({ code, retry: false });
      return;
    }
    const connection = this.deps.connections.get(deployment.connectionId);
    if (
      !connection ||
      connection.userId !== effect.userId ||
      connection.status === 'disconnected'
    ) {
      await failBefore({ code: 'disconnected', retry: false });
      return;
    }
    if (connection.status !== 'connected') {
      await failBefore({ code: 'reconnect_required', retry: false });
      return;
    }
    this.connectionNoticed.delete(connection.id);
    if (!this.tierActive(effect.userId)) {
      this.tierWaiting.add(effect.userId);
      await failBefore({ code: 'tier_inactive', retry: false });
      return;
    }
    const lead = await source.getLead(effect.userId, subject.leadId);
    if (!lead || lead.solutionId !== deployment.solutionId) {
      await failBefore({ code: 'lead_missing', retry: false });
      return;
    }
    const n8n = this.deps.n8n();
    if (!n8n) {
      await failBefore({ code: 'n8n_not_configured', retry: false });
      return;
    }
    const provider = providerOf(deployment);
    if (!this.templateOpen(deployment, effect.userId)) {
      await failBefore({ code: 'feature_off', retry: false });
      return;
    }
    const gmail = sendsMessage(deployment);
    let fields: NotionLeadFields | GoogleCalendarLeadFields | GmailLeadFields | AmocrmLeadFields;
    try {
      fields = gmail
        ? parseGmailFields(deployment.fields)
        : provider === 'google'
          ? parseGoogleCalendarFields(deployment.fields)
          : provider === 'amocrm'
            ? parseAmocrmFields(deployment.fields)
            : parseNotionLeadFields(deployment.fields);
    } catch {
      await failBefore({ code: 'fields_invalid', retry: false });
      return;
    }
    let recipient: string | null = null;
    if (gmail) {
      // Письмо только по правилам 4 и 4.1: разрешение выдано, заявка после одобрения, в контакте — адрес.
      if (!grantsOf(connection.scopes).gmail) {
        await failBefore({ code: 'scope_missing', retry: false });
        return;
      }
      if (Date.parse(lead.createdAt) < Date.parse((fields as GmailLeadFields).approvedAt)) {
        await failBefore({ code: 'before_approval', retry: false });
        return;
      }
      recipient = recipientOf(lead.contact);
      if (!recipient) {
        await failBefore({ code: 'no_email', retry: false });
        return;
      }
    }
    const google = provider === 'google' ? this.deps.google?.() : null;
    const amocrm = provider === 'amocrm' ? this.deps.amocrm?.() : null;
    if ((provider === 'google' && !google) || (provider === 'amocrm' && !amocrm)) {
      await failBefore({ code: 'n8n_not_configured', retry: false });
      return;
    }
    const webhook = this.deps.deployments.webhookOf(deployment.id);
    if (!webhook) {
      await this.needsAttention(deployment, 'secret_unreadable');
      await failBefore({ code: 'secret_unreadable', retry: false });
      return;
    }
    if (!(await this.n8nUp(n8n))) {
      if (this.now() - Date.parse(lead.createdAt) > STALE_EVENT_MS) {
        await failBefore({ code: 'stale_event', retry: false });
      }
      // Иначе шаг остаётся `reserved`: обход возьмёт его, когда истечёт аренда.
      return;
    }
    const tokens = google ?? amocrm;
    if (tokens) {
      // Токен в n8n годен ещё 5 минут, иначе Ketner обновит его до запуска (N8N_GOOGLE_TEMPLATES, 1.2;
      // N8N_AMOCRM, 3).
      const ready = await tokens.ensureFresh(connection.id);
      if (ready === 'reconnect_required') {
        await failBefore({ code: 'reconnect_required', retry: false });
        await this.connectionBroken(connection.id, effect.userId, provider);
        return;
      }
      if (ready !== 'refreshed') {
        await failBefore({ code: 'token_unavailable', retry: true });
        return;
      }
    }
    // Адрес аккаунта amoCRM — только из подключения (проверен при OAuth), не из заявки.
    const amocrmHost = amocrm ? amocrm.access(connection.id)?.host : null;
    if (amocrm && !amocrmHost) {
      await failBefore({ code: 'reconnect_required', retry: false });
      await this.connectionBroken(connection.id, effect.userId, provider);
      return;
    }
    const solution = await source.getSolution(effect.userId, lead.solutionId);
    const leadUrl = `${this.deps.siteUrl()}/solutions/${encodeURIComponent(lead.solutionId)}`;
    const payload = gmail
      ? {
          leadId: lead.id,
          raw: buildRawMessage(
            recipient!,
            renderConfirmation({
              ...(fields as GmailLeadFields),
              clientName: lead.name,
              agentName: solution?.name ?? '',
            }),
          ),
        }
      : provider === 'amocrm'
        ? {
            leadId: lead.id,
            host: amocrmHost,
            ...buildAmocrmLead(lead, fields as AmocrmLeadFields, {
              agentName: solution?.name ?? '',
              leadUrl,
            }),
          }
        : provider === 'google'
          ? {
              leadId: lead.id,
              ...buildCalendarLeadEvent(lead, fields as GoogleCalendarLeadFields, {
                agentName: solution?.name ?? '',
                leadUrl,
                timeZone: this.deps.timeZoneOf?.(effect.userId) ?? null,
              }),
            }
          : {
              leadId: lead.id,
              page: buildNotionLeadPage(lead, fields as NotionLeadFields, {
                agentName: solution?.name ?? '',
                leadUrl,
              }),
            };

    let dispatched: DeliveryEffect | null;
    if (gmail) {
      const now = this.now();
      const sent = await journal.dispatchLimited(effect, {
        solutionId: deployment.solutionId,
        recipient: recipient!,
        recipientSince: now - GMAIL_PER_RECIPIENT_WINDOW_MS,
        daySince: startOfDayIn(this.deps.timeZoneOf?.(effect.userId) ?? null, now),
        dailyLimit: GMAIL_DAILY_LIMIT_PER_AGENT,
      });
      if (sent.kind === 'limited' && sent.code === 'daily_limit') {
        await this.dailyLimitReached(deployment);
      }
      dispatched = sent.kind === 'dispatched' ? sent.effect : null;
    } else {
      dispatched = await journal.dispatch(effect);
    }
    if (!dispatched) return;
    // Токен — после `ensureFresh`: прямой запрос идёт с ним, у n8n своя копия.
    const accessToken = this.deps.connections.tokensOf(connection.id)?.accessToken ?? '';
    const outcome = await n8n.runWebhook(webhook.path, webhook.secret, payload, {
      templateId: deployment.templateId,
      accessToken,
    });
    const at = new Date(this.now());
    if (outcome.kind === 'ok') {
      await journal.commit(dispatched, outcome.ref ?? '', { http: 200 });
      await this.deps.deployments
        .update(deployment.id, { ok: true, lastErrorCode: null }, at)
        .catch(() => undefined);
      await this.deps.connections
        .update(connection.id, { ok: true, lastErrorCode: null }, at)
        .catch(() => undefined);
      return;
    }
    if (gmail && outcome.kind === 'unknown') {
      // Письмо могло уйти, а прочитать отправленное нельзя: без повтора, решает владелец (4).
      await journal.markUnknown(dispatched);
      this.log(
        `[n8n] заявка ${lead.id}, шаблон ${deployment.id}: письмо, возможно, не отправлено (${outcome.reason})`,
      );
      // Без статуса n8n отвечает и на истёкший токен: следующий запуск пойдёт с новым.
      if (outcome.reason === 'no_status' && google) await google.refresh(connection.id);
      return;
    }
    if (outcome.kind === 'unknown' && outcome.reason === 'no_status' && google && !afterRefresh) {
      // Google: так n8n отвечает, когда токен истёк (стенд, N8N_GOOGLE_TEMPLATES, 6). Новый токен,
      // сверка по id заявки — и только если события нет, один повтор.
      const handled = await this.recheckAfterRefresh(journal, source, dispatched, google, {
        connectionId: connection.id,
        userId: effect.userId,
        calendarId: (fields as GoogleCalendarLeadFields).calendarId,
        leadId: lead.id,
      });
      if (handled) return;
      await journal.markUnknown(dispatched);
      return;
    }
    if (outcome.kind === 'unknown') {
      await journal.markUnknown(dispatched);
      this.log(
        `[n8n] заявка ${lead.id}, шаблон ${deployment.id}: исход неизвестен (${outcome.reason}), будет сверка`,
      );
      return;
    }
    if (outcome.kind === 'not_ready' || outcome.kind === 'unavailable') {
      // n8n запрос не принял: ничего не отправлено, повтор безопасен.
      this.healthyAt = 0;
      await journal.fail(dispatched, {
        code: outcome.kind === 'not_ready' ? 'n8n_not_ready' : 'n8n_unavailable',
        retry: true,
      });
      return;
    }
    const http = outcome.status ?? undefined;
    const meta = (code: string, retry: boolean): DeliveryMeta => ({
      ...(http ? { http } : {}),
      code,
      retry,
    });
    if (provider === 'google' && outcome.code === 'auth' && outcome.status === 403) {
      // 403: лимит Google — повтор; иначе разрешение снято в аккаунте Google — подключить снова.
      if (outcome.reason && GOOGLE_RATE_REASONS.has(outcome.reason)) {
        await journal.fail(dispatched, meta('rate_limit', true));
        return;
      }
      await journal.fail(dispatched, meta('reconnect_required', false));
      await this.scopeRevoked(connection.id, effect.userId);
      return;
    }
    if (gmail && !['auth', 'rate_limit', 'forbidden'].includes(outcome.code)) {
      // Gmail не принял письмо (адрес, тело) или ответил 5xx: без автоматического повтора — письмо
      // клиенту не должно уйти дважды. «Отправить ещё раз» — у заявки.
      const code = outcome.code === 'provider_5xx' ? 'provider_5xx' : 'provider_rejected';
      await journal.fail(dispatched, meta(code, false));
      await this.deps.deployments
        .update(deployment.id, { lastErrorCode: code }, at)
        .catch(() => undefined);
      return;
    }
    if (provider === 'amocrm') {
      // 402 — подписка amoCRM закончилась, 403 — аккаунт заблокирован или нет прав: ждём владельца.
      if (outcome.status === 402 || outcome.status === 403) {
        const code = outcome.status === 402 ? 'amocrm_unpaid' : 'amocrm_forbidden';
        await journal.fail(dispatched, meta(code, false));
        await this.amocrmBlocked(deployment, code);
        return;
      }
      // Воронку или этап удалили (400/404): выбрать заново.
      if (outcome.code === 'not_found' || outcome.code === 'validation') {
        await journal.fail(dispatched, meta('fields_rejected', false));
        await this.needsAttention(deployment, 'fields_rejected');
        return;
      }
    }
    if (provider === 'google' && outcome.code === 'not_found') {
      await journal.fail(dispatched, meta('calendar_missing', false));
      await this.needsAttention(deployment, 'calendar_missing');
      return;
    }
    if (provider === 'google' && outcome.code === 'validation') {
      // Google не принял тело события — ошибка шаблона, а не данных владельца: без уведомления.
      await journal.fail(dispatched, meta('provider_rejected', false));
      await this.deps.deployments
        .update(deployment.id, { lastErrorCode: 'provider_rejected' }, at)
        .catch(() => undefined);
      return;
    }
    switch (outcome.code) {
      case 'auth': {
        // Сервис не принял access-токен: запись не создана, повтор безопасен.
        const refreshed = afterRefresh
          ? 'unavailable'
          : tokens
            ? await tokens.refresh(connection.id)
            : await this.deps.refresh(connection.id);
        if (refreshed === 'refreshed') {
          const failed = await journal.fail(dispatched, meta('auth', true));
          const again = failed ? await journal.retry(failed) : null;
          if (again) await this.run(journal, source, again, true);
          return;
        }
        if (refreshed === 'reconnect_required') {
          await journal.fail(dispatched, meta('reconnect_required', false));
          await this.connectionBroken(connection.id, effect.userId, provider);
          return;
        }
        await journal.fail(dispatched, meta('auth', true));
        return;
      }
      case 'not_found':
        await journal.fail(dispatched, meta('database_missing', false));
        await this.needsAttention(deployment, 'database_missing');
        return;
      case 'validation':
        await journal.fail(dispatched, meta('fields_rejected', false));
        await this.needsAttention(deployment, 'fields_rejected');
        return;
      case 'forbidden':
        await journal.fail(dispatched, meta('workflow_mismatch', false));
        await this.needsAttention(deployment, 'workflow_mismatch');
        return;
      case 'rate_limit':
      case 'provider_5xx':
        await journal.fail(dispatched, meta(outcome.code, true));
        await this.deps.deployments
          .update(deployment.id, { lastErrorCode: outcome.code }, at)
          .catch(() => undefined);
        return;
      default:
        await journal.fail(dispatched, meta(outcome.code, false));
        await this.deps.deployments
          .update(deployment.id, { lastErrorCode: outcome.code }, at)
          .catch(() => undefined);
    }
  }

  /**
   * Google ответил без статуса: новый токен и сверка сразу. Событие есть — записано; нет — один
   * повтор. `false` — не вышло (токен или сверка): исход остаётся неясным до обычной сверки.
   */
  private async recheckAfterRefresh(
    journal: DeliveryJournal,
    source: LeadSource,
    dispatched: DeliveryEffect,
    google: GoogleTokenSource,
    target: { connectionId: string; userId: string; calendarId: string; leadId: string },
  ): Promise<boolean> {
    const refreshed = await google.refresh(target.connectionId);
    if (refreshed === 'reconnect_required') {
      // Токен не обновить: запрос с прежним токеном Google не принял — события нет.
      await journal.fail(dispatched, { code: 'reconnect_required', retry: false });
      await this.connectionBroken(target.connectionId, target.userId, 'google');
      return true;
    }
    if (refreshed !== 'refreshed') return false;
    let found: string | null;
    try {
      found = await withGoogleToken(this.deps, google, target.connectionId, (token) =>
        findLeadEvent(token, target.calendarId, target.leadId, this.fetchImpl),
      );
    } catch {
      return false;
    }
    if (found) {
      await journal.commit(dispatched, found, { http: 200 });
      return true;
    }
    const failed = await journal.fail(dispatched, { code: 'no_status', retry: true });
    const again = failed ? await journal.retry(failed) : null;
    if (again) await this.run(journal, source, again, true);
    return true;
  }

  /** Неясный исход: есть ли у сервиса запись с этим id заявки (Notion — свойство, Google — событие). */
  async reconcile(effect: DeliveryEffect): Promise<void> {
    const journal = this.deps.journal();
    if (!journal || effect.status !== 'unknown') return;
    if (this.now() - Date.parse(effect.finishedAt ?? '') < RECONCILE_DELAY_MS) return;
    const subject = parseSubject(effect.leadId);
    const deployment = subject ? this.deps.deployments.get(subject.deploymentId) : undefined;
    if (!subject || !deployment || deployment.userId !== effect.userId) return;
    if (sendsMessage(deployment)) return;
    const connection = this.deps.connections.get(deployment.connectionId);
    if (!connection || connection.status !== 'connected') return;
    if (providerOf(deployment) === 'google') {
      await this.reconcileGoogle(journal, effect, deployment, connection.id, subject.leadId);
      return;
    }
    if (providerOf(deployment) === 'amocrm') {
      await this.reconcileAmocrm(journal, effect, connection.id, subject.leadId);
      return;
    }
    let fields: NotionLeadFields;
    try {
      fields = parseNotionLeadFields(deployment.fields);
    } catch {
      return;
    }
    try {
      const pageId = await withNotionToken(this.deps, connection.id, (token) =>
        findNotionLeadPage(
          token,
          fields.databaseId,
          fields.leadIdProperty,
          subject.leadId,
          this.fetchImpl,
        ),
      );
      if (pageId) {
        await journal.commit(effect, pageId, { http: 200 }, RECONCILE_RESOLVER);
      } else {
        await journal.fail(effect, { code: 'not_written', retry: true }, RECONCILE_RESOLVER);
      }
    } catch (error) {
      if (error instanceof DeploymentError && error.code === 'reconnect_required') {
        await this.connectionBroken(connection.id, effect.userId, 'notion');
      } else if (error instanceof NotionApiError && error.code === 'not_found') {
        await this.needsAttention(deployment, 'database_missing');
      }
      // Иначе остаётся `unknown` до следующего обхода.
    }
  }

  private async reconcileAmocrm(
    journal: DeliveryJournal,
    effect: DeliveryEffect,
    connectionId: string,
    leadId: string,
  ): Promise<void> {
    const amocrm = this.deps.amocrm?.();
    if (!amocrm) return;
    try {
      const found = await withAmocrmToken(amocrm, connectionId, (token, host) =>
        findAmocrmLead(host, token, amocrmLeadMark(leadId), this.fetchImpl),
      );
      if (found) {
        await journal.commit(effect, found, { http: 200 }, AMOCRM_RECONCILE_RESOLVER);
      } else {
        await journal.fail(effect, { code: 'not_written', retry: true }, AMOCRM_RECONCILE_RESOLVER);
      }
    } catch (error) {
      if (error instanceof DeploymentError && error.code === 'reconnect_required') {
        await this.connectionBroken(connectionId, effect.userId, 'amocrm');
      }
      // Иначе остаётся `unknown` до следующего обхода.
    }
  }

  private async reconcileGoogle(
    journal: DeliveryJournal,
    effect: DeliveryEffect,
    deployment: AutomationDeployment,
    connectionId: string,
    leadId: string,
  ): Promise<void> {
    const google = this.deps.google?.();
    if (!google) return;
    let fields: GoogleCalendarLeadFields;
    try {
      fields = parseGoogleCalendarFields(deployment.fields);
    } catch {
      return;
    }
    try {
      const eventId = await withGoogleToken(this.deps, google, connectionId, (token) =>
        findLeadEvent(token, fields.calendarId, leadId, this.fetchImpl),
      );
      if (eventId) {
        await journal.commit(effect, eventId, { http: 200 }, GOOGLE_RECONCILE_RESOLVER);
      } else {
        await journal.fail(effect, { code: 'not_written', retry: true }, GOOGLE_RECONCILE_RESOLVER);
      }
    } catch (error) {
      if (error instanceof DeploymentError && error.code === 'reconnect_required') {
        await this.connectionBroken(connectionId, effect.userId, 'google');
      } else if (error instanceof GoogleApiError && error.code === 'insufficient_scope') {
        await this.scopeRevoked(connectionId, effect.userId);
      } else if (error instanceof GoogleApiError && error.code === 'not_found') {
        await this.needsAttention(deployment, 'calendar_missing');
      }
    }
  }

  // --- обход -------------------------------------------------------------------------------

  /** Раз в минуту: шаги с истёкшей арендой, сверка неясных, повтор временных сбоев. */
  async sweep(limit = 50): Promise<number> {
    if (!this.available()) return 0;
    const journal = this.deps.journal();
    if (!journal) return 0;
    let handled = 0;
    for (const effect of await journal.due(this.now(), limit)) {
      if (!this.available(effect.userId)) continue;
      try {
        if (effect.status === 'dispatched') {
          // Процесс умер после отправки: запись могла появиться.
          await journal.markUnknown(effect);
        } else if (effect.status === 'reserved') {
          const renewed = await journal.renewLease(effect);
          if (renewed) await this.attempt(renewed);
        } else if (effect.status === 'unknown') {
          await this.reconcile(effect);
        } else if (effect.status === 'failed') {
          const retried = await journal.retry(effect);
          if (retried) await this.attempt(retried);
        }
        handled += 1;
      } catch (error) {
        this.log(`[n8n] обход: ${effect.executionId}: ${String(error)}`);
      }
    }
    try {
      handled += await this.resumeAfterTier(journal);
    } catch (error) {
      this.log(`[n8n] обход: отправить после продления тарифа: ${String(error)}`);
    }
    return handled;
  }

  /** Тариф снова активен: запуски, ждавшие его, отправляются сами (как у Таблицы). */
  private async resumeAfterTier(journal: DeliveryJournal): Promise<number> {
    if (!this.tierWaitingSeeded) {
      this.tierWaitingSeeded = true;
      for (const userId of this.deps.deployments.owners()) this.tierWaiting.add(userId);
    }
    let resumed = 0;
    for (const userId of [...this.tierWaiting]) {
      if (resumed >= TIER_RESUME_PER_SWEEP) break;
      if (!this.available(userId) || !this.tierActive(userId)) continue;
      const failed = await journal.failed(userId, RESUME_SCAN);
      const waiting = failed.filter((effect) => effect.resultMeta.code === 'tier_inactive');
      let left = waiting.length;
      for (const effect of waiting) {
        if (resumed >= TIER_RESUME_PER_SWEEP) break;
        const subject = parseSubject(effect.leadId);
        if (subject) {
          const result = await this.retryLead(userId, subject.deploymentId, subject.leadId);
          if (result === 'retrying' || result === 'started') resumed += 1;
        }
        left -= 1;
      }
      if (left === 0 && failed.length < RESUME_SCAN) this.tierWaiting.delete(userId);
    }
    if (resumed > 0) this.log(`[n8n] обход: после продления тарифа отправлено заявок: ${resumed}`);
    return resumed;
  }

  // --- владелец ----------------------------------------------------------------------------

  /** Кнопка «повторить» у заявки для одного шаблона. */
  async retryLead(userId: string, deploymentId: string, leadId: string): Promise<N8nRetryResult> {
    const journal = this.deps.journal();
    const source = this.deps.leads();
    if (!journal || !source) return 'not_found';
    const deployment = this.deps.deployments.get(deploymentId);
    if (!deployment || deployment.userId !== userId || deployment.status === 'removed') {
      return 'not_found';
    }
    if (!this.templateOpen(deployment, userId)) return 'not_found';
    if (deployment.status !== 'active') return 'needs_attention';
    const connection = this.deps.connections.get(deployment.connectionId);
    if (!connection || connection.status !== 'connected') return 'not_connected';
    if (!this.tierActive(userId)) return 'tier_inactive';
    const subject = deliverySubject(deploymentId, leadId);
    let latest = await journal.latest(userId, subject);
    if (!latest) {
      const lead = await source.getLead(userId, leadId);
      if (!lead || lead.solutionId !== deployment.solutionId) return 'not_found';
      const { effect } = await journal.start({
        userId,
        solutionId: lead.solutionId,
        leadId,
        subject,
        ...stepAuthority(deployment),
      });
      if (effect?.status === 'reserved') await this.attempt(effect);
      return 'started';
    }
    if (latest.status === 'committed') return 'sent';
    if (latest.status === 'unknown' && sendsMessage(deployment)) {
      // «Отправить ещё раз» у письма с неясным исходом: владелец решил, что оно не дошло. Лимиты
      // проверяются заново — этот шаг в счёт больше не идёт, другие письма на адрес — идут.
      latest = await journal.fail(
        latest,
        { code: OWNER_RESEND_RESOLVER, retry: false },
        OWNER_RESEND_RESOLVER,
      );
      if (!latest) return 'in_progress';
    }
    if (latest.status !== 'failed') return 'in_progress';
    const next =
      latest.attempts < MAX_ATTEMPTS
        ? await journal.retry(latest)
        : await (async () => {
            const stepKey = nextStepKey(latest.stepKey, N8N_DELIVERY);
            return stepKey ? journal.newStep(latest, stepKey) : null;
          })();
    if (!next) return latest.attempts < MAX_ATTEMPTS ? 'in_progress' : 'limit';
    await this.attempt(next);
    return 'retrying';
  }

  /** «Дописать пропущенные»: все заявки, чья отправка шаблонами аккаунта не удалась, по одной. */
  async backfill(userId: string, provider?: N8nProvider): Promise<number> {
    const journal = this.deps.journal();
    if (!journal || !this.tierActive(userId)) return 0;
    let retried = 0;
    for (const effect of await journal.failed(userId, RESUME_SCAN)) {
      if (SKIP_CODES.has(effect.resultMeta.code ?? '')) continue;
      const subject = parseSubject(effect.leadId);
      if (!subject || !this.ofProvider(subject.deploymentId, provider)) continue;
      const result = await this.retryLead(userId, subject.deploymentId, subject.leadId);
      if (result === 'retrying' || result === 'started') retried += 1;
    }
    return retried;
  }

  /** Отметки у заявок в кабинете: по строке на каждый шаблон, который брался за заявку. */
  async states(
    userId: string,
    leadIds: string[],
    provider?: N8nProvider,
  ): Promise<Record<string, N8nLeadDelivery[]>> {
    const journal = this.deps.journal();
    if (!journal || leadIds.length === 0) return {};
    const deployments = this.deps.deployments
      .listOf(userId)
      .filter((deployment) => !provider || providerOf(deployment) === provider);
    const subjects = deployments.flatMap((deployment) =>
      leadIds.map((leadId) => deliverySubject(deployment.id, leadId)),
    );
    const templates = new Map(deployments.map((deployment) => [deployment.id, deployment]));
    const result: Record<string, N8nLeadDelivery[]> = {};
    for (const [subject, effect] of await journal.latestFor(userId, subjects)) {
      const parsed = parseSubject(subject);
      const deployment = parsed ? templates.get(parsed.deploymentId) : undefined;
      if (!parsed || !deployment) continue;
      (result[parsed.leadId] ??= []).push({
        deploymentId: deployment.id,
        templateId: deployment.templateId,
        state: n8nStateOf(effect),
        code: effect.status === 'failed' ? (effect.resultMeta.code ?? null) : null,
        url:
          effect.status === 'committed' && effect.resultRef && !sendsMessage(deployment)
            ? this.resultUrl(deployment, effect.resultRef)
            : null,
      });
    }
    return result;
  }

  /** Ссылка на запись у сервиса: страница Notion, календарь Google, сделка amoCRM. */
  private resultUrl(deployment: AutomationDeployment, ref: string): string | null {
    const provider = providerOf(deployment);
    if (provider === 'google') return GOOGLE_CALENDAR_URL;
    if (provider === 'amocrm') {
      const host = this.deps.amocrm?.()?.access(deployment.connectionId)?.host;
      return host ? amocrmLeadUrl(host, ref) : null;
    }
    return notionPageUrl(ref);
  }

  /** Сколько заявок не отправлено шаблонами (кнопка «Дописать пропущенные»). */
  async pending(userId: string, provider?: N8nProvider): Promise<number> {
    const journal = this.deps.journal();
    if (!journal) return 0;
    const failed = (await journal.failed(userId, RESUME_SCAN)).filter(
      (effect) => !SKIP_CODES.has(effect.resultMeta.code ?? ''),
    );
    if (!provider) return failed.length;
    return failed.filter((effect) => {
      const subject = parseSubject(effect.leadId);
      return subject !== null && this.ofProvider(subject.deploymentId, provider);
    }).length;
  }

  /** Шаблон у агента этого провайдера (без провайдера — любой). */
  private ofProvider(deploymentId: string, provider: N8nProvider | undefined): boolean {
    if (!provider) return true;
    const deployment = this.deps.deployments.get(deploymentId);
    return deployment !== undefined && providerOf(deployment) === provider;
  }
}

/** Провайдер шаблона у агента (по каталогу); неизвестный шаблон — как прежде, Notion. */
export function providerOf(deployment: Pick<AutomationDeployment, 'templateId'>): N8nProvider {
  return templateSpec(deployment.templateId)?.provider ?? 'notion';
}

/** Шаблон отправляет письмо клиенту (`message.send`). */
export function sendsMessage(deployment: Pick<AutomationDeployment, 'templateId'>): boolean {
  return templateSpec(deployment.templateId)?.action === MESSAGE_SEND_ACTION;
}

/**
 * Действие шага и кто его разрешил: письмо Gmail — `message.send` с одобрения текста владельцем
 * (SQL 0019), остальное — по умолчанию журнала (`record.create_external`, `risk_low`).
 */
export function stepAuthority(deployment: Pick<AutomationDeployment, 'id' | 'templateId'>): {
  action?: string;
  authorizedBy?: string;
} {
  return sendsMessage(deployment)
    ? { action: MESSAGE_SEND_ACTION, authorizedBy: `template_approval:${deployment.id}` }
    : {};
}

export function n8nStateOf(effect: DeliveryEffect): N8nLeadState {
  if (effect.status === 'committed') return 'sent';
  if (effect.status === 'unknown' && effect.action === MESSAGE_SEND_ACTION) return 'unknown';
  if (effect.status === 'failed' && SKIP_CODES.has(effect.resultMeta.code ?? '')) {
    return 'skipped';
  }
  if (effect.status !== 'failed' || !isFinalFailure(effect)) return 'sending';
  return effect.resultMeta.code && WAITING_CODES.has(effect.resultMeta.code) ? 'waiting' : 'failed';
}
