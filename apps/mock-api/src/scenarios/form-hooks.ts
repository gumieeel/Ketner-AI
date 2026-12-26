/**
 * Адреса для заявок с форм — таблица `inbound_hooks` (0029). Секрет есть только в самом адресе:
 * в базе — его sha256, поэтому показать адрес второй раз нельзя, можно только выдать новый.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import { parseFieldMap, type FieldMap } from './form-fields.js';

export type FormKind = 'tilda' | 'other';
export type FormHookStatus = 'waiting' | 'connected' | 'disabled';

export interface FormHook {
  id: string;
  userId: string;
  agentId: string;
  kind: FormKind;
  status: FormHookStatus;
  fieldMap: FieldMap;
  lastOkAt: string | null;
  createdAt: string;
}

const HOOK_ID = /^wh[0-9a-v]{24}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const hashOf = (secret: string) => createHash('sha256').update(secret).digest('hex');

const COLUMNS = `id, user_id, agent_id, kind, secret_hash, status, field_map, last_ok_at, created_at`;
type Row = Record<string, unknown>;
const toHook = (row: Row): FormHook => ({
  id: String(row.id),
  userId: String(row.user_id),
  agentId: String(row.agent_id),
  kind: row.kind as FormKind,
  status: row.status as FormHookStatus,
  fieldMap: parseFieldMap(row.field_map) ?? {},
  lastOkAt: row.last_ok_at ? new Date(row.last_ok_at as string).toISOString() : null,
  createdAt: new Date(row.created_at as string).toISOString(),
});

export class FormHookStore {
  constructor(private readonly sql: SqlRunner) {}

  /** Новый адрес. Секрет возвращается один раз. */
  async create(input: { userId: string; agentId: string; kind: FormKind }) {
    const secret = randomBytes(32).toString('base64url');
    const rows = await this.sql.query<Row>(
      `INSERT INTO inbound_hooks (id, user_id, agent_id, kind, secret_hash, status)
       VALUES ($1, $2, $3, $4, $5, 'waiting') RETURNING ${COLUMNS}`,
      [`wh${newDraftId().slice(2)}`, input.userId, input.agentId, input.kind, hashOf(secret)],
    );
    return { hook: toHook(rows[0]!), secret };
  }

  async list(userId: string): Promise<FormHook[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM inbound_hooks WHERE user_id = $1 ORDER BY created_at, id LIMIT 100`,
      [userId],
    );
    return rows.map(toHook);
  }

  async get(userId: string, id: string): Promise<FormHook | null> {
    return (await this.list(userId)).find((hook) => hook.id === id) ?? null;
  }

  /** Адрес из запроса снаружи. `null` — неверный, заменённый или выключенный. */
  async open(id: string, secret: string): Promise<FormHook | null> {
    if (!HOOK_ID.test(id) || !SECRET.test(secret)) return null;
    const [row] = await this.sql.query<Row>(`SELECT ${COLUMNS} FROM inbound_hooks WHERE id = $1`, [
      id,
    ]);
    if (!row || row.status === 'disabled') return null;
    const known = Buffer.from(String(row.secret_hash), 'hex');
    const given = Buffer.from(hashOf(secret), 'hex');
    return known.length === given.length && timingSafeEqual(known, given) ? toHook(row) : null;
  }

  /** Заменить адрес: прежний сразу перестаёт работать. */
  async rotate(userId: string, id: string): Promise<{ hook: FormHook; secret: string } | null> {
    const secret = randomBytes(32).toString('base64url');
    const rows = await this.sql.query<Row>(
      `UPDATE inbound_hooks SET secret_hash = $3, status = 'waiting', updated_at = now()
        WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
      [id, userId, hashOf(secret)],
    );
    return rows[0] ? { hook: toHook(rows[0]), secret } : null;
  }

  /** Заявка принята. Карта полей подбирается по первой и дальше сама не меняется. */
  async received(id: string, guessed: FieldMap): Promise<void> {
    await this.sql.query(
      `UPDATE inbound_hooks
          SET status = 'connected', last_ok_at = now(), updated_at = now(),
              field_map = CASE WHEN field_map = '{}'::jsonb THEN $2::text::jsonb ELSE field_map END
        WHERE id = $1 AND status <> 'disabled'`,
      [id, JSON.stringify(guessed)],
    );
  }

  async setFieldMap(userId: string, id: string, map: FieldMap): Promise<FormHook | null> {
    const rows = await this.sql.query<Row>(
      `UPDATE inbound_hooks SET field_map = $3::text::jsonb, updated_at = now()
        WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
      [id, userId, JSON.stringify(map)],
    );
    return rows[0] ? toHook(rows[0]) : null;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `DELETE FROM inbound_hooks WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId],
    );
    return rows.length > 0;
  }
}
