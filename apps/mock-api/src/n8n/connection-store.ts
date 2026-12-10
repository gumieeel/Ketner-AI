/**
 * Подключения аккаунтов для шаблонов n8n (таблица `integration_connections`, предложение 0018;
 * docs/N8N_TEMPLATES.md, 3). Одна строка — один аккаунт провайдера у одного аккаунта Ketner.
 *
 * Токены провайдера — только зашифрованными (`sealToken(..., 'n8n-connection')`): пара access и
 * refresh в одной строке `token_enc`. Notion ротирует refresh-токен, поэтому Ketner — единственный
 * его держатель (решение владельца 04.12.2026); в n8n лежит только access-токен. Ни в ответы API,
 * ни в логи, ни в журнал токены не попадают; id объектов n8n — тоже только на сервере.
 *
 * Запись сначала в Postgres, потом в память: сбой базы — исключение, прежнее состояние остаётся.
 * Без базы (`durable()` ложно) хранилище работает в памяти — только для тестов: маршруты не
 * открываются, пока таблицы 0018 не подключены (n8n/switch.ts).
 */

import { randomBytes } from 'node:crypto';
import { openToken, sealToken } from '../platform/token-crypto.js';
import type { N8nProvider } from './catalogue.js';

/**
 * Пара токенов подключения. amoCRM добавляет срок access-токена, адрес аккаунта и время выдачи пары
 * (docs/N8N_AMOCRM.md, 2–3) — всё в той же зашифрованной строке `token_enc`.
 */
export interface ConnectionTokens {
  accessToken: string;
  refreshToken: string | null;
  /** Срок access-токена, мс с эпохи. */
  expiresAt?: number;
  /** Адрес аккаунта провайдера (amoCRM: `<поддомен>.amocrm.ru`). */
  host?: string;
  /** Когда выдана пара, мс с эпохи. */
  issuedAt?: number;
}

export type IntegrationConnectionStatus = 'connected' | 'reconnect_required' | 'disconnected';

export interface IntegrationConnection {
  id: string;
  userId: string;
  provider: N8nProvider;
  /** Постоянный id аккаунта у провайдера (рабочее пространство Notion, `sub` аккаунта Google). */
  accountRef: string;
  accountLabel: string | null;
  scopes: string;
  /** Учётные данные в n8n; нет у отключённого. Наружу (в API) не отдаётся. */
  n8nCredentialId: string | null;
  status: IntegrationConnectionStatus;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastOkAt: string | null;
  connectedAt: string;
  updatedAt: string;
}

export interface StoredIntegrationConnection extends IntegrationConnection {
  tokenEnc: string | null;
}

export interface IntegrationConnectionDbDriver {
  upsert(record: StoredIntegrationConnection): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface IntegrationConnectionPatch {
  status?: Exclude<IntegrationConnectionStatus, 'disconnected'>;
  /** Код сбоя; `null` — сбоя нет. Время ставится само. */
  lastErrorCode?: string | null;
  /** Удачный запуск или проверка: время ставится само. */
  ok?: boolean;
}

export interface IntegrationConnectionStore {
  /** Подключена ли база (таблицы 0018): без неё раздел не открывается. */
  durable(): boolean;
  get(id: string): IntegrationConnection | undefined;
  listOf(userId: string): IntegrationConnection[];
  /** Действующее (не отключённое) подключение провайдера у аккаунта. */
  activeOf(userId: string, provider: N8nProvider): IntegrationConnection | undefined;
  /** Все действующие подключения провайдера (суточный обход amoCRM). */
  allActive(provider: N8nProvider): IntegrationConnection[];
  /** Действующих подключений у аккаунта (место в тарифе). */
  activeCount(userId: string): number;
  tokensOf(id: string): ConnectionTokens | undefined;
  hasStoredToken(id: string): boolean;
  create(
    input: {
      userId: string;
      provider: N8nProvider;
      accountRef: string;
      accountLabel: string | null;
      scopes: string;
      tokens: ConnectionTokens;
      n8nCredentialId: string;
      id?: string;
    },
    now?: Date,
  ): Promise<IntegrationConnection>;
  /** Новая пара токенов (обновление, повторное согласие). Подключение снова `connected`. */
  replaceTokens(
    id: string,
    tokens: ConnectionTokens,
    extra?: { accountLabel?: string | null; n8nCredentialId?: string; scopes?: string },
    now?: Date,
  ): Promise<IntegrationConnection | undefined>;
  update(
    id: string,
    patch: IntegrationConnectionPatch,
    now?: Date,
  ): Promise<IntegrationConnection | undefined>;
  /** Отключение: токены и ссылка на n8n стираются, строка остаётся (история). */
  markDisconnected(id: string, now?: Date): Promise<IntegrationConnection | undefined>;
  remove(id: string): Promise<boolean>;
  loadExternal(records: StoredIntegrationConnection[]): void;
  setDbDriver(driver: IntegrationConnectionDbDriver | null): void;
}

const ERROR_CODE = /^[a-z0-9_]{1,40}$/;

/**
 * Id подключения: строчные hex — из него же имя учётных данных в n8n (`ketner-<id>`), а шаблон
 * принимает только строчные имена (n8n/template.ts).
 */
export function newConnectionId(): string {
  return `conn_${randomBytes(12).toString('hex')}`;
}

function toPublic(record: StoredIntegrationConnection): IntegrationConnection {
  const { tokenEnc: _secret, ...rest } = record;
  return { ...rest };
}

export function createIntegrationConnectionStore(options: {
  secret: string;
}): IntegrationConnectionStore {
  const byId = new Map<string, StoredIntegrationConnection>();
  let dbDriver: IntegrationConnectionDbDriver | null = null;

  const seal = (tokens: ConnectionTokens) =>
    sealToken(
      JSON.stringify({
        a: tokens.accessToken,
        r: tokens.refreshToken,
        ...(tokens.expiresAt !== undefined ? { e: tokens.expiresAt } : {}),
        ...(tokens.host !== undefined ? { h: tokens.host } : {}),
        ...(tokens.issuedAt !== undefined ? { i: tokens.issuedAt } : {}),
      }),
      options.secret,
      'n8n-connection',
    );

  const write = async (record: StoredIntegrationConnection): Promise<IntegrationConnection> => {
    if (dbDriver) await dbDriver.upsert({ ...record });
    byId.set(record.id, record);
    return toPublic(record);
  };

  const active = (record: StoredIntegrationConnection) => record.status !== 'disconnected';

  return {
    durable: () => dbDriver !== null,

    get(id) {
      const record = byId.get(id);
      return record ? toPublic(record) : undefined;
    },

    listOf(userId) {
      return [...byId.values()].filter((record) => record.userId === userId).map(toPublic);
    },

    activeOf(userId, provider) {
      const record = [...byId.values()].find(
        (item) => item.userId === userId && item.provider === provider && active(item),
      );
      return record ? toPublic(record) : undefined;
    },

    allActive(provider) {
      return [...byId.values()]
        .filter((item) => item.provider === provider && active(item))
        .map(toPublic);
    },

    activeCount(userId) {
      return [...byId.values()].filter((item) => item.userId === userId && active(item)).length;
    },

    tokensOf(id) {
      const sealed = byId.get(id)?.tokenEnc;
      if (!sealed) return undefined;
      const opened = openToken(sealed, options.secret, 'n8n-connection');
      if (!opened) return undefined;
      try {
        const parsed = JSON.parse(opened) as {
          a?: unknown;
          r?: unknown;
          e?: unknown;
          h?: unknown;
          i?: unknown;
        };
        if (typeof parsed.a !== 'string' || !parsed.a) return undefined;
        return {
          accessToken: parsed.a,
          refreshToken: typeof parsed.r === 'string' && parsed.r ? parsed.r : null,
          ...(typeof parsed.e === 'number' ? { expiresAt: parsed.e } : {}),
          ...(typeof parsed.h === 'string' ? { host: parsed.h } : {}),
          ...(typeof parsed.i === 'number' ? { issuedAt: parsed.i } : {}),
        };
      } catch {
        return undefined;
      }
    },

    hasStoredToken(id) {
      return Boolean(byId.get(id)?.tokenEnc);
    },

    async create(input, now = new Date()) {
      const at = now.toISOString();
      return write({
        id: input.id ?? newConnectionId(),
        userId: input.userId,
        provider: input.provider,
        accountRef: input.accountRef,
        accountLabel: input.accountLabel,
        scopes: input.scopes,
        n8nCredentialId: input.n8nCredentialId,
        tokenEnc: seal(input.tokens),
        status: 'connected',
        lastErrorCode: null,
        lastErrorAt: null,
        lastOkAt: null,
        connectedAt: at,
        updatedAt: at,
      });
    },

    async replaceTokens(id, tokens, extra = {}, now = new Date()) {
      const record = byId.get(id);
      if (!record || !active(record)) return undefined;
      return write({
        ...record,
        tokenEnc: seal(tokens),
        ...(extra.accountLabel !== undefined ? { accountLabel: extra.accountLabel } : {}),
        ...(extra.n8nCredentialId ? { n8nCredentialId: extra.n8nCredentialId } : {}),
        ...(extra.scopes ? { scopes: extra.scopes } : {}),
        status: 'connected',
        lastErrorCode: null,
        updatedAt: now.toISOString(),
      });
    },

    async update(id, patch, now = new Date()) {
      const record = byId.get(id);
      if (!record || !active(record)) return undefined;
      const at = now.toISOString();
      const next: StoredIntegrationConnection = { ...record, updatedAt: at };
      if (patch.status) next.status = patch.status;
      if (patch.lastErrorCode !== undefined) {
        const code =
          patch.lastErrorCode && ERROR_CODE.test(patch.lastErrorCode) ? patch.lastErrorCode : null;
        next.lastErrorCode = code;
        if (code) next.lastErrorAt = at;
      }
      if (patch.ok) next.lastOkAt = at;
      return write(next);
    },

    async markDisconnected(id, now = new Date()) {
      const record = byId.get(id);
      if (!record) return undefined;
      return write({
        ...record,
        tokenEnc: null,
        n8nCredentialId: null,
        status: 'disconnected',
        updatedAt: now.toISOString(),
      });
    },

    async remove(id) {
      if (!byId.has(id)) return false;
      if (dbDriver) await dbDriver.remove(id);
      byId.delete(id);
      return true;
    },

    loadExternal(records) {
      for (const record of records) byId.set(record.id, { ...record });
    },

    setDbDriver(driver) {
      dbDriver = driver;
    },
  };
}
