/**
 * Остатки в Postgres (docs/SKILLS_V4.md, 3.4 и 7; таблицы 0037). Владелец — в каждом запросе. Движение
 * не удаляется: ошибочное отменяется и в остаток не входит.
 */

import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import {
  STOCK_ITEMS_MAX,
  type StockItem,
  type StockMove,
  type StockReason,
  type StockUnit,
} from './stock.js';

type Row = Record<string, unknown>;

const LEFT = `COALESCE((SELECT sum(m.quantity) FROM stock_moves m
  WHERE m.user_id = i.user_id AND m.item_id = i.id AND m.voided_at IS NULL), 0)`;
const COLUMNS = `i.id, i.name, i.unit, i.low_at, i.low_notified_at, i.updated_at, ${LEFT} AS left_now`;
const MOVE = 'id, item_id, quantity, reason, voided_at, created_at';
const time = (value: unknown) => new Date(value as string).toISOString();

const toItem = (row: Row): StockItem => ({
  id: String(row.id),
  name: String(row.name),
  unit: row.unit as StockUnit,
  lowAt: row.low_at === null ? null : Number(row.low_at),
  left: Number(row.left_now),
  lowNotified: row.low_notified_at !== null,
  updatedAt: time(row.updated_at),
});
const toMove = (row: Row): StockMove => ({
  id: String(row.id),
  itemId: String(row.item_id),
  quantity: Number(row.quantity),
  reason: row.reason as StockReason,
  voidedAt: row.voided_at ? time(row.voided_at) : null,
  createdAt: time(row.created_at),
});

export const STOCK_HISTORY = 50;

export interface MoveInput {
  itemId: string;
  /** Для `recount` — сколько стало, для остальных — на сколько изменилось, со знаком. */
  quantity: number;
  reason: StockReason;
  /** Номер сообщения: повтор второй раз не запишется. */
  sourceKey: string | null;
}

export class StockStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  /** Сначала то, чего мало, затем по алфавиту. */
  async items(userId: string): Promise<StockItem[]> {
    const rows = await this.sql.query<Row>(
      `SELECT * FROM (SELECT ${COLUMNS} FROM stock_items i
         WHERE i.user_id = $1 AND i.archived_at IS NULL) found
        ORDER BY (low_at IS NOT NULL AND left_now <= low_at) DESC, lower(name) LIMIT $2`,
      [userId, STOCK_ITEMS_MAX],
    );
    return rows.map(toItem);
  }

  /** Заводил ли владелец товары — и убранные считаются: тогда лист в таблице уже есть. */
  async used(userId: string): Promise<boolean> {
    const rows = await this.sql.query('SELECT 1 FROM stock_items WHERE user_id = $1 LIMIT 1', [
      userId,
    ]);
    return rows.length > 0;
  }

  async get(userId: string, id: string): Promise<StockItem | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM stock_items i
        WHERE i.id = $1 AND i.user_id = $2 AND i.archived_at IS NULL`,
      [id, userId],
    );
    return row ? toItem(row) : null;
  }

  /** Товар с тем же именем уже есть — вернёт его; `null` — товаров предел. */
  async add(userId: string, name: string, unit: StockUnit): Promise<StockItem | null> {
    await this.sql.query(
      `INSERT INTO stock_items (id, user_id, name, unit, created_at, updated_at)
       SELECT $1, $2, $3, $4, $5::timestamptz, $5::timestamptz
        WHERE (SELECT count(*) FROM stock_items WHERE user_id = $2 AND archived_at IS NULL) < $6::int
       ON CONFLICT DO NOTHING`,
      [`si${newDraftId().slice(-24)}`, userId, name, unit, this.at(), STOCK_ITEMS_MAX],
    );
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM stock_items i
        WHERE i.user_id = $1 AND lower(i.name) = lower($2) AND i.archived_at IS NULL`,
      [userId, name],
    );
    return row ? toItem(row) : null;
  }

  /** `null` — такого товара нет; `name_taken` — имя занято другим. */
  async edit(
    userId: string,
    id: string,
    change: { name?: string; lowAt?: number | null; archived?: true },
  ): Promise<StockItem | 'name_taken' | null> {
    if (change.name !== undefined) {
      const [other] = await this.sql.query(
        `SELECT 1 FROM stock_items WHERE user_id = $1 AND lower(name) = lower($2) AND id <> $3
            AND archived_at IS NULL`,
        [userId, change.name, id],
      );
      if (other) return 'name_taken';
    }
    // Порог сменили — предупредить можно снова.
    const [row] = await this.sql.query<Row>(
      `UPDATE stock_items i
          SET name = COALESCE($3, name),
              low_at = CASE WHEN $4 THEN $5::numeric ELSE low_at END,
              low_notified_at = CASE WHEN $4 THEN NULL ELSE low_notified_at END,
              archived_at = CASE WHEN $6 THEN $7::timestamptz END,
              updated_at = $7::timestamptz
        WHERE i.id = $1 AND i.user_id = $2 AND i.archived_at IS NULL
        RETURNING ${COLUMNS}`,
      [
        id,
        userId,
        change.name ?? null,
        change.lowAt !== undefined,
        change.lowAt ?? null,
        change.archived ?? false,
        this.at(),
      ],
    );
    return row ? toItem(row) : null;
  }

  /**
   * Записать движение. `null` в ответе — товара нет; `move: null` — пересчитали, а остаток и так такой.
   * Повтор того же сообщения вернёт прежнее движение.
   */
  async move(
    userId: string,
    input: MoveInput,
  ): Promise<{ item: StockItem; move: StockMove | null } | null> {
    const rows = await this.sql.query<Row>(
      `INSERT INTO stock_moves (id, user_id, item_id, quantity, reason, source_key, created_at)
       SELECT $1, i.user_id, i.id, n.quantity, $5, $6, $7::timestamptz
         FROM stock_items i,
              LATERAL (SELECT CASE WHEN $5 = 'recount' THEN $4::numeric - ${LEFT}
                                   ELSE $4::numeric END AS quantity) n
        WHERE i.id = $3 AND i.user_id = $2 AND i.archived_at IS NULL AND n.quantity <> 0
       ON CONFLICT DO NOTHING RETURNING ${MOVE}`,
      [
        `sm${newDraftId().slice(-24)}`,
        userId,
        input.itemId,
        input.quantity,
        input.reason,
        input.sourceKey,
        this.at(),
      ],
    );
    const [same] =
      rows.length > 0 || input.sourceKey === null
        ? rows
        : await this.sql.query<Row>(
            `SELECT ${MOVE} FROM stock_moves WHERE user_id = $1 AND source_key = $2`,
            [userId, input.sourceKey],
          );
    const item = await this.get(userId, same ? String(same.item_id) : input.itemId);
    return item && { item, move: same ? toMove(same) : null };
  }

  /** Отменить движение или вернуть его; `null` — такого нет. */
  async undo(
    userId: string,
    id: string,
    voided: boolean,
  ): Promise<{ item: StockItem; move: StockMove } | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE stock_moves
          SET voided_at = CASE WHEN $3 THEN COALESCE(voided_at, $4::timestamptz) END
        WHERE id = $1 AND user_id = $2 RETURNING ${MOVE}`,
      [id, userId, voided, this.at()],
    );
    const item = row && (await this.get(userId, String(row.item_id)));
    return item ? { item, move: toMove(row) } : null;
  }

  /** Новые сверху, вместе с отменёнными. */
  async history(userId: string, itemId: string): Promise<StockMove[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${MOVE} FROM stock_moves WHERE user_id = $1 AND item_id = $2
        ORDER BY created_at DESC, id LIMIT ${STOCK_HISTORY}`,
      [userId, itemId],
    );
    return rows.map(toMove);
  }

  /** `true` — товара мало и об этом ещё не говорили: сказать нужно сейчас. Пополнили — отметка снята. */
  async claimLow(userId: string, id: string): Promise<boolean> {
    const rows = await this.sql.query<Row>(
      `UPDATE stock_items i
          SET low_notified_at = CASE WHEN ${LEFT} <= i.low_at THEN $3::timestamptz END
        WHERE i.id = $1 AND i.user_id = $2 AND i.low_at IS NOT NULL
          AND (${LEFT} <= i.low_at) = (i.low_notified_at IS NULL)
        RETURNING low_notified_at`,
      [id, userId, this.at()],
    );
    return rows.length > 0 && rows[0]!.low_notified_at !== null;
  }
}
