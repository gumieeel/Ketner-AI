/**
 * База клиентов в Postgres (docs/SKILLS_V4.md, 2.7; таблица 0039). Владелец — в каждом запросе.
 * Клиент появляется сам: у сделки есть контакт — есть и карточка. Руками и из файла — тоже.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import {
  CUSTOMERS_MAX,
  QUIET_DAYS,
  cleanCustomer,
  contactFields,
  filled,
  mailKey,
  newCustomerId,
  phoneKey,
  searchDigits,
  type Customer,
  type CustomerFields,
  type CustomerFilter,
  type CustomerSource,
} from './customers.js';
import { CONTACT_KEEP_MONTHS, DEAL_COLUMNS, toDeal } from './deal-store.js';
import type { Deal } from './deals.js';

type Row = Record<string, unknown>;
const time = (value: unknown) => new Date(value as string).toISOString();
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const json = <T>(value: unknown): T => (typeof value === 'string' ? JSON.parse(value) : value) as T;

/** Список меток — JSON: драйверы отдают массивы по-разному. */
const COLUMNS = `c.id, c.name, c.phone, c.email, c.note, to_jsonb(c.tags) AS tags, c.source, c.version,
  c.created_at`;
const inList = (index: number) => `IN (SELECT jsonb_array_elements_text($${index}::text::jsonb))`;
const tagArray = (from: string) => `ARRAY(SELECT jsonb_array_elements_text(${from}))`;

const toCustomer = (row: Row): Customer => ({
  id: String(row.id),
  name: text(row.name),
  phone: text(row.phone),
  email: text(row.email),
  note: text(row.note),
  tags: json<string[]>(row.tags),
  source: row.source as CustomerSource,
  version: Number(row.version),
  createdAt: time(row.created_at),
});

export interface Sum {
  currency: string;
  amount: number;
}
export interface CustomerRow extends Customer {
  deals: number;
  openDeals: number;
  /** Сумма оплаченных сделок. */
  bought: Sum[];
  /** Последнее движение по сделкам, а без них — когда появился. */
  lastAt: string;
}
export interface CustomerHistory {
  deals: Deal[];
  documents: Array<{
    id: string;
    kind: string;
    number: string;
    status: string;
    amount: number | null;
    currency: string | null;
    createdAt: string;
  }>;
  payments: Array<Sum & { id: string; note: string | null; occurredOn: string }>;
  visits: Array<{ id: string; service: string; startsAt: string; status: string }>;
}
export interface ImportResult {
  added: number;
  updated: number;
  /** Уже были и ничего нового в файле о них нет. */
  same: number;
  /** Ни имени, ни контакта. */
  empty: number;
  /** Не поместились. */
  over: number;
}

export const CUSTOMER_PAGE = 50;
const HISTORY_ROWS = 50;
const SEVERAL = 'several';
/** Новых клиентов за обход: остальные — в следующий. */
const COLLECT_ROWS = 500;

const REAL = `d.lost_reason IS DISTINCT FROM 'not_a_deal'`;
const STATS = `LEFT JOIN LATERAL (
    SELECT count(*) AS deals, count(*) FILTER (WHERE d.closed_at IS NULL) AS open_deals,
           count(*) FILTER (WHERE d.stage = 'won') AS won, max(d.stage_at) AS last_at
      FROM deals d WHERE d.customer_id = c.id AND d.user_id = c.user_id AND ${REAL}) s ON true`;
const BOUGHT = `COALESCE((SELECT jsonb_agg(jsonb_build_object('currency', b.currency, 'amount', b.amount)
      ORDER BY b.amount DESC)
    FROM (SELECT d.currency, sum(d.amount) AS amount FROM deals d
           WHERE d.customer_id = c.id AND d.user_id = c.user_id AND d.stage = 'won'
             AND d.amount IS NOT NULL GROUP BY d.currency) b), '[]'::jsonb) AS bought`;
const LAST = 'GREATEST(s.last_at, c.created_at)';

export class CustomerStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  /**
   * Сделки с контактом → клиенты. Повторять можно сколько угодно: второй раз ничего не изменится.
   * Возвращает, сколько клиентов появилось.
   */
  async collect(userId: string): Promise<number> {
    const missing = await this.sql.query<Row>(
      `SELECT DISTINCT ON (d.contact_key) d.contact_key, d.customer_contact, d.customer_name,
              min(d.created_at) OVER (PARTITION BY d.contact_key) AS since
         FROM deals d
        WHERE d.user_id = $1 AND d.customer_id IS NULL AND d.contact_key IS NOT NULL AND ${REAL}
          AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.user_id = $1
                AND d.contact_key IN (c.phone_key, c.mail_key))
          AND (SELECT count(*) FROM customers c WHERE c.user_id = $1) < $2::int
        ORDER BY d.contact_key, d.customer_name IS NULL, d.created_at DESC LIMIT ${COLLECT_ROWS}`,
      [userId, CUSTOMERS_MAX],
    );
    const added = await this.insert(
      userId,
      missing.map((row) => ({
        ...contactFields(String(row.customer_contact), String(row.contact_key)),
        name: text(row.customer_name),
        note: null,
        tags: [],
        createdAt: time(row.since),
      })),
      'deal',
    );
    await this.link(userId);
    return added;
  }

  /** Сделка находит своего клиента по контакту; имя, которого в карточке не было, берём из сделки. */
  private async link(userId: string): Promise<void> {
    await this.sql.query(
      `UPDATE deals d SET customer_id = c.id FROM customers c
        WHERE d.user_id = $1 AND c.user_id = $1 AND d.customer_id IS NULL
          AND d.contact_key IS NOT NULL AND d.contact_key IN (c.phone_key, c.mail_key)`,
      [userId],
    );
    await this.sql.query(
      `UPDATE customers c SET name = n.name, updated_at = $2::timestamptz
         FROM (SELECT DISTINCT ON (d.customer_id) d.customer_id, d.customer_name AS name FROM deals d
                WHERE d.user_id = $1 AND d.customer_id IS NOT NULL AND d.customer_name IS NOT NULL
                ORDER BY d.customer_id, d.created_at DESC) n
        WHERE c.id = n.customer_id AND c.user_id = $1 AND c.name IS NULL AND c.edited_at IS NULL`,
      [userId, this.at()],
    );
  }

  private async insert(
    userId: string,
    rows: ReadonlyArray<CustomerFields & { id?: string; createdAt?: string }>,
    source: CustomerSource,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const at = this.at();
    const added = await this.sql.query(
      `INSERT INTO customers (id, user_id, name, phone, email, phone_key, mail_key, note, tags, source,
         edited_at, created_at, updated_at)
       SELECT r.id, $1, r.name, r.phone, r.email, r.phone_key, r.mail_key, r.note, ${tagArray('r.tags')},
              $3, CASE WHEN $3 <> 'deal' THEN $4::timestamptz END, r.created_at, $4::timestamptz
         FROM jsonb_to_recordset($2::text::jsonb) AS r(id text, name text, phone text, email text,
           phone_key text, mail_key text, note text, tags jsonb, created_at timestamptz)
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        userId,
        JSON.stringify(
          rows.map((row) => ({
            id: row.id ?? newCustomerId(),
            name: row.name,
            phone: row.phone,
            email: row.email,
            phone_key: phoneKey(row.phone),
            mail_key: mailKey(row.email),
            note: row.note,
            tags: row.tags,
            created_at: row.createdAt ?? at,
          })),
        ),
        source,
        at,
      ],
    );
    return added.length;
  }

  async count(userId: string): Promise<number> {
    const [row] = await this.sql.query<Row>(
      'SELECT count(*) AS count FROM customers WHERE user_id = $1',
      [userId],
    );
    return Number(row?.count ?? 0);
  }

  /** Страница списка: последние обращения сверху. `among` — только эти клиенты (кто должен). */
  async list(
    userId: string,
    {
      query = '',
      filter = 'all',
      page = 0,
      limit = CUSTOMER_PAGE,
      among,
    }: {
      query?: string;
      filter?: CustomerFilter;
      page?: number;
      limit?: number;
      among?: readonly string[];
    } = {},
  ): Promise<{ customers: CustomerRow[]; total: number }> {
    const words = query.trim().toLowerCase();
    const like = `%${words.replace(/[\\%_]/gu, '\\$&')}%`;
    const digits = searchDigits(words);
    const rows = await this.sql.query<Row>(
      `SELECT ${COLUMNS}, s.deals, s.open_deals, ${BOUGHT}, ${LAST} AS last_at,
              count(*) OVER () AS total
         FROM customers c ${STATS}
        WHERE c.user_id = $1
          AND ($2 = '' OR lower(c.name) LIKE $3 OR lower(c.email) LIKE $3 OR lower(c.phone) LIKE $3
            OR lower(c.note) LIKE $3 OR lower(array_to_string(c.tags, ' ')) LIKE $3
            OR c.phone_key LIKE $4)
          AND ($5::text IS NULL OR c.id ${inList(5)})
          AND ($6 <> 'open' OR s.open_deals > 0)
          AND ($6 <> 'quiet' OR (s.open_deals = 0 AND s.won > 0
            AND s.last_at < $7::timestamptz - make_interval(days => ${QUIET_DAYS})))
        ORDER BY last_at DESC, c.id LIMIT $8::int OFFSET $9::int`,
      [
        userId,
        words,
        like,
        digits ? `%${digits}%` : null,
        among ? JSON.stringify([...new Set(among)]) : null,
        filter,
        this.at(),
        limit,
        page * limit,
      ],
    );
    return {
      customers: rows.map((row) => ({
        ...toCustomer(row),
        deals: Number(row.deals),
        openDeals: Number(row.open_deals),
        bought: sums(row.bought),
        lastAt: time(row.last_at),
      })),
      total: Number(rows[0]?.total ?? 0),
    };
  }

  async get(userId: string, id: string): Promise<Customer | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM customers c WHERE c.id = $2 AND c.user_id = $1`,
      [userId, id],
    );
    return row ? toCustomer(row) : null;
  }

  /** Чьи это сделки: номер сделки → номер клиента. */
  async ofDeals(userId: string, dealIds: readonly string[]): Promise<Map<string, string>> {
    if (dealIds.length === 0) return new Map();
    const rows = await this.sql.query<Row>(
      `SELECT id, customer_id FROM deals
        WHERE user_id = $1 AND customer_id IS NOT NULL AND id ${inList(2)}`,
      [userId, JSON.stringify(dealIds)],
    );
    return new Map(rows.map((row) => [String(row.id), String(row.customer_id)]));
  }

  /** Клиент с таким же телефоном или почтой. */
  async same(
    userId: string,
    { phone, email }: Pick<CustomerFields, 'phone' | 'email'>,
    except: string | null = null,
  ): Promise<string | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT id FROM customers WHERE user_id = $1 AND (phone_key = $2 OR mail_key = $3)
          AND id IS DISTINCT FROM $4 ORDER BY phone_key = $2 DESC NULLS LAST LIMIT 1`,
      [userId, phoneKey(phone), mailKey(email), except],
    );
    return row ? String(row.id) : null;
  }

  async add(
    userId: string,
    fields: CustomerFields,
  ): Promise<{ ok: true; customer: Customer } | { ok: false; same: string | null }> {
    const id = newCustomerId();
    if ((await this.insert(userId, [{ ...fields, id }], 'manual')) === 0) {
      return { ok: false, same: await this.same(userId, fields) };
    }
    await this.link(userId);
    return { ok: true, customer: (await this.get(userId, id))! };
  }

  /** Правка владельца: `version` — та, что он видел. */
  async edit(
    userId: string,
    id: string,
    fields: CustomerFields,
    version: number,
  ): Promise<
    | { ok: true; customer: Customer }
    | { ok: false; why: 'missing' | 'changed' }
    | { ok: false; why: 'taken'; same: string | null }
  > {
    try {
      const rows = await this.sql.query(
        `UPDATE customers SET name = $4, phone = $5, email = $6, phone_key = $7, mail_key = $8,
                note = $9, tags = ${tagArray('$10::text::jsonb')}, version = version + 1,
                edited_at = $11::timestamptz, updated_at = $11::timestamptz
          WHERE id = $2 AND user_id = $1 AND version = $3::int RETURNING id`,
        [
          userId,
          id,
          version,
          fields.name,
          fields.phone,
          fields.email,
          phoneKey(fields.phone),
          mailKey(fields.email),
          fields.note,
          JSON.stringify(fields.tags),
          this.at(),
        ],
      );
      const customer = await this.get(userId, id);
      if (!customer) return { ok: false, why: 'missing' };
      if (rows.length === 0) return { ok: false, why: 'changed' };
      await this.link(userId);
      return { ok: true, customer };
    } catch (error) {
      if ((error as { code?: string }).code !== '23505') throw error;
      return { ok: false, why: 'taken', same: await this.same(userId, fields, id) };
    }
  }

  /**
   * Строки файла. Тот же телефон или почта — тот же клиент: пустое дописываем, написанное владельцем не
   * меняем. Без контакта узнаём по имени, если оно такое одно.
   */
  async import(
    userId: string,
    input: ReadonlyArray<Parameters<typeof cleanCustomer>[0]>,
  ): Promise<ImportResult> {
    const result: ImportResult = { added: 0, updated: 0, same: 0, empty: 0, over: 0 };
    const rows = input.flatMap((item) => {
      const row = cleanCustomer(item);
      if (!row) result.empty += 1;
      return row ? [row] : [];
    });
    const known = await this.known(userId, rows);
    const fresh = new Map<string, CustomerFields & { id: string }>();
    const changed = new Map<string, CustomerFields>();
    const index = new Map<string, string>();
    const keysOf = (row: CustomerFields) => {
      const keys = [phoneKey(row.phone), mailKey(row.email)].filter((key) => key !== null);
      return keys.length > 0 ? keys : [`name:${(row.name ?? row.phone ?? '').toLowerCase()}`];
    };
    const remember = (id: string, row: CustomerFields) => {
      const name = `name:${(row.name ?? row.phone ?? '').toLowerCase()}`;
      for (const key of keysOf(row)) if (!index.has(key)) index.set(key, id);
      // Двое с одним именем: строку без контакта не к кому отнести.
      index.set(name, (index.get(name) ?? id) === id ? id : SEVERAL);
    };
    for (const customer of known) remember(customer.id, customer);
    const old = new Map<string, CustomerFields>(known.map((item) => [item.id, item]));
    let room = Math.max(0, CUSTOMERS_MAX - (await this.count(userId)));
    for (const row of rows) {
      const id = keysOf(row)
        .map((key) => index.get(key))
        .find((found) => found !== undefined);
      if (id === SEVERAL) {
        result.same += 1;
        continue;
      }
      if (id === undefined) {
        if (room <= 0) {
          result.over += 1;
          continue;
        }
        room -= 1;
        const made = { ...row, id: newCustomerId() };
        fresh.set(made.id, made);
        remember(made.id, made);
        continue;
      }
      const before = changed.get(id) ?? fresh.get(id) ?? old.get(id)!;
      const next = filled(before, row);
      // Второй контакт уже у другого клиента: двух людей в одного не склеиваем.
      const clash = next && keysOf(next).some((key) => (index.get(key) ?? id) !== id);
      if (!next || clash) {
        result.same += 1;
        continue;
      }
      if (fresh.has(id)) {
        fresh.set(id, { ...next, id });
        result.same += 1;
      } else {
        if (!changed.has(id)) result.updated += 1;
        changed.set(id, next);
      }
      remember(id, next);
    }
    result.added = await this.insert(userId, [...fresh.values()], 'import');
    if (changed.size > 0) {
      await this.sql.query(
        `UPDATE customers c SET name = r.name, phone = r.phone, email = r.email, phone_key = r.phone_key,
                mail_key = r.mail_key, note = r.note, tags = ${tagArray('r.tags')},
                version = c.version + 1, edited_at = $3::timestamptz, updated_at = $3::timestamptz
           FROM jsonb_to_recordset($2::text::jsonb) AS r(id text, name text, phone text, email text,
             phone_key text, mail_key text, note text, tags jsonb)
          WHERE c.id = r.id AND c.user_id = $1`,
        [
          userId,
          JSON.stringify(
            [...changed].map(([id, row]) => ({
              ...row,
              id,
              phone_key: phoneKey(row.phone),
              mail_key: mailKey(row.email),
            })),
          ),
          this.at(),
        ],
      );
    }
    await this.link(userId);
    return result;
  }

  /** Кто из файла уже есть: по телефону, почте, а без контакта — по имени. */
  private async known(userId: string, rows: readonly CustomerFields[]): Promise<Customer[]> {
    const keys = rows.flatMap((row) => [phoneKey(row.phone), mailKey(row.email)]);
    const names = rows
      .filter((row) => !phoneKey(row.phone) && !mailKey(row.email))
      .map((row) => row.name?.toLowerCase() ?? null);
    const only = (items: ReadonlyArray<string | null>) =>
      JSON.stringify([...new Set(items.filter((item) => item !== null))]);
    const found = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM customers c
        WHERE c.user_id = $1 AND (c.phone_key ${inList(2)} OR c.mail_key ${inList(2)}
           OR lower(c.name) ${inList(3)})
        ORDER BY c.created_at, c.id`,
      [userId, only(keys), only(names)],
    );
    return found.map(toCustomer);
  }

  /** Всё, что было с клиентом: сделки, документы, оплаты и записи. */
  async history(userId: string, id: string): Promise<CustomerHistory> {
    const deals = `(SELECT d.id FROM deals d WHERE d.user_id = $1 AND d.customer_id = $2 AND ${REAL})`;
    const params = [userId, id];
    const [found, documents, payments, visits] = await Promise.all([
      this.sql.query<Row>(
        `SELECT ${DEAL_COLUMNS} FROM deals d WHERE d.user_id = $1 AND d.customer_id = $2 AND ${REAL}
          ORDER BY d.closed_at IS NOT NULL, d.stage_at DESC, d.id LIMIT ${HISTORY_ROWS}`,
        params,
      ),
      this.sql.query<Row>(
        `SELECT id, kind, number, status, amount, currency, created_at FROM outgoing_documents
          WHERE user_id = $1 AND status <> 'cancelled' AND deal_id IN ${deals}
          ORDER BY created_at DESC, id LIMIT ${HISTORY_ROWS}`,
        params,
      ),
      this.sql.query<Row>(
        `SELECT id, amount, currency, note, to_char(occurred_on, 'YYYY-MM-DD') AS occurred_on
           FROM ledger_entries
          WHERE user_id = $1 AND kind = 'income' AND voided_at IS NULL AND deal_id IN ${deals}
          ORDER BY ledger_entries.occurred_on DESC, id LIMIT ${HISTORY_ROWS}`,
        params,
      ),
      this.sql.query<Row>(
        `SELECT b.id, b.service_name, b.starts_at, b.status FROM agent_bookings b
          WHERE b.user_id = $1 AND b.status IN ('awaiting_owner', 'confirmed', 'cancelled')
            AND b.conversation_id IN (SELECT d.conversation_id FROM deals d
              WHERE d.user_id = $1 AND d.customer_id = $2 AND d.conversation_id IS NOT NULL)
          ORDER BY b.starts_at DESC, b.id LIMIT ${HISTORY_ROWS}`,
        params,
      ),
    ]);
    return {
      deals: found.map(toDeal),
      documents: documents.map((row) => ({
        id: String(row.id),
        kind: String(row.kind),
        number: String(row.number),
        status: String(row.status),
        amount: row.amount === null ? null : Number(row.amount),
        currency: text(row.currency),
        createdAt: time(row.created_at),
      })),
      payments: payments.map((row) => ({
        id: String(row.id),
        amount: Number(row.amount),
        currency: String(row.currency),
        note: text(row.note),
        occurredOn: String(row.occurred_on),
      })),
      visits: visits.map((row) => ({
        id: String(row.id),
        service: String(row.service_name),
        startsAt: time(row.starts_at),
        status: String(row.status),
      })),
    };
  }

  /** Сумма оплаченных сделок клиента. */
  async bought(userId: string, id: string): Promise<Sum[]> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${BOUGHT} FROM customers c WHERE c.id = $2 AND c.user_id = $1`,
      [userId, id],
    );
    return sums(row?.bought);
  }

  /**
   * Клиент из сделки, которого владелец сам не трогал, живёт столько же, сколько контакт в сделке: 12
   * месяцев после закрытия последней. Карточки, которые владелец завёл или правил, — пока он их не удалит.
   */
  async purge(): Promise<number> {
    const rows = await this.sql.query(
      `DELETE FROM customers c WHERE c.source = 'deal' AND c.edited_at IS NULL
          AND c.created_at < $1::timestamptz - interval '1 day'
          AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.customer_id = c.id AND ${REAL}
            AND (d.closed_at IS NULL
              OR d.closed_at >= $1::timestamptz - make_interval(months => ${CONTACT_KEEP_MONTHS})))
        RETURNING c.id`,
      [this.at()],
    );
    return rows.length;
  }
}

const sums = (value: unknown): Sum[] =>
  json<Sum[]>(value ?? []).map(({ currency, amount }) => ({ currency, amount: Number(amount) }));
