/**
 * Подключение агента к системе записи бизнеса (docs/ONLINE_BOOKING.md, 4; таблица
 * `booking_connections`, 0032).
 *
 * - Ключ хранится только зашифрованным (`booking-key`) и стирается при отключении. В
 *   `BookingConnection` его нет: наружу его отдаёт только `accessOf()` — для запроса к Altegio.
 * - Все запросы ограничены владельцем: `user_id` в условии, а не проверкой после чтения.
 * - Новый ключ той же формы меняет прежнюю строку. Другая форма — новая строка: у уже сделанных
 *   записей остаётся их филиал.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import { newDraftId } from '../builder/draft-mode.js';
import type { SqlTransaction } from '../google/delivery-journal.js';
import { openToken, sealToken } from '../platform/token-crypto.js';
import type { AltegioAccess, AltegioErrorCode } from './altegio.js';

export type BookingConnectionStatus = 'connected' | 'reconnect_required' | 'disconnected';

export interface BookingConnection {
  id: string;
  userId: string;
  solutionId: string;
  system: 'altegio';
  locationId: number;
  formId: number;
  status: BookingConnectionStatus;
  lastErrorCode: string | null;
}

type Row = {
  id: string;
  user_id: string;
  solution_id: string;
  location_id: string | number;
  form_id: string | number;
  key_enc: string | null;
  status: BookingConnectionStatus;
  last_error_code: string | null;
};

const COLUMNS = 'id, user_id, solution_id, location_id, form_id, key_enc, status, last_error_code';

const toConnection = (row: Row): BookingConnection => ({
  id: row.id,
  userId: row.user_id,
  solutionId: row.solution_id,
  system: 'altegio',
  locationId: Number(row.location_id),
  formId: Number(row.form_id),
  status: row.status,
  lastErrorCode: row.last_error_code,
});

export class BookingConnectionStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly transaction: SqlTransaction,
    private readonly secret: string,
  ) {}

  private async row(userId: string, solutionId: string): Promise<Row | undefined> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM booking_connections
        WHERE user_id = $1 AND solution_id = $2 AND system = 'altegio' AND status <> 'disconnected'`,
      [userId, solutionId],
    );
    return row;
  }

  /** Действующее подключение агента, в том числе с ключом, который больше не принимается. */
  async activeOf(userId: string, solutionId: string): Promise<BookingConnection | null> {
    const row = await this.row(userId, solutionId);
    return row ? toConnection(row) : null;
  }

  /** Чем обращаться к Altegio. `null` — не подключено, ключ не принимается или не расшифрован. */
  async accessOf(
    userId: string,
    solutionId: string,
  ): Promise<{ connection: BookingConnection; access: AltegioAccess } | null> {
    const row = await this.row(userId, solutionId);
    if (row?.status !== 'connected' || !row.key_enc) return null;
    const key = openToken(row.key_enc, this.secret, 'booking-key');
    if (!key) return null;
    const connection = toConnection(row);
    const { locationId, formId } = connection;
    return { connection, access: { key, locationId, formId } };
  }

  /** Подключить проверенный ключ. `null` — у этого владельца такого агента уже нет. */
  async connect(
    userId: string,
    solutionId: string,
    { key, locationId, formId }: AltegioAccess,
  ): Promise<BookingConnection | null> {
    const sealed = sealToken(key, this.secret, 'booking-key');
    return this.transaction(async (tx) => {
      // Блокировка агента: два одновременных подключения идут по очереди.
      const [agent] = await tx.query(
        'SELECT id FROM solutions WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [solutionId, userId],
      );
      if (!agent) return null;
      const [kept] = await tx.query<Row>(
        `UPDATE booking_connections
            SET key_enc = $5, status = 'connected', last_error_code = NULL, last_ok_at = now(),
                updated_at = now()
          WHERE user_id = $1 AND solution_id = $2 AND system = 'altegio' AND status <> 'disconnected'
            AND location_id = $3 AND form_id = $4
          RETURNING ${COLUMNS}`,
        [userId, solutionId, locationId, formId, sealed],
      );
      if (kept) return toConnection(kept);
      await tx.query(
        `UPDATE booking_connections
            SET key_enc = NULL, status = 'disconnected', last_error_code = NULL, updated_at = now()
          WHERE user_id = $1 AND solution_id = $2 AND status <> 'disconnected'`,
        [userId, solutionId],
      );
      const [row] = await tx.query<Row>(
        `INSERT INTO booking_connections
           (id, user_id, solution_id, system, location_id, form_id, key_enc, status, last_ok_at)
         VALUES ($1, $2, $3, 'altegio', $4, $5, $6, 'connected', now())
         RETURNING ${COLUMNS}`,
        [`bc${newDraftId().slice(2)}`, userId, solutionId, locationId, formId, sealed],
      );
      return toConnection(row!);
    });
  }

  /**
   * Чем кончился запрос этим ключом: `null` — удачно. Ключ не принят — нужен новый; остальные сбои
   * пройдут сами. Если владелец тем временем вставил другой ключ, прежний сбой его не касается.
   * `true` — этот ключ только что перестали принимать.
   */
  async noted(
    connection: BookingConnection,
    key: string,
    failure: AltegioErrorCode | null,
  ): Promise<boolean> {
    if (failure !== null && failure !== 'unauthorized') return false;
    const status = failure === null ? 'connected' : 'reconnect_required';
    const row = await this.row(connection.userId, connection.solutionId);
    if (row?.id !== connection.id || !row.key_enc || row.status === status) return false;
    if (openToken(row.key_enc, this.secret, 'booking-key') !== key) return false;
    const rows = await this.sql.query(
      `UPDATE booking_connections
          SET status = $3, last_error_code = $4,
              last_ok_at = CASE WHEN $4::text IS NULL THEN now() ELSE last_ok_at END,
              updated_at = now()
        WHERE id = $1 AND key_enc = $2 AND status <> $3 RETURNING id`,
      [connection.id, row.key_enc, status, failure],
    );
    return failure !== null && rows.length > 0;
  }

  /** Стирает ключ. `false` — подключения нет. */
  async disconnect(userId: string, solutionId: string): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE booking_connections
          SET key_enc = NULL, status = 'disconnected', last_error_code = NULL, updated_at = now()
        WHERE user_id = $1 AND solution_id = $2 AND status <> 'disconnected' RETURNING id`,
      [userId, solutionId],
    );
    return rows.length > 0;
  }
}
