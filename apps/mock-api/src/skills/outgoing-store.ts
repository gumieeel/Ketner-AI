/**
 * Исходящие документы в Postgres (docs/SKILLS_V4.md, 4.2–4.3 и 7; таблица 0035). Владелец — в каждом
 * запросе; сделка пишется, только если она его же. Готовый документ правкой не меняется: она снова
 * делает его черновиком и гасит ссылку.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import type { OfferLine } from './offers.js';

type Row = Record<string, unknown>;

export type OutgoingKind = 'offer' | 'invoice' | 'act' | 'contract';
export type OutgoingStatus = 'draft' | 'approved' | 'cancelled';

export interface Outgoing {
  id: string;
  userId: string;
  kind: OutgoingKind;
  number: string;
  dealId: string | null;
  customer: string | null;
  status: OutgoingStatus;
  lines: OfferLine[];
  body: string;
  amount: number | null;
  currency: string | null;
  /** Каким днём подписан готовый документ. */
  day: string | null;
  dueOn: string | null;
  /** Просьба владельца и его поправки по порядку. */
  words: string[];
  /** Поля шаблона, которые назвал владелец. */
  fields: Record<string, string>;
  /** Текст из шаблона владельца, а не стандартный. */
  own: boolean;
  /** О чём спросил бот: поправка или как назвать бизнес. */
  asks: OutgoingAsk;
  approvedAt: string | null;
  /** Действующая ссылка для клиента: секрет из адреса `/d/<секрет>`. */
  link: string | null;
  linkUntil: string | null;
  /** Клиент впервые открыл ссылку. */
  viewedAt: string | null;
  createdAt: string;
}
export type OutgoingAsk = 'words' | 'business';

/** Что можно менять у черновика. */
export interface OutgoingContent {
  customer: string | null;
  lines: OfferLine[];
  body: string;
  amount: number | null;
  currency: string;
  words: string[];
  fields?: Record<string, string>;
  own?: boolean;
}

/** Шаблон владельца: свой текст счёта, акта или договора. */
export interface DocumentTemplate {
  kind: OutgoingKind;
  body: string;
  updatedAt: string;
}

/** Сколько дней открывается ссылка. */
export const LINK_DAYS = 30;
export const LINK_SECRET = /^[A-Za-z0-9_-]{43}$/;
const linkHash = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** Как бизнес называет себя в документах. */
export interface BusinessCard {
  name: string;
  /** Телефон, адрес, реквизиты — строками. */
  details: string;
}

const detailsOf = ({ words, fields = {}, own = false }: OutgoingContent) => ({
  words,
  fields,
  own,
});
const COLUMNS = `id, user_id, kind, number, deal_id, customer, status, lines, body, amount, currency,
  to_char(due_on, 'YYYY-MM-DD') AS due_on, details, approved_at, link_until, viewed_at, created_at`;
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const time = (value: unknown) =>
  value === null || value === undefined ? null : new Date(value as string).toISOString();

export class OutgoingStore {
  constructor(
    private readonly sql: SqlRunner,
    /** Ключ сервера: из него и строки базы получается адрес ссылки; одной базы мало. */
    private readonly key: string,
    private readonly now: () => number = Date.now,
  ) {}

  private secret(id: string, nonce: string): string {
    return createHmac('sha256', this.key)
      .update(`outgoing-link:${id}:${nonce}`)
      .digest('base64url');
  }

  private read(row: Row): Outgoing {
    const details = row.details as {
      words?: string[];
      asks?: OutgoingAsk;
      link?: string;
      day?: string;
      fields?: Record<string, string>;
      own?: boolean;
    };
    const linkUntil = time(row.link_until);
    const alive = linkUntil !== null && Date.parse(linkUntil) > this.now();
    return {
      id: String(row.id),
      userId: String(row.user_id),
      kind: row.kind as OutgoingKind,
      number: String(row.number),
      dealId: text(row.deal_id),
      customer: text(row.customer),
      status: row.status as OutgoingStatus,
      lines: row.lines as OfferLine[],
      body: String(row.body),
      amount: row.amount === null ? null : Number(row.amount),
      currency: text(row.currency),
      day: details.day ?? null,
      dueOn: text(row.due_on),
      words: details.words ?? [],
      fields: details.fields ?? {},
      own: details.own ?? false,
      asks: details.asks ?? 'words',
      approvedAt: time(row.approved_at),
      link: alive && details.link ? this.secret(String(row.id), details.link) : null,
      linkUntil: alive ? linkUntil : null,
      viewedAt: time(row.viewed_at),
      createdAt: time(row.created_at)!,
    };
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  /** Следующий номер этого вида. То же сообщение вернёт прежний документ. */
  async add(
    userId: string,
    input: OutgoingContent & {
      kind: OutgoingKind;
      dealId: string | null;
      sourceKey: string | null;
    },
  ): Promise<Outgoing> {
    // Два документа сразу взяли один номер — второй берёт следующий.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [row] = await this.sql.query<Row>(
        `INSERT INTO outgoing_documents (id, user_id, kind, number, deal_id, source_key, customer,
           status, lines, body, amount, currency, details, created_at, updated_at)
         SELECT $2, $1, $3,
                (SELECT COALESCE(max(number::bigint), 0) + 1 FROM outgoing_documents
                  WHERE user_id = $1 AND kind = $3 AND number ~ '^[0-9]{1,9}$')::text,
                (SELECT id FROM deals WHERE id = $4 AND user_id = $1),
                $5, $6, 'draft', $7::text::jsonb, $8, $9::numeric, $10, $11::text::jsonb,
                $12::timestamptz, $12::timestamptz
         ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
        [
          userId,
          `od${newDraftId().slice(-24)}`,
          input.kind,
          input.dealId,
          input.sourceKey,
          input.customer,
          JSON.stringify(input.lines),
          input.body,
          input.amount,
          input.amount === null ? null : input.currency,
          JSON.stringify(detailsOf(input)),
          this.at(),
        ],
      );
      if (row) return this.read(row);
      const same = input.sourceKey
        ? await this.one('source_key = $2', [userId, input.sourceKey])
        : null;
      if (same) return same;
    }
    throw new Error('документ не сохранён');
  }

  get(userId: string, id: string): Promise<Outgoing | null> {
    return this.one('id = $2', [userId, id]);
  }

  /** Последние документы владельца, без убранных. */
  async list(userId: string): Promise<Outgoing[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM outgoing_documents
        WHERE user_id = $1 AND status <> 'cancelled' ORDER BY created_at DESC, id LIMIT 100`,
      [userId],
    );
    return rows.map((row) => this.read(row));
  }

  bySource(userId: string, sourceKey: string): Promise<Outgoing | null> {
    return this.one('source_key = $2', [userId, sourceKey]);
  }

  /** Последний готовый документ сделки из этих видов. */
  ofDeal(userId: string, dealId: string, kinds: readonly OutgoingKind[]): Promise<Outgoing | null> {
    return this.one(`deal_id = $2 AND status = 'approved' AND kind = ANY($3::text[])`, [
      userId,
      dealId,
      kinds,
    ]);
  }

  /** Документ, о котором бот спросил этим сообщением. */
  byPrompt(userId: string, messageId: number): Promise<Outgoing | null> {
    return this.one(`details ->> 'prompt' = $2`, [userId, String(messageId)]);
  }

  private async one(where: string, params: unknown[]): Promise<Outgoing | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM outgoing_documents WHERE user_id = $1 AND ${where}
        ORDER BY created_at DESC LIMIT 1`,
      params,
    );
    return row ? this.read(row) : null;
  }

  async asked(userId: string, id: string, asks: OutgoingAsk, messageId: number): Promise<void> {
    await this.sql.query(
      `UPDATE outgoing_documents
          SET details = details || jsonb_build_object('prompt', $3::text, 'asks', $4::text)
        WHERE user_id = $1 AND id = $2`,
      [userId, id, String(messageId), asks],
    );
  }

  /** Поправка: документ снова черновик, прежняя ссылка больше не открывается. */
  async edit(userId: string, id: string, input: OutgoingContent): Promise<Outgoing | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE outgoing_documents
          SET status = 'draft', approved_at = NULL, link_hash = NULL, link_until = NULL,
              viewed_at = NULL, due_on = NULL, customer = $3, lines = $4::text::jsonb, body = $5,
              amount = $6::numeric, currency = $7, details = details || $8::text::jsonb,
              updated_at = $9::timestamptz
        WHERE user_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [
        userId,
        id,
        input.customer,
        JSON.stringify(input.lines),
        input.body,
        input.amount,
        input.amount === null ? null : input.currency,
        JSON.stringify(detailsOf(input)),
        this.at(),
      ],
    );
    return row ? this.read(row) : null;
  }

  /** Владелец проверил. `null` — уже не черновик или сумма не посчитана; без позиций суммы нет. */
  async approve(
    userId: string,
    id: string,
    { day, dueOn }: { day: string; dueOn: string | null },
  ): Promise<Outgoing | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE outgoing_documents
          SET status = 'approved', approved_at = $3::timestamptz, due_on = $4::date,
              details = details || jsonb_build_object('day', $5::text), updated_at = $3::timestamptz
        WHERE user_id = $1 AND id = $2 AND status = 'draft'
          AND (amount IS NOT NULL OR lines = '[]'::jsonb)
        RETURNING ${COLUMNS}`,
      [userId, id, this.at(), dueOn, day],
    );
    return row ? this.read(row) : null;
  }

  /** Новая ссылка на готовый документ; прежняя перестаёт открываться. */
  async openLink(userId: string, id: string): Promise<Outgoing | null> {
    const nonce = randomBytes(16).toString('base64url');
    const until = new Date(this.now() + LINK_DAYS * 24 * 60 * 60_000).toISOString();
    const [row] = await this.sql.query<Row>(
      `UPDATE outgoing_documents
          SET link_hash = $3, link_until = $4::timestamptz, viewed_at = NULL,
              details = details || jsonb_build_object('link', $5::text)
        WHERE user_id = $1 AND id = $2 AND status = 'approved' RETURNING ${COLUMNS}`,
      [userId, id, linkHash(this.secret(id, nonce)), until, nonce],
    );
    return row ? this.read(row) : null;
  }

  async closeLink(userId: string, id: string): Promise<Outgoing | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE outgoing_documents SET link_hash = NULL, link_until = NULL
        WHERE user_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [userId, id],
    );
    return row ? this.read(row) : null;
  }

  /** Документ по ссылке клиента — без владельца: секрет и есть право. */
  async byLink(secret: string): Promise<Outgoing | null> {
    if (!LINK_SECRET.test(secret)) return null;
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM outgoing_documents
        WHERE link_hash = $1 AND link_until > $2::timestamptz AND status = 'approved'`,
      [linkHash(secret), this.at()],
    );
    return row ? this.read(row) : null;
  }

  /** `true` — клиент открыл впервые. */
  async viewed(userId: string, id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE outgoing_documents SET viewed_at = $3::timestamptz
        WHERE user_id = $1 AND id = $2 AND viewed_at IS NULL AND link_hash IS NOT NULL
        RETURNING id`,
      [userId, id, this.at()],
    );
    return rows.length > 0;
  }

  async cancel(userId: string, id: string): Promise<Outgoing | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE outgoing_documents
          SET status = 'cancelled', link_hash = NULL, link_until = NULL, updated_at = $3::timestamptz,
              source_key = CASE WHEN source_key LIKE 'from:%' THEN NULL ELSE source_key END
        WHERE user_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [userId, id, this.at()],
    );
    return row ? this.read(row) : null;
  }

  async linkDeal(userId: string, id: string, dealId: string): Promise<void> {
    await this.sql.query(
      `UPDATE outgoing_documents SET deal_id = d.id FROM deals d
        WHERE outgoing_documents.user_id = $1 AND outgoing_documents.id = $2
          AND d.id = $3 AND d.user_id = $1`,
      [userId, id, dealId],
    );
  }

  /** Шаблоны владельца: на каждый вид — последний. */
  async templates(userId: string): Promise<DocumentTemplate[]> {
    const rows = await this.sql.query<Row>(
      `SELECT DISTINCT ON (kind) kind, body, updated_at FROM document_templates
        WHERE user_id = $1 ORDER BY kind, updated_at DESC`,
      [userId],
    );
    return rows.map((row) => ({
      kind: row.kind as OutgoingKind,
      body: String(row.body),
      updatedAt: time(row.updated_at)!,
    }));
  }

  async template(userId: string, kind: OutgoingKind): Promise<DocumentTemplate | null> {
    return (await this.templates(userId)).find((item) => item.kind === kind) ?? null;
  }

  /** Один шаблон на вид: новый текст заменяет прежний; готовые документы не меняются. */
  async saveTemplate(userId: string, kind: OutgoingKind, name: string, body: string) {
    const [row] = await this.sql.query(
      `UPDATE document_templates SET body = $3, updated_at = $4::timestamptz
        WHERE user_id = $1 AND kind = $2 RETURNING id`,
      [userId, kind, body, this.at()],
    );
    if (row) return;
    await this.sql.query(
      `INSERT INTO document_templates (id, user_id, kind, name, body, created_at, updated_at)
       VALUES ($2, $1, $3, $4, $5, $6::timestamptz, $6::timestamptz)`,
      [userId, `dt${newDraftId().slice(-24)}`, kind, name, body, this.at()],
    );
  }

  async dropTemplate(userId: string, kind: OutgoingKind): Promise<void> {
    await this.sql.query('DELETE FROM document_templates WHERE user_id = $1 AND kind = $2', [
      userId,
      kind,
    ]);
  }

  async business(userId: string): Promise<BusinessCard | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT settings #>> '{business,name}' AS name, settings #>> '{business,details}' AS details
         FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    return row?.name ? { name: String(row.name), details: text(row.details) ?? '' } : null;
  }

  async saveBusiness(userId: string, card: BusinessCard): Promise<void> {
    await this.sql.query(
      `INSERT INTO business_profiles (user_id, settings)
       VALUES ($1, jsonb_build_object('business', $2::text::jsonb))
       ON CONFLICT (user_id) DO UPDATE
          SET settings = business_profiles.settings || jsonb_build_object('business', $2::text::jsonb),
              updated_at = $3::timestamptz`,
      [userId, JSON.stringify(card), this.at()],
    );
  }
}
