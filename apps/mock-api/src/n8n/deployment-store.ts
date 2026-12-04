/**
 * Шаблоны n8n, включённые у агентов (таблица `automation_deployments`, предложение 0018;
 * docs/N8N_TEMPLATES.md, 8.2). Одна строка — один шаблон у одного агента: копия процесса в n8n, её
 * вебхук и поля владельца (база Notion и названия свойств — только данные, в процесс n8n не попадают).
 *
 * Адрес и секрет вебхука копии — одной зашифрованной строкой `webhook_secret_enc`
 * (`sealToken(..., 'n8n-webhook-secret')`): по адресу без секрета n8n запрос не примет, но и адрес
 * наружу не нужен. Ни в ответы API, ни в логи они не попадают; id процесса в n8n — тоже только на
 * сервере.
 *
 * Запись сначала в Postgres, потом в память, как у подключений (n8n/connection-store.ts).
 */

import { randomBytes } from 'node:crypto';
import { openToken, sealToken } from '../platform/token-crypto.js';

export type AutomationDeploymentStatus =
  'pending' | 'active' | 'paused' | 'needs_attention' | 'removed';

export interface AutomationDeployment {
  id: string;
  userId: string;
  solutionId: string;
  templateId: string;
  templateVersion: number;
  connectionId: string;
  fields: Record<string, string>;
  /** Копия процесса в n8n; нет у `pending` и `removed`. Наружу не отдаётся. */
  n8nWorkflowId: string | null;
  status: AutomationDeploymentStatus;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastOkAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredAutomationDeployment extends AutomationDeployment {
  webhookSecretEnc: string | null;
}

export interface AutomationDeploymentDbDriver {
  upsert(record: StoredAutomationDeployment): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Адрес вебхука копии и секрет, который копия сверяет в заголовке `X-Ketner-Secret`. */
export interface DeploymentWebhook {
  path: string;
  secret: string;
}

export interface AutomationDeploymentStore {
  durable(): boolean;
  get(id: string): AutomationDeployment | undefined;
  listOf(userId: string): AutomationDeployment[];
  /** Аккаунты с не снятыми шаблонами (обход после продления тарифа). */
  owners(): string[];
  /** Не снятые (`removed`) шаблоны агента. */
  liveOf(solutionId: string): AutomationDeployment[];
  /** Не снятые шаблоны, работающие через подключение. */
  liveFor(connectionId: string): AutomationDeployment[];
  /** Все строки подключения, со снятыми (удаление подключения — после них, ON DELETE RESTRICT). */
  allFor(connectionId: string): AutomationDeployment[];
  webhookOf(id: string): DeploymentWebhook | undefined;
  /** Новая строка `pending`: копии в n8n ещё нет. */
  create(
    input: {
      userId: string;
      solutionId: string;
      templateId: string;
      templateVersion: number;
      connectionId: string;
      fields: Record<string, string>;
      id?: string;
    },
    now?: Date,
  ): Promise<AutomationDeployment>;
  /** Копия создана и включена: `pending → active`. */
  activate(
    id: string,
    input: { n8nWorkflowId: string; webhook: DeploymentWebhook },
    now?: Date,
  ): Promise<AutomationDeployment | undefined>;
  /** Новые поля владельца (другая база, другие свойства). Сбой «выберите заново» снимается. */
  setFields(
    id: string,
    fields: Record<string, string>,
    now?: Date,
  ): Promise<AutomationDeployment | undefined>;
  /**
   * Статус и код сбоя у работающей копии. `before` — статус до записи: уведомление владельцу —
   * только при переходе из `active`.
   */
  update(
    id: string,
    patch: {
      status?: Exclude<AutomationDeploymentStatus, 'pending' | 'removed'>;
      lastErrorCode?: string | null;
      ok?: boolean;
    },
    now?: Date,
  ): Promise<{ before: AutomationDeployment; after: AutomationDeployment } | undefined>;
  /** Снятие: ссылка на n8n и секрет стираются, строка остаётся (история запусков в журнале). */
  markRemoved(id: string, now?: Date): Promise<AutomationDeployment | undefined>;
  remove(id: string): Promise<boolean>;
  /** Агент удалён: база уже удалила строки каскадом, память — следом. */
  forgetSolution(solutionId: string): AutomationDeployment[];
  loadExternal(records: StoredAutomationDeployment[]): void;
  setDbDriver(driver: AutomationDeploymentDbDriver | null): void;
}

const ERROR_CODE = /^[a-z0-9_]{1,40}$/;

/** Id шаблона у агента: строчные hex — из него же имя копии в n8n (`ketner-<id>`). */
export function newDeploymentId(): string {
  return `dep_${randomBytes(12).toString('hex')}`;
}

function toPublic(record: StoredAutomationDeployment): AutomationDeployment {
  const { webhookSecretEnc: _secret, ...rest } = record;
  return { ...rest, fields: { ...rest.fields } };
}

export function createAutomationDeploymentStore(options: {
  secret: string;
}): AutomationDeploymentStore {
  const byId = new Map<string, StoredAutomationDeployment>();
  let dbDriver: AutomationDeploymentDbDriver | null = null;

  const write = async (record: StoredAutomationDeployment): Promise<AutomationDeployment> => {
    if (dbDriver) await dbDriver.upsert({ ...record, fields: { ...record.fields } });
    byId.set(record.id, record);
    return toPublic(record);
  };
  const live = (record: StoredAutomationDeployment) => record.status !== 'removed';
  const working = (record: StoredAutomationDeployment) =>
    record.status === 'active' || record.status === 'paused' || record.status === 'needs_attention';

  return {
    durable: () => dbDriver !== null,

    get(id) {
      const record = byId.get(id);
      return record ? toPublic(record) : undefined;
    },

    listOf(userId) {
      return [...byId.values()].filter((record) => record.userId === userId).map(toPublic);
    },

    owners() {
      return [...new Set([...byId.values()].filter(live).map((record) => record.userId))];
    },

    liveOf(solutionId) {
      return [...byId.values()]
        .filter((record) => record.solutionId === solutionId && live(record))
        .map(toPublic);
    },

    liveFor(connectionId) {
      return [...byId.values()]
        .filter((record) => record.connectionId === connectionId && live(record))
        .map(toPublic);
    },

    allFor(connectionId) {
      return [...byId.values()]
        .filter((record) => record.connectionId === connectionId)
        .map(toPublic);
    },

    webhookOf(id) {
      const sealed = byId.get(id)?.webhookSecretEnc;
      if (!sealed) return undefined;
      const opened = openToken(sealed, options.secret, 'n8n-webhook-secret');
      if (!opened) return undefined;
      try {
        const parsed = JSON.parse(opened) as { p?: unknown; s?: unknown };
        if (typeof parsed.p !== 'string' || typeof parsed.s !== 'string') return undefined;
        return { path: parsed.p, secret: parsed.s };
      } catch {
        return undefined;
      }
    },

    async create(input, now = new Date()) {
      const at = now.toISOString();
      return write({
        id: input.id ?? newDeploymentId(),
        userId: input.userId,
        solutionId: input.solutionId,
        templateId: input.templateId,
        templateVersion: input.templateVersion,
        connectionId: input.connectionId,
        fields: { ...input.fields },
        n8nWorkflowId: null,
        webhookSecretEnc: null,
        status: 'pending',
        lastErrorCode: null,
        lastErrorAt: null,
        lastOkAt: null,
        createdAt: at,
        updatedAt: at,
      });
    },

    async activate(id, input, now = new Date()) {
      const record = byId.get(id);
      if (!record || record.status !== 'pending') return undefined;
      return write({
        ...record,
        n8nWorkflowId: input.n8nWorkflowId,
        webhookSecretEnc: sealToken(
          JSON.stringify({ p: input.webhook.path, s: input.webhook.secret }),
          options.secret,
          'n8n-webhook-secret',
        ),
        status: 'active',
        lastErrorCode: null,
        updatedAt: now.toISOString(),
      });
    },

    async setFields(id, fields, now = new Date()) {
      const record = byId.get(id);
      if (!record || !working(record)) return undefined;
      return write({
        ...record,
        fields: { ...fields },
        status: record.status === 'needs_attention' ? 'active' : record.status,
        lastErrorCode: record.status === 'needs_attention' ? null : record.lastErrorCode,
        updatedAt: now.toISOString(),
      });
    },

    async update(id, patch, now = new Date()) {
      const record = byId.get(id);
      if (!record || !working(record)) return undefined;
      const at = now.toISOString();
      const next: StoredAutomationDeployment = { ...record, updatedAt: at };
      if (patch.status) next.status = patch.status;
      if (patch.lastErrorCode !== undefined) {
        const code =
          patch.lastErrorCode && ERROR_CODE.test(patch.lastErrorCode) ? patch.lastErrorCode : null;
        next.lastErrorCode = code;
        if (code) next.lastErrorAt = at;
      }
      if (patch.ok) next.lastOkAt = at;
      const before = toPublic(record);
      return { before, after: await write(next) };
    },

    async markRemoved(id, now = new Date()) {
      const record = byId.get(id);
      if (!record) return undefined;
      return write({
        ...record,
        n8nWorkflowId: null,
        webhookSecretEnc: null,
        status: 'removed',
        updatedAt: now.toISOString(),
      });
    },

    async remove(id) {
      if (!byId.has(id)) return false;
      if (dbDriver) await dbDriver.remove(id);
      byId.delete(id);
      return true;
    },

    forgetSolution(solutionId) {
      const gone = [...byId.values()].filter((record) => record.solutionId === solutionId);
      for (const record of gone) byId.delete(record.id);
      return gone.map(toPublic);
    },

    loadExternal(records) {
      for (const record of records)
        byId.set(record.id, { ...record, fields: { ...record.fields } });
    },

    setDbDriver(driver) {
      dbDriver = driver;
    },
  };
}
