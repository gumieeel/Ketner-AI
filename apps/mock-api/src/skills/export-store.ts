/**
 * Обновлять ли листы «Сделки» и «Деньги» в Google Таблице (docs/SKILLS_V4.md, 3.5): ключ `sheet` в
 * настройках бизнеса (таблица 0033), отдельной таблицы нет. Владелец — в каждом запросе.
 */

import type { SqlRunner } from '../code/postgres-driver.js';

type Row = Record<string, unknown>;

export interface SheetSettings {
  enabled: boolean;
  /** Когда листы обновились; `null` — ещё ни разу. */
  at: string | null;
  /** Код последнего сбоя; `null` — последнее обновление прошло. */
  error: string | null;
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : null);

export class ExportStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  async settings(userId: string): Promise<SheetSettings> {
    const [row] = await this.sql.query<Row>(
      `SELECT settings #>> '{sheet,enabled}' AS enabled, settings #>> '{sheet,at}' AS at,
              settings #>> '{sheet,error}' AS error
         FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    return { enabled: row?.enabled === 'true', at: text(row?.at), error: text(row?.error) };
  }

  async save(
    userId: string,
    change: { enabled?: boolean; at?: string; error?: string | null },
  ): Promise<void> {
    await this.sql.query(
      `INSERT INTO business_profiles (user_id, settings)
       VALUES ($1, jsonb_build_object('sheet', $2::text::jsonb))
       ON CONFLICT (user_id) DO UPDATE
          SET settings = business_profiles.settings || jsonb_build_object('sheet',
                COALESCE(business_profiles.settings -> 'sheet', '{}'::jsonb) || $2::text::jsonb),
              updated_at = $3::timestamptz`,
      [userId, JSON.stringify(change), new Date(this.now()).toISOString()],
    );
  }

  /** Кто включил и за какой день листы уже обновлены. */
  async accounts(limit: number): Promise<Array<{ userId: string; day: string | null }>> {
    const rows = await this.sql.query<Row>(
      `SELECT user_id, settings #>> '{sheet,day}' AS day FROM business_profiles
        WHERE settings #>> '{sheet,enabled}' = 'true'
        ORDER BY settings #>> '{sheet,day}' NULLS FIRST, user_id LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({ userId: String(row.user_id), day: text(row.day) }));
  }

  /** Взять день: второй сервер этот же день уже не возьмёт. */
  async claimDay(userId: string, day: string): Promise<boolean> {
    const rows = await this.sql.query<Row>(
      `UPDATE business_profiles
          SET settings = jsonb_set(settings, '{sheet,day}', to_jsonb($2::text))
        WHERE user_id = $1 AND settings #>> '{sheet,enabled}' = 'true'
          AND settings #>> '{sheet,day}' IS DISTINCT FROM $2
        RETURNING user_id`,
      [userId, day],
    );
    return rows.length > 0;
  }

  /** Временный сбой: в этот же день попробуем ещё раз. */
  async releaseDay(userId: string, day: string): Promise<void> {
    await this.sql.query(
      `UPDATE business_profiles SET settings = settings #- '{sheet,day}'
        WHERE user_id = $1 AND settings #>> '{sheet,day}' = $2`,
      [userId, day],
    );
  }
}
