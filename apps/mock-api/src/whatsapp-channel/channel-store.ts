/**
 * Каналы WhatsApp (таблица `whatsapp_channels`, миграция 0020): номер WhatsApp Business, подключённый
 * к одному решению (docs/WHATSAPP_CHANNEL.md, разделы 1–2).
 *
 * B2 (пилот) подключает только номер в аккаунте WhatsApp Ketner (`access = 'platform'`): токен — в
 * окружении, в базе токена нет. Номер владельца через Embedded Signup (`embedded`, токен зашифрован) —
 * следующим шагом (B3); строки `embedded` хранилище читает, но не создаёт.
 *
 * Запись сначала в Postgres, потом в память: сбой базы — исключение, прежнее состояние остаётся.
 * Одно решение — не больше одного канала: повторное подключение того же решения обновляет его строку.
 */

import { randomUUID } from 'node:crypto';

export type WhatsAppChannelStatus = 'connected' | 'token_invalid' | 'disconnected';
export type WhatsAppAccess = 'platform' | 'embedded';

export interface WhatsAppChannel {
  id: string;
  userId: string;
  solutionId: string;
  phoneNumberId: string;
  wabaId: string;
  displayPhone: string;
  verifiedName: string | null;
  access: WhatsAppAccess;
  status: WhatsAppChannelStatus;
  /** Только код сбоя (`unauthorized`, `payment_required`…), без текста ответа Meta. */
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastOkAt: string | null;
  connectedAt: string;
  updatedAt: string;
}

/** Строка хранилища: у `embedded` — зашифрованный токен (в B2 всегда `null`). */
export interface StoredWhatsAppChannel extends WhatsAppChannel {
  tokenEnc: string | null;
}

export interface WhatsAppChannelDbDriver {
  upsert(record: StoredWhatsAppChannel): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface ConnectPlatformInput {
  userId: string;
  solutionId: string;
  phoneNumberId: string;
  wabaId: string;
  displayPhone: string;
  verifiedName: string | null;
}

export interface WhatsAppChannelStore {
  get(id: string): WhatsAppChannel | undefined;
  forSolution(solutionId: string): WhatsAppChannel | undefined;
  /** Действующий (не отключённый) канал номера — так вебхук находит канал. */
  holderOf(phoneNumberId: string): WhatsAppChannel | undefined;
  listForUser(userId: string): WhatsAppChannel[];
  list(): WhatsAppChannel[];
  /** Подключение номера Ketner (пилот): без токена в базе. */
  connectPlatform(input: ConnectPlatformInput, now?: Date): Promise<WhatsAppChannel>;
  disconnect(id: string, now?: Date): Promise<WhatsAppChannel | undefined>;
  /** Удачная отправка: время последнего ответа на карточке; код сбоя сбрасывается. */
  markOk(id: string, now?: Date): Promise<void>;
  /** Сбой без смены статуса (нет способа оплаты, отказ доставки): код на карточке. */
  markError(id: string, code: string, now?: Date): Promise<void>;
  /**
   * Токен больше не действует или номер снят: `token_invalid` с кодом. `true` — статус изменился
   * сейчас (уведомление владельцу — один раз).
   */
  markTokenInvalid(id: string, code: string, now?: Date): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  loadExternal(records: StoredWhatsAppChannel[]): void;
  setDbDriver(driver: WhatsAppChannelDbDriver | null): void;
}

const CODE = /^[a-z0-9_]{1,40}$/;
const safeCode = (code: string) => (CODE.test(code) ? code : 'unknown');

function toPublic(record: StoredWhatsAppChannel): WhatsAppChannel {
  const { tokenEnc: _token, ...rest } = record;
  return { ...rest };
}

export function createWhatsAppChannelStore(): WhatsAppChannelStore {
  const byId = new Map<string, StoredWhatsAppChannel>();
  let dbDriver: WhatsAppChannelDbDriver | null = null;

  const write = async (record: StoredWhatsAppChannel): Promise<WhatsAppChannel> => {
    if (dbDriver) await dbDriver.upsert({ ...record });
    byId.set(record.id, record);
    return toPublic(record);
  };
  const recordFor = (solutionId: string) =>
    [...byId.values()].find((item) => item.solutionId === solutionId);

  return {
    get(id) {
      const record = byId.get(id);
      return record ? toPublic(record) : undefined;
    },

    forSolution(solutionId) {
      const record = recordFor(solutionId);
      return record ? toPublic(record) : undefined;
    },

    holderOf(phoneNumberId) {
      const record = [...byId.values()].find(
        (item) => item.phoneNumberId === phoneNumberId && item.status !== 'disconnected',
      );
      return record ? toPublic(record) : undefined;
    },

    listForUser(userId) {
      return [...byId.values()].filter((item) => item.userId === userId).map(toPublic);
    },

    list() {
      return [...byId.values()].map(toPublic);
    },

    async connectPlatform(input, now = new Date()) {
      const at = now.toISOString();
      const existing = recordFor(input.solutionId);
      return write({
        id: existing?.id ?? `wac_${randomUUID().replace(/-/g, '')}`,
        userId: input.userId,
        solutionId: input.solutionId,
        phoneNumberId: input.phoneNumberId,
        wabaId: input.wabaId,
        displayPhone: input.displayPhone,
        verifiedName: input.verifiedName,
        access: 'platform',
        tokenEnc: null,
        status: 'connected',
        lastErrorCode: null,
        lastErrorAt: null,
        lastOkAt: null,
        connectedAt: at,
        updatedAt: at,
      });
    },

    async disconnect(id, now = new Date()) {
      const record = byId.get(id);
      if (!record) return undefined;
      return write({
        ...record,
        tokenEnc: null,
        status: 'disconnected',
        updatedAt: now.toISOString(),
      });
    },

    async markOk(id, now = new Date()) {
      const record = byId.get(id);
      if (!record || record.status !== 'connected') return;
      const at = now.toISOString();
      await write({
        ...record,
        lastOkAt: at,
        lastErrorCode: null,
        lastErrorAt: null,
        updatedAt: at,
      });
    },

    async markError(id, code, now = new Date()) {
      const record = byId.get(id);
      if (!record || record.status !== 'connected') return;
      const at = now.toISOString();
      await write({ ...record, lastErrorCode: safeCode(code), lastErrorAt: at, updatedAt: at });
    },

    async markTokenInvalid(id, code, now = new Date()) {
      const record = byId.get(id);
      if (!record || record.status !== 'connected') return false;
      const at = now.toISOString();
      await write({
        ...record,
        status: 'token_invalid',
        lastErrorCode: safeCode(code),
        lastErrorAt: at,
        updatedAt: at,
      });
      return true;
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
