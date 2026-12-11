/**
 * Postgres для каналов WhatsApp: таблица `whatsapp_channels` (миграция 0020). Общий код сервера
 * (db/sync.ts — после применения миграций) и скрипта поддержки scripts/erase-account.ts.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type {
  StoredWhatsAppChannel,
  WhatsAppAccess,
  WhatsAppChannelDbDriver,
  WhatsAppChannelStatus,
  WhatsAppChannelStore,
} from './channel-store.js';

interface WhatsAppChannelRow {
  id: string;
  user_id: string;
  solution_id: string;
  phone_number_id: string;
  waba_id: string;
  display_phone: string;
  verified_name: string | null;
  access: WhatsAppAccess;
  token_enc: string | null;
  status: WhatsAppChannelStatus;
  last_error_code: string | null;
  last_error_at: Date | string | null;
  last_ok_at: Date | string | null;
  connected_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `id, user_id, solution_id, phone_number_id, waba_id, display_phone, verified_name,
  access, token_enc, status, last_error_code, last_error_at, last_ok_at, connected_at, updated_at`;

const iso = (value: Date | string): string => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null): string | null => (value ? iso(value) : null);

export async function loadWhatsAppChannels(sql: SqlRunner): Promise<StoredWhatsAppChannel[]> {
  const rows = await sql.query<WhatsAppChannelRow>(`SELECT ${COLUMNS} FROM whatsapp_channels`, []);
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    solutionId: row.solution_id,
    phoneNumberId: row.phone_number_id,
    wabaId: row.waba_id,
    displayPhone: row.display_phone,
    verifiedName: row.verified_name,
    access: row.access,
    tokenEnc: row.token_enc,
    status: row.status,
    lastErrorCode: row.last_error_code,
    lastErrorAt: isoOrNull(row.last_error_at),
    lastOkAt: isoOrNull(row.last_ok_at),
    connectedAt: iso(row.connected_at),
    updatedAt: iso(row.updated_at),
  }));
}

export function whatsappChannelDbDriver(sql: SqlRunner): WhatsAppChannelDbDriver {
  return {
    async upsert(record) {
      await sql.query(
        `INSERT INTO whatsapp_channels (${COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (id) DO UPDATE SET
           phone_number_id = EXCLUDED.phone_number_id,
           waba_id = EXCLUDED.waba_id,
           display_phone = EXCLUDED.display_phone,
           verified_name = EXCLUDED.verified_name,
           access = EXCLUDED.access,
           token_enc = EXCLUDED.token_enc,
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
          record.phoneNumberId,
          record.wabaId,
          record.displayPhone,
          record.verifiedName,
          record.access,
          record.tokenEnc,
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
      await sql.query('DELETE FROM whatsapp_channels WHERE id = $1', [id]);
    },
  };
}

/** Загружает каналы из Postgres и переводит хранилище на запись в базу (нужна миграция 0020). */
export async function attachWhatsAppChannelStore(
  sql: SqlRunner,
  store: WhatsAppChannelStore,
): Promise<void> {
  store.loadExternal(await loadWhatsAppChannels(sql));
  store.setDbDriver(whatsappChannelDbDriver(sql));
}
