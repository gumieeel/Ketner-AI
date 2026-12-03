/**
 * Каналы Telegram (таблица `telegram_channels`, миграция 0017): бот владельца, подключённый к одному
 * решению (docs/TELEGRAM_CHANNEL.md, раздел 2).
 *
 * Токен бота хранится только зашифрованным (`sealToken(..., 'telegram-bot-token')`), секрет вебхука —
 * только sha256. Ни токен, ни секрет не попадают в ответы API, логи и журнал: `get` и `list` отдают
 * запись без них.
 *
 * Запись сначала в Postgres, потом в память: сбой базы — исключение, прежнее состояние остаётся.
 * Одно решение — не больше одного канала: повторное подключение того же решения обновляет его строку
 * (тот же id канала).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { openToken, sealToken } from '../platform/token-crypto.js';

export type TelegramChannelStatus = 'connected' | 'token_invalid' | 'disconnected';

export interface TelegramChannel {
  id: string;
  userId: string;
  solutionId: string;
  telegramBotId: number;
  username: string;
  status: TelegramChannelStatus;
  /** Только код сбоя (`unauthorized`, `webhook_taken`…), без текста ответа Telegram. */
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastOkAt: string | null;
  connectedAt: string;
  updatedAt: string;
}

/** Строка хранилища: токен зашифрован, секрет вебхука — хеш; оба `null` после отключения. */
export interface StoredTelegramChannel extends TelegramChannel {
  tokenEnc: string | null;
  webhookSecretHash: string | null;
}

export interface TelegramChannelDbDriver {
  upsert(record: StoredTelegramChannel): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface ConnectTelegramInput {
  userId: string;
  solutionId: string;
  telegramBotId: number;
  username: string;
  token: string;
}

export interface TelegramChannelStore {
  get(id: string): TelegramChannel | undefined;
  forSolution(solutionId: string): TelegramChannel | undefined;
  /** Канал, который держит бота: подключённый или сломанный (отключённый бота не держит). */
  holderOf(telegramBotId: number): TelegramChannel | undefined;
  listForUser(userId: string): TelegramChannel[];
  /** Все каналы (суточная проверка вебхуков). */
  list(): TelegramChannel[];
  /** Расшифрованный токен; `undefined` — нет канала, отключён или ключ сменился. */
  tokenOf(id: string): string | undefined;
  /** Совпадает ли секрет из заголовка вебхука с сохранённым хешем. */
  verifyWebhookSecret(id: string, secret: string): boolean;
  /**
   * Подключение: токен шифруется, выдаётся новый секрет вебхука (его хеш — в базе, сам секрет
   * возвращается один раз — для `setWebhook`).
   */
  connect(
    input: ConnectTelegramInput,
    now?: Date,
  ): Promise<{ channel: TelegramChannel; webhookSecret: string }>;
  /** Отключение: токен и хеш секрета стираются, статус `disconnected`, строка остаётся. */
  disconnect(id: string, now?: Date): Promise<TelegramChannel | undefined>;
  /** Удачная отправка клиенту: время последнего ответа на карточке (раздел 9). */
  markOk(id: string, now?: Date): Promise<void>;
  /**
   * Токен больше не действует (401 на отправке, раздел 8): `token_invalid` с кодом. Токен остаётся —
   * «подключить снова» на карточке. Отключённый канал не трогается. `true` — статус изменился сейчас.
   */
  markTokenInvalid(id: string, code: string, now?: Date): Promise<boolean>;
  /** Удаление строки (удаление аккаунта или решения); чаты удаляет каскад базы. */
  remove(id: string): Promise<boolean>;
  loadExternal(records: StoredTelegramChannel[]): void;
  setDbDriver(driver: TelegramChannelDbDriver | null): void;
}

const hashSecret = (secret: string): string =>
  createHash('sha256').update(secret, 'utf8').digest('hex');

function toPublic(record: StoredTelegramChannel): TelegramChannel {
  const { tokenEnc: _token, webhookSecretHash: _secret, ...rest } = record;
  return { ...rest };
}

export function createTelegramChannelStore(options: { secret: string }): TelegramChannelStore {
  const byId = new Map<string, StoredTelegramChannel>();
  let dbDriver: TelegramChannelDbDriver | null = null;

  const write = async (record: StoredTelegramChannel): Promise<TelegramChannel> => {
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

    holderOf(telegramBotId) {
      const record = [...byId.values()].find(
        (item) => item.telegramBotId === telegramBotId && item.status !== 'disconnected',
      );
      return record ? toPublic(record) : undefined;
    },

    list() {
      return [...byId.values()].map(toPublic);
    },

    listForUser(userId) {
      return [...byId.values()].filter((item) => item.userId === userId).map(toPublic);
    },

    tokenOf(id) {
      const sealed = byId.get(id)?.tokenEnc;
      return sealed ? openToken(sealed, options.secret, 'telegram-bot-token') : undefined;
    },

    verifyWebhookSecret(id, secret) {
      const stored = byId.get(id)?.webhookSecretHash;
      if (!stored || !secret) return false;
      const given = hashSecret(secret);
      // Сравнение хешей одинаковой длины — без утечки по времени о самом секрете.
      let diff = 0;
      for (let index = 0; index < stored.length; index += 1) {
        diff |= stored.charCodeAt(index) ^ given.charCodeAt(index);
      }
      return diff === 0;
    },

    async connect(input, now = new Date()) {
      const at = now.toISOString();
      const existing = recordFor(input.solutionId);
      // Telegram допускает в secret_token A-Za-z0-9_- до 256 символов: 32 байта base64url — 43.
      const webhookSecret = randomBytes(32).toString('base64url');
      const channel = await write({
        id: existing?.id ?? `tgc_${randomUUID().replace(/-/g, '')}`,
        userId: input.userId,
        solutionId: input.solutionId,
        telegramBotId: input.telegramBotId,
        username: input.username,
        tokenEnc: sealToken(input.token, options.secret, 'telegram-bot-token'),
        webhookSecretHash: hashSecret(webhookSecret),
        status: 'connected',
        lastErrorCode: null,
        lastErrorAt: null,
        lastOkAt: at,
        connectedAt: at,
        updatedAt: at,
      });
      return { channel, webhookSecret };
    },

    async disconnect(id, now = new Date()) {
      const record = byId.get(id);
      if (!record) return undefined;
      return write({
        ...record,
        tokenEnc: null,
        webhookSecretHash: null,
        status: 'disconnected',
        updatedAt: now.toISOString(),
      });
    },

    async markOk(id, now = new Date()) {
      const record = byId.get(id);
      if (!record || record.status !== 'connected') return;
      const at = now.toISOString();
      await write({ ...record, lastOkAt: at, updatedAt: at });
    },

    async markTokenInvalid(id, code, now = new Date()) {
      const record = byId.get(id);
      if (!record || record.status !== 'connected') return false;
      const at = now.toISOString();
      await write({
        ...record,
        status: 'token_invalid',
        lastErrorCode: /^[a-z0-9_]{1,40}$/.test(code) ? code : 'unknown',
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
