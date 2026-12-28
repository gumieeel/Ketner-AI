/**
 * Доходы и расходы в Postgres (docs/SKILLS_V4.md, 3.1 и 7; таблица 0034). Владелец — в каждом запросе.
 * Запись не удаляется: ошибочная отменяется и в суммы не входит.
 */

import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import type { Category, CategorySum, DayRange, LedgerEntry, LedgerKind } from './ledger.js';

type Row = Record<string, unknown>;

const COLUMNS = `id, user_id, kind, amount, currency, category, note,
  to_char(occurred_on, 'YYYY-MM-DD') AS occurred_on, source, source_key, deal_id, document_id,
  voided_at, created_at`;
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const time = (value: unknown) => new Date(value as string).toISOString();

const toEntry = (row: Row): LedgerEntry => ({
  id: String(row.id),
  userId: String(row.user_id),
  kind: row.kind as LedgerKind,
  amount: Number(row.amount),
  currency: String(row.currency),
  category: row.category as Category,
  note: text(row.note),
  occurredOn: String(row.occurred_on),
  source: row.source as LedgerEntry['source'],
  sourceKey: text(row.source_key),
  dealId: text(row.deal_id),
  documentId: text(row.document_id),
  voidedAt: row.voided_at ? time(row.voided_at) : null,
  createdAt: time(row.created_at),
});

export const LEDGER_LIST = 500;

export type LedgerInput = Pick<
  LedgerEntry,
  'kind' | 'amount' | 'currency' | 'category' | 'note' | 'occurredOn' | 'source' | 'sourceKey'
> & { dealId?: string | null; documentId?: string | null };
export type LedgerChange = Partial<
  Pick<
    LedgerEntry,
    'kind' | 'amount' | 'currency' | 'category' | 'note' | 'occurredOn' | 'dealId'
  > & { voided: boolean }
>;

/** Сделка — только своя: внешний ключ проверяет лишь то, что она есть. */
const ownDeal = (value: string, owner: string) =>
  `(SELECT id FROM deals WHERE id = ${value} AND user_id = ${owner})`;

export class LedgerStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  /** Записей с начала месяца, без убранных: предел без тарифа (plan.ts). */
  async addedThisMonth(userId: string): Promise<number> {
    const [row] = await this.sql.query<{ count: string }>(
      `SELECT count(*) AS count FROM ledger_entries
        WHERE user_id = $1 AND voided_at IS NULL AND created_at >= $2::timestamptz`,
      [userId, `${this.at().slice(0, 7)}-01T00:00:00.000Z`],
    );
    return Number(row?.count ?? 0);
  }

  /** Повтор того же сообщения вернёт прежнюю запись. */
  async add(userId: string, input: LedgerInput): Promise<LedgerEntry> {
    const rows = await this.sql.query<Row>(
      `INSERT INTO ledger_entries (id, user_id, kind, amount, currency, category, note, occurred_on,
         source, source_key, deal_id, document_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $8::date, $9, $10, ${ownDeal('$11', '$2')},
         (SELECT id FROM incoming_documents WHERE id = $12 AND user_id = $2),
         $13::timestamptz, $13::timestamptz)
       ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
      [
        `le${newDraftId().slice(-24)}`,
        userId,
        input.kind,
        input.amount,
        input.currency,
        input.category,
        input.note,
        input.occurredOn,
        input.source,
        input.sourceKey,
        input.dealId ?? null,
        input.documentId ?? null,
        this.at(),
      ],
    );
    if (rows[0]) return toEntry(rows[0]);
    const [same] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM ledger_entries WHERE user_id = $1 AND source_key = $2`,
      [userId, input.sourceKey],
    );
    if (!same) throw new Error('запись учёта не сохранена');
    return toEntry(same);
  }

  async get(userId: string, id: string): Promise<LedgerEntry | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM ledger_entries WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return row ? toEntry(row) : null;
  }

  /** Запись по присланному документу, в том числе отменённая. */
  async ofDocument(userId: string, documentId: string): Promise<LedgerEntry | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM ledger_entries WHERE user_id = $1 AND document_id = $2
        ORDER BY voided_at IS NOT NULL, created_at DESC LIMIT 1`,
      [userId, documentId],
    );
    return row ? toEntry(row) : null;
  }

  /** `null` — такой записи у владельца нет. */
  async edit(userId: string, id: string, change: LedgerChange): Promise<LedgerEntry | null> {
    const values: unknown[] = [id, userId, this.at()];
    const sets = ['updated_at = $3::timestamptz'];
    const set = (column: string, value: unknown, cast = '') => {
      values.push(value);
      sets.push(`${column} = $${values.length}${cast}`);
    };
    if (change.kind !== undefined) set('kind', change.kind);
    if (change.amount !== undefined) set('amount', change.amount, '::numeric');
    if (change.currency !== undefined) set('currency', change.currency);
    if (change.category !== undefined) set('category', change.category);
    if (change.note !== undefined) set('note', change.note);
    if (change.occurredOn !== undefined) set('occurred_on', change.occurredOn, '::date');
    if (change.dealId !== undefined) {
      values.push(change.dealId);
      sets.push(`deal_id = ${ownDeal(`$${values.length}`, '$2')}`);
    }
    if (change.voided !== undefined) {
      sets.push(`voided_at = ${change.voided ? 'coalesce(voided_at, $3::timestamptz)' : 'NULL'}`);
    }
    const [row] = await this.sql.query<Row>(
      `UPDATE ledger_entries SET ${sets.join(', ')} WHERE id = $1 AND user_id = $2
       RETURNING ${COLUMNS}`,
      values,
    );
    return row ? toEntry(row) : null;
  }

  /** Новые сверху, вместе с отменёнными. */
  async list(
    userId: string,
    { from, to }: DayRange,
    limit = LEDGER_LIST,
    /** Отменённые — тоже. */
    voided = true,
  ): Promise<Array<LedgerEntry & { deal: string | null }>> {
    const rows = await this.sql.query<Row>(
      `SELECT ${COLUMNS}, (SELECT concat_ws(' — ', d.customer_name, d.title) FROM deals d
                WHERE d.id = ledger_entries.deal_id AND d.user_id = $1) AS deal
         FROM ledger_entries
        WHERE user_id = $1 AND occurred_on BETWEEN $2::date AND $3::date
          AND (voided_at IS NULL OR $5::boolean)
        ORDER BY ledger_entries.occurred_on DESC, ledger_entries.created_at DESC, id LIMIT $4`,
      [userId, from, to, limit, voided],
    );
    return rows.map((row) => ({ ...toEntry(row), deal: text(row.deal) }));
  }

  async sums(userId: string, { from, to }: DayRange): Promise<CategorySum[]> {
    const rows = await this.sql.query<Row>(
      `SELECT category, currency, sum(amount) AS amount, count(*) AS count FROM ledger_entries
        WHERE user_id = $1 AND voided_at IS NULL AND occurred_on BETWEEN $2::date AND $3::date
        GROUP BY category, currency ORDER BY sum(amount) DESC, category`,
      [userId, from, to],
    );
    return rows.map((row) => ({
      category: row.category as Category,
      currency: String(row.currency),
      amount: Number(row.amount),
      count: Number(row.count),
    }));
  }
}
