/**
 * Кто должен — из сделок, готовых счетов и приходов (docs/SKILLS_V4.md, 3.3). Своей таблицы нет: долг
 * всегда считается заново. Владелец — в каждом запросе, у вложенных таблиц тоже.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { DebtFacts } from './debts.js';

type Row = Record<string, unknown>;
export const DEBTS_MAX = 500;
/** Приход по счёту без сделки узнаётся по ключу записи. */
export const debtSource = (key: string, records: number) => `debt:${key}:${records}`;

const INVOICE = `o.user_id = $1 AND o.kind = 'invoice' AND o.status = 'approved' AND o.amount > 0`;
const invoiceJson = `jsonb_build_object('id', o.id, 'number', o.number, 'amount', o.amount,
  'currency', o.currency, 'dueOn', to_char(o.due_on, 'YYYY-MM-DD'))`;
const incomeJson = `jsonb_build_object('amount', l.amount, 'currency', l.currency,
  'voided', l.voided_at IS NOT NULL)`;

const list = <T>(value: unknown): T[] =>
  ((typeof value === 'string' ? JSON.parse(value) : value) as T[] | null) ?? [];
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));

const toFacts = (row: Row): DebtFacts => ({
  dealId: text(row.deal_id),
  customer: text(row.customer),
  title: text(row.title),
  contact: text(row.contact),
  stopped: row.stopped === true,
  agreed:
    row.stage === 'agreed' && row.amount !== null && row.currency !== null
      ? { amount: Number(row.amount), currency: String(row.currency) }
      : null,
  invoices: list(row.invoices),
  incomes: list(row.incomes),
});

export class DebtStore {
  constructor(private readonly sql: SqlRunner) {}

  /** Всё, по чему может быть долг; `key` — одна сделка или счёт без сделки. */
  async facts(userId: string, key: string | null = null): Promise<DebtFacts[]> {
    const [deals, loose] = await Promise.all([
      this.sql.query<Row>(
        `SELECT d.id AS deal_id, d.customer_name AS customer, d.title, d.customer_contact AS contact,
                d.stage, d.amount, d.currency, i.invoices, p.incomes,
                EXISTS (SELECT 1 FROM bot_conversations c WHERE c.id = d.conversation_id
                  AND c.user_id = $1 AND c.followups_opt_out_at IS NOT NULL) AS stopped
           FROM deals d
           LEFT JOIN LATERAL (SELECT jsonb_agg(${invoiceJson} ORDER BY o.approved_at, o.id) AS invoices
             FROM outgoing_documents o WHERE o.deal_id = d.id AND ${INVOICE}) i ON true
           LEFT JOIN LATERAL (SELECT jsonb_agg(${incomeJson}) AS incomes FROM ledger_entries l
             WHERE l.deal_id = d.id AND l.user_id = $1 AND l.kind = 'income') p ON true
          WHERE d.user_id = $1 AND d.closed_at IS NULL AND ($2::text IS NULL OR d.id = $2)
            AND (i.invoices IS NOT NULL OR (d.stage = 'agreed' AND d.amount > 0))
          ORDER BY d.stage_at DESC, d.id LIMIT ${DEBTS_MAX}`,
        [userId, key],
      ),
      this.sql.query<Row>(
        `SELECT o.customer, jsonb_build_array(${invoiceJson}) AS invoices, p.incomes
           FROM outgoing_documents o
           LEFT JOIN LATERAL (SELECT jsonb_agg(${incomeJson}) AS incomes FROM ledger_entries l
             WHERE l.user_id = $1 AND l.kind = 'income'
               AND starts_with(l.source_key, 'debt:' || o.id || ':')) p ON true
          WHERE o.deal_id IS NULL AND ${INVOICE} AND ($2::text IS NULL OR o.id = $2)
          ORDER BY o.created_at DESC, o.id LIMIT ${DEBTS_MAX}`,
        [userId, key],
      ),
    ]);
    return [...deals, ...loose].map(toFacts);
  }

  /** Приходы по сделке: что уже записано. */
  async incomes(userId: string, dealId: string): Promise<DebtFacts['incomes']> {
    const [row] = await this.sql.query<Row>(
      `SELECT jsonb_agg(${incomeJson}) AS incomes FROM ledger_entries l
        WHERE l.user_id = $1 AND l.deal_id = $2 AND l.kind = 'income'`,
      [userId, dealId],
    );
    return list(row?.incomes);
  }
}
