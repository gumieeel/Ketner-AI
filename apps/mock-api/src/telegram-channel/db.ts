/**
 * Postgres для каналов Telegram: таблица `telegram_channels` (миграция 0017). Общий код сервера
 * (db/sync.ts — после применения миграций) и скрипта поддержки scripts/erase-account.ts.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type {
  StoredTelegramChannel,
  TelegramChannelDbDriver,
  TelegramChannelStatus,
  TelegramChannelStore,
} from './channel-store.js';

interface TelegramChannelRow {
  id: string;
  user_id: string;
  solution_id: string;
  telegram_bot_id: string | number;
  username: string;
  token_enc: string | null;
  webhook_secret_hash: string | null;
  status: TelegramChannelStatus;
  last_error_code: string | null;
  last_error_at: Date | string | null;
  last_ok_at: Date | string | null;
  connected_at: Date | string;
  updated_at: Date | string;
}

const iso = (value: Date | string): string => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null): string | null => (value ? iso(value) : null);

export async function loadTelegramChannels(sql: SqlRunner): Promise<StoredTelegramChannel[]> {
  const rows = await sql.query<TelegramChannelRow>(
    `SELECT id, user_id, solution_id, telegram_bot_id, username, token_enc, webhook_secret_hash,
            status, last_error_code, last_error_at, last_ok_at, connected_at, updated_at
     FROM telegram_channels`,
    [],
  );
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    solutionId: row.solution_id,
    // bigint приходит строкой; id ботов Telegram помещаются в безопасное целое.
    telegramBotId: Number(row.telegram_bot_id),
    username: row.username,
    tokenEnc: row.token_enc,
    webhookSecretHash: row.webhook_secret_hash,
    status: row.status,
    lastErrorCode: row.last_error_code,
    lastErrorAt: isoOrNull(row.last_error_at),
    lastOkAt: isoOrNull(row.last_ok_at),
    connectedAt: iso(row.connected_at),
    updatedAt: iso(row.updated_at),
  }));
}

export function telegramChannelDbDriver(sql: SqlRunner): TelegramChannelDbDriver {
  return {
    async upsert(record) {
      await sql.query(
        `INSERT INTO telegram_channels (
          id, user_id, solution_id, telegram_bot_id, username, token_enc, webhook_secret_hash,
          status, last_error_code, last_error_at, last_ok_at, connected_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        ON CONFLICT (id) DO UPDATE SET
          telegram_bot_id = EXCLUDED.telegram_bot_id,
          username = EXCLUDED.username,
          token_enc = EXCLUDED.token_enc,
          webhook_secret_hash = EXCLUDED.webhook_secret_hash,
          status = EXCLUDED.status,
          last_error_code = EXCLUDED.last_error_code,
          last_error_at = EXCLUDED.last_error_at,
          last_ok_at = EXCLUDED.last_ok_at,
          connected_at = EXCLUDED.connected_at,
          updated_at = EXCLUDED.updated_at`,
        [
          record.id,
          record.userId,
          record.solutionId,
          record.telegramBotId,
          record.username,
          record.tokenEnc,
          record.webhookSecretHash,
          record.status,
          record.lastErrorCode,
          record.lastErrorAt,
          record.lastOkAt,
          record.connectedAt,
          record.updatedAt,
        ],
      );
    },
    async remove(id) {
      await sql.query('DELETE FROM telegram_channels WHERE id = $1', [id]);
    },
  };
}

/** Загружает каналы из Postgres и переводит хранилище на запись в базу (нужна миграция 0017). */
export async function attachTelegramChannelStore(
  sql: SqlRunner,
  store: TelegramChannelStore,
): Promise<void> {
  store.loadExternal(await loadTelegramChannels(sql));
  store.setDbDriver(telegramChannelDbDriver(sql));
}
