/**
 * Шаблон n8n у агента (docs/N8N_TEMPLATES.md, 1.3 и 4; шаг 5b): включение, смена полей, снятие.
 *
 * - Включение: поля владельца по схеме → база Notion существует и свойства нужных типов → строка
 *   `pending` → копия одобренного JSON в n8n (`instantiateTemplate`) → включение копии → `active`.
 *   Любой сбой после создания копии — копия удаляется (n8n недоступен — в очередь очистки), строка
 *   снимается. Поля в копию не попадают: это данные запуска, поэтому смена базы копию не трогает.
 * - Снятие: копия удаляется в n8n, строка остаётся `removed` (история запусков в журнале).
 * - Отключение Notion: сначала снимаются все шаблоны подключения. Удаление аккаунта: копии
 *   удаляются, строки — до строк подключений (ON DELETE RESTRICT).
 * - Удаление агента: база удаляет строки каскадом, триггер 0018 ставит копии в очередь очистки; в
 *   памяти — то же вручную.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type { Solution } from '../builder/types.js';
import { N8nApiError, type AutomationEngine } from './adapter.js';
import {
  N8N_TEMPLATES,
  TemplateFieldsError,
  leadCalendarName,
  loadTemplateDefinition,
  parseAmocrmOwnerFields,
  parseGmailOwnerFields,
  parseGoogleCalendarOwnerFields,
  parseNotionLeadFields,
  storedAmocrmFields,
  storedGmailFields,
  storedGoogleCalendarFields,
  type GoogleCalendarOwnerFields,
  type NotionLeadFields,
  type N8nTemplateSpec,
  type TemplateLanguage,
} from './catalogue.js';
import {
  CALENDAR_ID,
  GoogleApiError,
  createLeadCalendar,
  leadCalendarExists,
} from './google-calendar-api.js';
import { grantsOf } from './google-oauth.js';
import { gmailTemplateEnabledFor, templateApprovalInMigrations } from './google-switch.js';
import {
  confirmationText,
  previewClientName,
  renderConfirmation,
  type Confirmation,
  type GmailOwnerFields,
} from './gmail-message.js';
import type { IntegrationConnection, IntegrationConnectionStore } from './connection-store.js';
import type { AutomationDeployment, AutomationDeploymentStore } from './deployment-store.js';
import {
  NotionApiError,
  retrieveNotionDatabase,
  searchNotionDatabases,
  type NotionDatabaseSummary,
} from './notion-api.js';
import { credentialNameOf, type RefreshResult } from './notion-connections.js';
import { AmocrmApiError, listAmocrmPipelines, type AmocrmPipeline } from './amocrm-api.js';
import { deleteOrQueue, type N8nPurgeQueue, type N8nPurgeReason } from './purge.js';
import { instantiateTemplate } from './template.js';

export type DeploymentErrorCode =
  | 'template_unknown'
  | 'solution_not_found'
  | 'not_connected'
  | 'reconnect_required'
  | 'fields_invalid'
  | 'database_not_found'
  | 'notion_unavailable'
  /** Google: разрешение на Календарь не выдано в согласии. */
  | 'scope_missing'
  /** Gmail: письмо, которое показали владельцу, не совпадает с тем, что уйдёт (сменились поля). */
  | 'preview_changed'
  /** Gmail: миграции 0019 нет в списке миграций — письма по шаблону не записать в журнал. */
  | 'approval_unavailable'
  | 'google_unavailable'
  /** amoCRM не ответил или отказал (не 401). */
  | 'amocrm_unavailable'
  | 'n8n_unavailable'
  | 'not_configured'
  | 'storage_failed'
  | 'not_found';

export class DeploymentError extends Error {
  constructor(
    readonly code: DeploymentErrorCode,
    /** Для `fields_invalid` — какое поле. */
    readonly field?: string,
  ) {
    super(`n8n deployment: ${code}${field ? ` (${field})` : ''}`);
    this.name = 'DeploymentError';
  }
}

export interface DeploymentsDeps {
  deployments: AutomationDeploymentStore;
  connections: IntegrationConnectionStore;
  n8n: () => AutomationEngine | null;
  purge: () => N8nPurgeQueue;
  /** Обновление пары токенов Notion (n8n/notion-connections.ts) — при ответе Notion 401. */
  refresh: (connectionId: string) => Promise<RefreshResult>;
  /** Токен Google (n8n/google-connections.ts); без него шаблоны Google не включаются. */
  google?: () => GoogleTokenSource | null;
  /** Токен amoCRM (n8n/amocrm-connections.ts); без него шаблон amoCRM не включается. */
  amocrm?: () => AmocrmTokenSource | null;
  /** Часовой пояс владельца для нового календаря. */
  timeZoneOf?: (userId: string) => string | null;
  getSolution: (userId: string, solutionId: string) => Promise<Solution | null>;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  /** Часы (время одобрения письма Gmail). */
  now?: () => number;
}

/** Типы свойств базы Notion для полей «Заявка → Notion». */
const PROPERTY_TYPES: Record<Exclude<keyof NotionLeadFields, 'databaseId'>, string> = {
  titleProperty: 'title',
  leadIdProperty: 'rich_text',
  contactProperty: 'rich_text',
  questionProperty: 'rich_text',
  agentProperty: 'rich_text',
  linkProperty: 'url',
};

const SAFE_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Имя и код ошибки для лога — без текста сообщения (в нём бывают адреса, токены, данные заявки).
 * Например `Error ENOENT`, `PostgresError 23505`.
 */
export function errorKind(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const name = SAFE_TOKEN.test(error.name) ? error.name : 'Error';
  const raw = (error as { code?: unknown }).code;
  const code =
    (typeof raw === 'string' || typeof raw === 'number') && SAFE_TOKEN.test(String(raw))
      ? ` ${raw}`
      : '';
  return `${name}${code}`;
}

export function templateSpec(templateId: string): N8nTemplateSpec | undefined {
  return N8N_TEMPLATES.find((spec) => spec.id === templateId);
}

/**
 * Запрос к Notion с access-токеном подключения. Notion ответил 401 — пара токенов обновляется
 * (n8n/notion-connections.ts) и запрос повторяется один раз.
 */
export async function withNotionToken<T>(
  deps: Pick<DeploymentsDeps, 'connections' | 'refresh'>,
  connectionId: string,
  run: (token: string) => Promise<T>,
): Promise<T> {
  const token = deps.connections.tokensOf(connectionId)?.accessToken;
  if (!token) throw new DeploymentError('reconnect_required');
  try {
    return await run(token);
  } catch (error) {
    if (!(error instanceof NotionApiError) || error.code !== 'unauthorized') throw error;
  }
  const refreshed = await deps.refresh(connectionId);
  if (refreshed === 'reconnect_required') throw new DeploymentError('reconnect_required');
  const fresh = deps.connections.tokensOf(connectionId)?.accessToken;
  if (refreshed !== 'refreshed' || !fresh) throw new DeploymentError('notion_unavailable');
  try {
    return await run(fresh);
  } catch (error) {
    if (error instanceof NotionApiError && error.code === 'unauthorized') {
      throw new DeploymentError('reconnect_required');
    }
    throw error;
  }
}

export interface GoogleTokenSource {
  ensureFresh(connectionId: string): Promise<RefreshResult>;
  refresh(connectionId: string): Promise<RefreshResult>;
}

/**
 * Запрос к Google с access-токеном подключения: токен годен ещё 5 минут (иначе Ketner его обновит),
 * Google ответил 401 — токен обновляется и запрос повторяется один раз.
 */
export async function withGoogleToken<T>(
  deps: Pick<DeploymentsDeps, 'connections'>,
  google: GoogleTokenSource,
  connectionId: string,
  run: (token: string) => Promise<T>,
): Promise<T> {
  const ready = await google.ensureFresh(connectionId);
  if (ready === 'reconnect_required') throw new DeploymentError('reconnect_required');
  const token = deps.connections.tokensOf(connectionId)?.accessToken;
  if (!token) throw new DeploymentError('reconnect_required');
  try {
    return await run(token);
  } catch (error) {
    if (!(error instanceof GoogleApiError) || error.code !== 'unauthorized') throw error;
  }
  const refreshed = await google.refresh(connectionId);
  if (refreshed === 'reconnect_required') throw new DeploymentError('reconnect_required');
  const fresh = deps.connections.tokensOf(connectionId)?.accessToken;
  if (refreshed !== 'refreshed' || !fresh) throw new DeploymentError('google_unavailable');
  try {
    return await run(fresh);
  } catch (error) {
    if (error instanceof GoogleApiError && error.code === 'unauthorized') {
      throw new DeploymentError('reconnect_required');
    }
    throw error;
  }
}

/** Токен amoCRM: как у Google, плюс адрес аккаунта для прямых запросов Ketner. */
export interface AmocrmTokenSource extends GoogleTokenSource {
  access(connectionId: string): { accessToken: string; host: string } | null;
}

/**
 * Запрос к amoCRM с access-токеном подключения: токен годен ещё 5 минут (иначе Ketner обновит
 * пару), amoCRM ответил 401 — пара обновляется и запрос повторяется один раз.
 */
export async function withAmocrmToken<T>(
  amocrm: AmocrmTokenSource,
  connectionId: string,
  run: (token: string, host: string) => Promise<T>,
): Promise<T> {
  const ready = await amocrm.ensureFresh(connectionId);
  if (ready === 'reconnect_required') throw new DeploymentError('reconnect_required');
  const first = amocrm.access(connectionId);
  if (!first) throw new DeploymentError('reconnect_required');
  try {
    return await run(first.accessToken, first.host);
  } catch (error) {
    if (!(error instanceof AmocrmApiError) || error.code !== 'unauthorized') throw error;
  }
  const refreshed = await amocrm.refresh(connectionId);
  if (refreshed === 'reconnect_required') throw new DeploymentError('reconnect_required');
  const fresh = amocrm.access(connectionId);
  if (refreshed !== 'refreshed' || !fresh) throw new DeploymentError('amocrm_unavailable');
  try {
    return await run(fresh.accessToken, fresh.host);
  } catch (error) {
    if (error instanceof AmocrmApiError && error.code === 'unauthorized') {
      throw new DeploymentError('reconnect_required');
    }
    throw error;
  }
}

/** Как включить шаблон: язык текстов (название календаря, событие) — язык кабинета. */
export interface EnableOptions {
  language?: TemplateLanguage;
  /**
   * Gmail: текст письма (тема и тело), который владелец увидел и одобрил кнопкой «Включить и
   * отправлять это письмо». Должен совпасть с текстом по полям — иначе `preview_changed`.
   */
  approvedText?: string;
}

/** Письмо, которое увидит владелец перед включением (имя клиента — пример). */
export interface GmailPreview extends Confirmation {
  text: string;
}

export interface Deployments {
  /** Базы Notion, к которым владелец дал доступ (выбор базы в кабинете). */
  databases(userId: string): Promise<NotionDatabaseSummary[]>;
  /** Воронки и этапы amoCRM (выбор в кабинете). */
  amocrmPipelines(userId: string): Promise<AmocrmPipeline[]>;
  /** Текст письма Gmail для показа владельцу перед одобрением. */
  gmailPreview(
    userId: string,
    solutionId: string,
    fields: unknown,
    language: TemplateLanguage,
  ): Promise<GmailPreview>;
  /** Включить шаблон у агента или сменить поля включённого. */
  enable(
    userId: string,
    solutionId: string,
    templateId: string,
    fields: unknown,
    options?: EnableOptions,
  ): Promise<AutomationDeployment>;
  disable(userId: string, deploymentId: string): Promise<AutomationDeployment | undefined>;
  /** Перед отключением подключения: снять все его шаблоны. */
  removeForConnection(connectionId: string): Promise<number>;
  /** Удаление аккаунта: копии в n8n и строки шаблонов. */
  eraseAccount(userId: string): Promise<{ rows: number; n8nDeleted: number; queued: number }>;
  /** Агент удалён. */
  forgetSolution(userId: string, solutionId: string): Promise<number>;
}

export function createDeployments(deps: DeploymentsDeps): Deployments {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const fetchImpl = deps.fetchImpl ?? fetch;

  const activeConnection = (userId: string, provider: IntegrationConnection['provider']) => {
    const connection = deps.connections.activeOf(userId, provider);
    if (!connection) throw new DeploymentError('not_connected');
    if (connection.status !== 'connected' || !connection.n8nCredentialId) {
      throw new DeploymentError('reconnect_required');
    }
    return connection;
  };

  const notionError = (error: unknown): never => {
    if (error instanceof DeploymentError) throw error;
    if (error instanceof NotionApiError && error.code === 'not_found') {
      throw new DeploymentError('database_not_found');
    }
    throw new DeploymentError('notion_unavailable');
  };

  /** База существует, и у каждого выбранного свойства нужный тип. */
  const checkDatabase = async (connectionId: string, fields: NotionLeadFields) => {
    let database: NotionDatabaseSummary;
    try {
      database = await withNotionToken(deps, connectionId, (token) =>
        retrieveNotionDatabase(token, fields.databaseId, fetchImpl),
      );
    } catch (error) {
      return notionError(error);
    }
    for (const [field, type] of Object.entries(PROPERTY_TYPES)) {
      const name = fields[field as keyof NotionLeadFields];
      if (name === undefined) continue;
      if (database.properties[name] !== type) throw new DeploymentError('fields_invalid', field);
    }
  };

  const removeWorkflow = async (
    deployment: AutomationDeployment,
    reason: N8nPurgeReason,
  ): Promise<boolean> => {
    if (!deployment.n8nWorkflowId) return true;
    return deleteOrQueue(
      deps.n8n(),
      deps.purge(),
      'workflow',
      deployment.n8nWorkflowId,
      reason,
      log,
    );
  };

  const create = async (
    userId: string,
    solutionId: string,
    spec: N8nTemplateSpec,
    connection: IntegrationConnection,
    fields: Record<string, string>,
  ): Promise<AutomationDeployment> => {
    const n8n = deps.n8n();
    if (!n8n) throw new DeploymentError('not_configured');
    let row: AutomationDeployment;
    try {
      row = await deps.deployments.create({
        userId,
        solutionId,
        templateId: spec.id,
        templateVersion: spec.version,
        connectionId: connection.id,
        fields,
      });
    } catch (error) {
      log(
        `[n8n] шаблон ${spec.id} у агента ${solutionId}: строка не создана (${errorKind(error)})`,
      );
      throw new DeploymentError('storage_failed');
    }
    const webhook = { path: randomUUID(), secret: randomBytes(32).toString('base64url') };
    let workflowId: string | null = null;
    try {
      const definition = instantiateTemplate(loadTemplateDefinition(spec), spec, {
        workflowName: `ketner-${row.id}`,
        webhookId: randomUUID(),
        webhookPath: webhook.path,
        webhookSecret: webhook.secret,
        credentialId: connection.n8nCredentialId!,
        credentialName: credentialNameOf(connection.id),
      });
      workflowId = await n8n.createWorkflow(definition);
      await n8n.activateWorkflow(workflowId);
      const active = await deps.deployments.activate(row.id, {
        n8nWorkflowId: workflowId,
        webhook,
      });
      if (!active) throw new DeploymentError('storage_failed');
      log(`[n8n] шаблон ${spec.id} включён у агента ${solutionId} (${row.id})`);
      return active;
    } catch (error) {
      // Копия без строки Ketner не должна остаться в n8n.
      if (workflowId) {
        await deleteOrQueue(n8n, deps.purge(), 'workflow', workflowId, 'n8n_unavailable', log);
      }
      await deps.deployments.markRemoved(row.id).catch(() => undefined);
      const code =
        error instanceof DeploymentError
          ? error.code
          : error instanceof N8nApiError
            ? 'n8n_unavailable'
            : 'storage_failed';
      // Непредвиденный сбой: в лог — имя и код ошибки (без текста: в нём могут быть данные).
      const cause =
        error instanceof DeploymentError || error instanceof N8nApiError
          ? ''
          : ` (${errorKind(error)})`;
      log(`[n8n] шаблон ${spec.id} у агента ${solutionId} не включён: ${code}${cause}`);
      throw new DeploymentError(code);
    }
  };

  const googleError = (error: unknown): never => {
    if (error instanceof DeploymentError) throw error;
    if (error instanceof GoogleApiError && error.code === 'insufficient_scope') {
      throw new DeploymentError('reconnect_required');
    }
    throw new DeploymentError('google_unavailable');
  };

  /**
   * Календарь для заявок: свой прежний, иначе тот, в который уже пишут другие агенты этого
   * подключения (один календарь на подключение), иначе новый. Удалённый владельцем — пропускается.
   */
  const leadCalendar = async (
    google: GoogleTokenSource,
    connection: IntegrationConnection,
    own: string | undefined,
    language: TemplateLanguage,
  ): Promise<string> => {
    const candidates = [
      own,
      ...deps.deployments
        .liveFor(connection.id)
        .filter((deployment) => deployment.templateId === 'lead_to_google_calendar')
        .map((deployment) => deployment.fields.calendarId),
    ].filter((id): id is string => typeof id === 'string' && CALENDAR_ID.test(id));
    try {
      return await withGoogleToken(deps, google, connection.id, async (token) => {
        for (const id of [...new Set(candidates)].slice(0, 3)) {
          if (await leadCalendarExists(token, id, fetchImpl)) return id;
        }
        const timeZone = deps.timeZoneOf?.(connection.userId) ?? null;
        const created = await createLeadCalendar(
          token,
          leadCalendarName(language),
          timeZone,
          fetchImpl,
        );
        log(`[n8n] Google: создан календарь для заявок подключения ${connection.id}`);
        return created;
      });
    } catch (error) {
      return googleError(error);
    }
  };

  const enableCalendar = async (
    userId: string,
    solutionId: string,
    spec: N8nTemplateSpec,
    owner: GoogleCalendarOwnerFields,
    options: EnableOptions,
  ): Promise<AutomationDeployment> => {
    const google = deps.google?.();
    if (!google) throw new DeploymentError('not_configured');
    const connection = activeConnection(userId, 'google');
    if (!grantsOf(connection.scopes).calendar) throw new DeploymentError('scope_missing');
    const existing = deps.deployments
      .liveOf(solutionId)
      .find((deployment) => deployment.templateId === spec.id && deployment.userId === userId);
    const language =
      options.language ?? (existing?.fields.language === 'en' ? 'en' : ('ru' as const));
    const calendarId = await leadCalendar(
      google,
      connection,
      existing?.connectionId === connection.id ? existing.fields.calendarId : undefined,
      language,
    );
    const fields = storedGoogleCalendarFields({ ...owner, calendarId, language });
    if (existing && existing.status !== 'pending' && existing.connectionId === connection.id) {
      let updated: AutomationDeployment | undefined;
      try {
        updated = await deps.deployments.setFields(existing.id, fields);
      } catch {
        throw new DeploymentError('storage_failed');
      }
      if (!updated) throw new DeploymentError('not_found');
      return updated;
    }
    if (existing) {
      // Прерванное включение или шаблон на прежнем подключении: снимаем и включаем заново.
      await removeWorkflow(existing, 'n8n_unavailable');
      await deps.deployments.markRemoved(existing.id).catch(() => undefined);
    }
    return create(userId, solutionId, spec, connection, fields);
  };

  const amocrmPipelines = async (userId: string): Promise<AmocrmPipeline[]> => {
    const amocrm = deps.amocrm?.();
    if (!amocrm) throw new DeploymentError('not_configured');
    const connection = activeConnection(userId, 'amocrm');
    try {
      return await withAmocrmToken(amocrm, connection.id, (token, host) =>
        listAmocrmPipelines(host, token, fetchImpl),
      );
    } catch (error) {
      if (error instanceof DeploymentError) throw error;
      throw new DeploymentError('amocrm_unavailable');
    }
  };

  const enableAmocrm = async (
    userId: string,
    solutionId: string,
    spec: N8nTemplateSpec,
    rawFields: unknown,
    options: EnableOptions,
  ): Promise<AutomationDeployment> => {
    let owner: { pipelineId: number; statusId: number };
    try {
      owner = parseAmocrmOwnerFields(rawFields);
    } catch (error) {
      throw new DeploymentError(
        'fields_invalid',
        error instanceof TemplateFieldsError ? error.field : '*',
      );
    }
    const connection = activeConnection(userId, 'amocrm');
    // Воронка и этап — только из списков этого аккаунта.
    const pipeline = (await amocrmPipelines(userId)).find((item) => item.id === owner.pipelineId);
    if (!pipeline) throw new DeploymentError('fields_invalid', 'pipelineId');
    if (!pipeline.stages.some((stage) => stage.id === owner.statusId)) {
      throw new DeploymentError('fields_invalid', 'statusId');
    }
    const existing = deps.deployments
      .liveOf(solutionId)
      .find((deployment) => deployment.templateId === spec.id && deployment.userId === userId);
    const language =
      options.language ?? (existing?.fields.language === 'en' ? 'en' : ('ru' as const));
    const fields = storedAmocrmFields({ ...owner, language });
    if (existing && existing.status !== 'pending' && existing.connectionId === connection.id) {
      let updated: AutomationDeployment | undefined;
      try {
        updated = await deps.deployments.setFields(existing.id, fields);
      } catch {
        throw new DeploymentError('storage_failed');
      }
      if (!updated) throw new DeploymentError('not_found');
      return updated;
    }
    if (existing) {
      await removeWorkflow(existing, 'n8n_unavailable');
      await deps.deployments.markRemoved(existing.id).catch(() => undefined);
    }
    return create(userId, solutionId, spec, connection, fields);
  };

  const ownSolution = async (userId: string, solutionId: string) => {
    const solution = await deps.getSolution(userId, solutionId);
    if (!solution || solution.ownerId !== userId) throw new DeploymentError('solution_not_found');
    return solution;
  };

  const gmailOwnerFields = (raw: unknown): GmailOwnerFields => {
    try {
      return parseGmailOwnerFields(raw);
    } catch (error) {
      throw new DeploymentError(
        'fields_invalid',
        error instanceof TemplateFieldsError ? error.field : '*',
      );
    }
  };

  const previewOf = (
    owner: GmailOwnerFields,
    language: TemplateLanguage,
    agentName: string,
  ): GmailPreview => {
    const confirmation = renderConfirmation({
      ...owner,
      language,
      clientName: previewClientName(language),
      agentName,
    });
    return { ...confirmation, text: confirmationText(confirmation) };
  };

  /**
   * «Подтверждение клиенту из Gmail»: одобрение владельцем — это включение с тем текстом, что он
   * видел. Новый текст или подпись — новое одобрение (`approvedAt`); заявки до него писем не получают.
   */
  const enableGmail = async (
    userId: string,
    solution: Solution,
    spec: N8nTemplateSpec,
    owner: GmailOwnerFields,
    options: EnableOptions,
  ): Promise<AutomationDeployment> => {
    if (!templateApprovalInMigrations() || !gmailTemplateEnabledFor(userId)) {
      throw new DeploymentError('approval_unavailable');
    }
    if (!deps.google?.()) throw new DeploymentError('not_configured');
    const connection = activeConnection(userId, 'google');
    if (!grantsOf(connection.scopes).gmail) throw new DeploymentError('scope_missing');
    const language = options.language ?? 'ru';
    const preview = previewOf(owner, language, solution.name);
    if (options.approvedText !== preview.text) throw new DeploymentError('preview_changed');
    const fields = storedGmailFields({
      ...owner,
      language,
      approvedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    });
    const existing = deps.deployments
      .liveOf(solution.id)
      .find((deployment) => deployment.templateId === spec.id && deployment.userId === userId);
    if (existing && existing.status !== 'pending' && existing.connectionId === connection.id) {
      let updated: AutomationDeployment | undefined;
      try {
        updated = await deps.deployments.setFields(existing.id, fields);
      } catch {
        throw new DeploymentError('storage_failed');
      }
      if (!updated) throw new DeploymentError('not_found');
      log(`[n8n] Gmail: владелец одобрил новый текст письма (${existing.id})`);
      return updated;
    }
    if (existing) {
      await removeWorkflow(existing, 'n8n_unavailable');
      await deps.deployments.markRemoved(existing.id).catch(() => undefined);
    }
    return create(userId, solution.id, spec, connection, fields);
  };

  return {
    async gmailPreview(userId, solutionId, rawFields, language) {
      if (!gmailTemplateEnabledFor(userId)) throw new DeploymentError('approval_unavailable');
      const solution = await ownSolution(userId, solutionId);
      return previewOf(gmailOwnerFields(rawFields), language, solution.name);
    },

    amocrmPipelines,

    async databases(userId) {
      const connection = activeConnection(userId, 'notion');
      try {
        return await withNotionToken(deps, connection.id, (token) =>
          searchNotionDatabases(token, fetchImpl),
        );
      } catch (error) {
        return notionError(error);
      }
    },

    async enable(userId, solutionId, templateId, rawFields, options = {}) {
      const spec = templateSpec(templateId);
      if (
        !spec ||
        (spec.provider !== 'notion' && spec.provider !== 'google' && spec.provider !== 'amocrm')
      ) {
        throw new DeploymentError('template_unknown');
      }
      const solution = await ownSolution(userId, solutionId);
      if (spec.provider === 'amocrm') {
        return enableAmocrm(userId, solution.id, spec, rawFields, options);
      }
      if (spec.action === 'message.send') {
        return enableGmail(userId, solution, spec, gmailOwnerFields(rawFields), options);
      }
      if (spec.provider === 'google') {
        let owner: GoogleCalendarOwnerFields;
        try {
          owner = parseGoogleCalendarOwnerFields(rawFields);
        } catch (error) {
          throw new DeploymentError(
            'fields_invalid',
            error instanceof TemplateFieldsError ? error.field : '*',
          );
        }
        return enableCalendar(userId, solutionId, spec, owner, options);
      }
      let fields: NotionLeadFields;
      try {
        fields = parseNotionLeadFields(rawFields);
      } catch (error) {
        throw new DeploymentError(
          'fields_invalid',
          error instanceof TemplateFieldsError ? error.field : '*',
        );
      }
      const connection = activeConnection(userId, spec.provider);
      await checkDatabase(connection.id, fields);
      const plain = { ...fields } as unknown as Record<string, string>;
      const existing = deps.deployments
        .liveOf(solutionId)
        .find((deployment) => deployment.templateId === spec.id && deployment.userId === userId);
      if (existing && existing.status !== 'pending') {
        let updated: AutomationDeployment | undefined;
        try {
          updated = await deps.deployments.setFields(existing.id, plain);
        } catch {
          throw new DeploymentError('storage_failed');
        }
        if (!updated) throw new DeploymentError('not_found');
        return updated;
      }
      if (existing) {
        // Прерванное включение (процесс умер между строкой и копией): копии нет — строку снимаем.
        await deps.deployments.markRemoved(existing.id).catch(() => undefined);
      }
      return create(userId, solutionId, spec, connection, plain);
    },

    async disable(userId, deploymentId) {
      const deployment = deps.deployments.get(deploymentId);
      if (!deployment || deployment.userId !== userId || deployment.status === 'removed') {
        return undefined;
      }
      await removeWorkflow(deployment, 'n8n_unavailable');
      const removed = await deps.deployments.markRemoved(deploymentId);
      log(`[n8n] шаблон ${deployment.templateId} снят у агента ${deployment.solutionId}`);
      return removed;
    },

    async removeForConnection(connectionId) {
      let removed = 0;
      for (const deployment of deps.deployments.liveFor(connectionId)) {
        await removeWorkflow(deployment, 'connection_deleted');
        await deps.deployments.markRemoved(deployment.id);
        removed += 1;
      }
      return removed;
    },

    async eraseAccount(userId) {
      let rows = 0;
      let n8nDeleted = 0;
      let queued = 0;
      for (const deployment of deps.deployments.listOf(userId)) {
        if (deployment.n8nWorkflowId) {
          if (await removeWorkflow(deployment, 'account_erased')) {
            n8nDeleted += 1;
            // Ссылку — до удаления строки: иначе триггер 0018 поставит удалённое в очередь очистки.
            await deps.deployments.markRemoved(deployment.id);
          } else {
            queued += 1;
          }
        }
        if (await deps.deployments.remove(deployment.id)) rows += 1;
      }
      return { rows, n8nDeleted, queued };
    },

    async forgetSolution(userId, solutionId) {
      const durable = deps.deployments.durable();
      const gone = deps.deployments
        .forgetSolution(solutionId)
        .filter((deployment) => deployment.userId === userId);
      // В базе копии уже в очереди очистки (триггер 0018); без базы — удаляем сами.
      if (!durable) {
        for (const deployment of gone) await removeWorkflow(deployment, 'solution_deleted');
      }
      return gone.length;
    },
  };
}
