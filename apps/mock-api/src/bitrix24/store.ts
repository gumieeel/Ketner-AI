/**
 * Подключение Bitrix24 владельца (docs/BITRIX24.md, 2–3; таблица `bitrix24_connections`, 0031).
 *
 * - Вебхук хранится только зашифрованным (`bitrix24-webhook`) и стирается при отключении. В
 *   `Bitrix24Connection` его нет: наружу отдаёт только `webhookOf()` — для запроса к Bitrix24.
 * - У владельца одна строка: повторное подключение оживляет прежнюю.
 * - Запись сначала в Postgres, потом в память, как у подключений n8n: сбой базы — исключение, прежнее
 *   состояние остаётся. Без базы (`durable()` ложно) раздел не открывается.
 */

import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import { openToken, sealToken } from '../platform/token-crypto.js';
import type { Bitrix24ErrorCode, Bitrix24Webhook } from './api.js';

export type Bitrix24Status = 'connected' | 'reconnect_required' | 'disconnected';

export interface Bitrix24Connection {
  id: string;
  userId: string;
  host: string;
  status: Bitrix24Status;
  lastErrorCode: string | null;
  lastOkAt: string | null;
}

export interface StoredBitrix24Connection extends Bitrix24Connection {
  webhookEnc: string | null;
}

export interface Bitrix24DbDriver {
  upsert(row: StoredBitrix24Connection): Promise<void>;
}

export interface Bitrix24Store {
  durable(): boolean;
  /** Действующее подключение владельца, в том числе с отозванной ссылкой. */
  activeOf(userId: string): Bitrix24Connection | undefined;
  /** `undefined` — не подключено, ссылка отозвана или её не расшифровать. */
  webhookOf(userId: string): Bitrix24Webhook | undefined;
  /** Подключить проверенную ссылку или заменить прежнюю. */
  connect(userId: string, webhook: Bitrix24Webhook): Promise<Bitrix24Connection>;
  /**
   * Чем кончился запрос по этой ссылке: `null` — удачно. Ссылка больше не принимается — нужна новая. Если
   * владелец тем временем подключил другую, прежний сбой её не касается.
   */
  noted(userId: string, webhook: Bitrix24Webhook, failure: Bitrix24ErrorCode | null): Promise<void>;
  /** Стирает ссылку. `false` — подключения нет. */
  disconnect(userId: string): Promise<boolean>;
  /** Аккаунт удалён: строки в базе удаляет bitrix24/erasure.ts. */
  forget(userId: string): void;
  attach(rows: StoredBitrix24Connection[], driver: Bitrix24DbDriver): void;
}

/** Помогут только новая ссылка (`true`) или тариф Bitrix24; остальные сбои пройдут сами. */
const LASTING: Partial<Record<Bitrix24ErrorCode, boolean>> = {
  unauthorized: true,
  no_scope: true,
  no_plan: false,
};

export function createBitrix24Store(options: { secret: string; now?: () => Date }): Bitrix24Store {
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const rows = new Map<string, StoredBitrix24Connection>();
  let driver: Bitrix24DbDriver | null = null;

  const view = ({ webhookEnc: _secret, ...row }: StoredBitrix24Connection) => row;
  const active = (userId: string) => {
    const row = rows.get(userId);
    return row && row.status !== 'disconnected' ? row : undefined;
  };
  const write = async (row: StoredBitrix24Connection) => {
    await driver?.upsert(row);
    rows.set(row.userId, row);
    return view(row);
  };

  const webhookOf = (userId: string): Bitrix24Webhook | undefined => {
    const row = active(userId);
    if (row?.status !== 'connected' || !row.webhookEnc) return undefined;
    const [id, code] =
      openToken(row.webhookEnc, options.secret, 'bitrix24-webhook')?.split('/') ?? [];
    return id && code ? { host: row.host, userId: id, code } : undefined;
  };

  return {
    durable: () => driver !== null,
    activeOf(userId) {
      const row = active(userId);
      return row && view(row);
    },
    webhookOf,
    connect: (userId, webhook) =>
      write({
        id: rows.get(userId)?.id ?? `bx${newDraftId().slice(2)}`,
        userId,
        host: webhook.host,
        status: 'connected',
        lastErrorCode: null,
        lastOkAt: now(),
        webhookEnc: sealToken(
          `${webhook.userId}/${webhook.code}`,
          options.secret,
          'bitrix24-webhook',
        ),
      }),
    async noted(userId, webhook, failure) {
      const row = active(userId);
      const current = webhookOf(userId);
      if (!row || current?.host !== webhook.host || current.code !== webhook.code) return;
      const lasting = failure === null ? undefined : LASTING[failure];
      if (failure !== null && lasting === undefined) return;
      if (row.lastErrorCode === failure) return;
      await write({
        ...row,
        status: lasting ? 'reconnect_required' : 'connected',
        lastErrorCode: failure,
        ...(failure === null ? { lastOkAt: now() } : {}),
      });
    },
    async disconnect(userId) {
      const row = active(userId);
      if (!row) return false;
      await write({ ...row, status: 'disconnected', lastErrorCode: null, webhookEnc: null });
      return true;
    },
    forget: (userId) => void rows.delete(userId),
    attach(loaded, next) {
      for (const row of loaded) rows.set(row.userId, row);
      driver = next;
    },
  };
}

/** Загружает подключения и переводит хранилище на запись в базу (нужна таблица 0031). */
export async function attachBitrix24Store(sql: SqlRunner, store: Bitrix24Store): Promise<void> {
  const loaded = await sql.query<{
    id: string;
    user_id: string;
    portal_host: string;
    webhook_enc: string | null;
    status: Bitrix24Status;
    last_error_code: string | null;
    last_ok_at: Date | string | null;
  }>(
    // Действующая строка — последней: в памяти у владельца остаётся она.
    `SELECT id, user_id, portal_host, webhook_enc, status, last_error_code, last_ok_at
     FROM bitrix24_connections ORDER BY status <> 'disconnected', updated_at`,
  );
  store.attach(
    loaded.map((row) => ({
      id: row.id,
      userId: row.user_id,
      host: row.portal_host,
      status: row.status,
      lastErrorCode: row.last_error_code,
      lastOkAt: row.last_ok_at ? new Date(row.last_ok_at).toISOString() : null,
      webhookEnc: row.webhook_enc,
    })),
    {
      async upsert(row) {
        await sql.query(
          `INSERT INTO bitrix24_connections
             (id, user_id, portal_host, webhook_enc, status, last_error_code, last_ok_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO UPDATE SET
             portal_host = EXCLUDED.portal_host, webhook_enc = EXCLUDED.webhook_enc,
             status = EXCLUDED.status, last_error_code = EXCLUDED.last_error_code,
             last_ok_at = EXCLUDED.last_ok_at, updated_at = now()`,
          [
            row.id,
            row.userId,
            row.host,
            row.webhookEnc,
            row.status,
            row.lastErrorCode,
            row.lastOkAt,
          ],
        );
      },
    },
  );
}
