/**
 * Присланные документы в Postgres (docs/SKILLS_V4.md, 4.1 и 7; таблица 0034). Владелец — в каждом
 * запросе. Сам файл не храним: только поля и номер файла в Telegram.
 */

import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import type { Category } from './ledger.js';
import type {
  Paper,
  PaperField,
  PaperFields,
  PaperItem,
  PaperKind,
  PaperStatus,
} from './papers.js';

type Row = Record<string, unknown>;

const COLUMNS = `id, user_id, kind, status, source, telegram_file_id, counterparty, doc_number,
  to_char(doc_date, 'YYYY-MM-DD') AS doc_date, to_char(due_on, 'YYYY-MM-DD') AS due_on,
  amount, currency, details, deal_id, created_at`;
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));

function toPaper(row: Row): Paper {
  const details = row.details as {
    items?: PaperItem[];
    unsure?: PaperField[];
    category?: Category;
    pdf?: boolean;
  };
  return {
    id: String(row.id),
    userId: String(row.user_id),
    kind: row.kind as PaperKind,
    status: row.status as PaperStatus,
    source: row.source as Paper['source'],
    telegramFileId: text(row.telegram_file_id),
    pdf: details.pdf ?? false,
    counterparty: text(row.counterparty),
    number: text(row.doc_number),
    docDate: text(row.doc_date),
    dueOn: text(row.due_on),
    amount: row.amount === null ? null : Number(row.amount),
    currency: text(row.currency),
    items: details.items ?? [],
    unsure: details.unsure ?? [],
    category: details.category ?? 'other',
    dealId: text(row.deal_id),
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

export type PaperInput = PaperFields & {
  source: Paper['source'];
  /** sha256 файла: тот же файл второй раз не читаем. */
  fileHash: string;
  telegramFileId: string | null;
  pdf: boolean;
};

/** Документ для списка в кабинете. */
export interface ListedPaper extends Paper {
  /** Чья это сделка — словами. */
  deal: string | null;
  /** По документу есть запись о расходе. */
  recorded: boolean;
}
export const PAPER_LIST = 50;

const ENTRY = `EXISTS (SELECT 1 FROM ledger_entries e WHERE e.user_id = incoming_documents.user_id
  AND e.document_id = incoming_documents.id AND e.voided_at IS NULL)`;

export interface PaperChange {
  status?: PaperStatus;
  /** Сумма от владельца: сомнений в ней больше нет. */
  amount?: { value: number; currency: string };
  dealId?: string;
}

export type PaperFill = Omit<PaperFields, 'items' | 'unsure'>;

export class PaperStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  /** Тот же файл вернёт прежний документ. */
  async add(userId: string, input: PaperInput): Promise<Paper> {
    const { items, unsure, category, pdf } = input;
    const [row] = await this.sql.query<Row>(
      `INSERT INTO incoming_documents (id, user_id, kind, status, source, file_hash,
         telegram_file_id, counterparty, doc_number, doc_date, due_on, amount, currency, details,
         created_at, updated_at)
       VALUES ($1, $2, $3, 'review', $4, $5, $6, $7, $8, $9::date, $10::date, $11::numeric, $12,
         $13::text::jsonb, $14::timestamptz, $14::timestamptz)
       ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
      [
        `bd${newDraftId().slice(-24)}`,
        userId,
        input.kind,
        input.source,
        input.fileHash,
        input.telegramFileId,
        input.counterparty,
        input.number,
        input.docDate,
        input.dueOn,
        input.amount,
        input.amount === null ? null : input.currency,
        JSON.stringify({ items, unsure, category, pdf }),
        this.at(),
      ],
    );
    const paper = row ? toPaper(row) : await this.byHash(userId, input.fileHash);
    if (!paper) throw new Error('документ не сохранён');
    return paper;
  }

  async byHash(userId: string, fileHash: string): Promise<Paper | null> {
    return this.one('file_hash = $2', [userId, fileHash]);
  }

  async get(userId: string, id: string): Promise<Paper | null> {
    return this.one('id = $2', [userId, id]);
  }

  /** Документ, о сумме которого бот спросил этим сообщением. */
  async byPrompt(userId: string, messageId: number): Promise<Paper | null> {
    return this.one(`details ->> 'prompt' = $2`, [userId, String(messageId)]);
  }

  /** Другой снимок того же листа, по которому уже есть запись: сумма, день и номер совпали. */
  async recordedTwin(userId: string, paper: Paper): Promise<Paper | null> {
    if (paper.amount === null || paper.docDate === null) return null;
    return this.one(
      `id <> $2 AND amount = $3::numeric AND currency = $4 AND doc_date = $5::date
         AND ($6::text IS NULL OR doc_number IS NULL OR doc_number = $6)
         AND ${ENTRY}`,
      [userId, paper.id, paper.amount, paper.currency, paper.docDate, paper.number],
    );
  }

  private async one(where: string, values: unknown[]): Promise<Paper | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM incoming_documents WHERE user_id = $1 AND ${where}
        ORDER BY created_at DESC, id LIMIT 1`,
      values,
    );
    return row ? toPaper(row) : null;
  }

  /** Последние документы, без убранных; с `id` — один, какой бы он ни был. */
  async list(userId: string, id?: string): Promise<ListedPaper[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${COLUMNS}, ${ENTRY} AS recorded,
          (SELECT concat_ws(' — ', customer_name, title) FROM deals
            WHERE deals.id = deal_id AND deals.user_id = $1) AS deal
         FROM incoming_documents WHERE user_id = $1
          AND CASE WHEN $2::text IS NULL THEN status <> 'dismissed' ELSE id = $2 END
        ORDER BY created_at DESC, id LIMIT ${PAPER_LIST}`,
      [userId, id ?? null],
    );
    return rows.map((row) => ({
      ...toPaper(row),
      deal: text(row.deal) || null,
      recorded: row.recorded === true,
    }));
  }

  /**
   * Поля, которые владелец сверил с листом: сомнений больше нет. По документу уже есть запись — не
   * меняем (`false`): иначе документ и деньги разошлись бы.
   */
  async fill(userId: string, id: string, fields: PaperFill): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE incoming_documents SET kind = $3, counterparty = $4, doc_number = $5,
          doc_date = $6::date, due_on = $7::date, amount = $8::numeric, currency = $9,
          details = details || jsonb_build_object('unsure', '[]'::jsonb, 'category', $10::text),
          updated_at = $11::timestamptz
        WHERE user_id = $1 AND id = $2 AND NOT ${ENTRY} RETURNING id`,
      [
        userId,
        id,
        fields.kind,
        fields.counterparty,
        fields.number,
        fields.docDate,
        fields.dueOn,
        fields.amount,
        fields.amount === null ? null : fields.currency,
        fields.category,
        this.at(),
      ],
    );
    return rows.length > 0;
  }

  /** Срок оплаты завтра или сегодня, расхода нет, об этом сроке ещё не напоминали. */
  async due(limit: number): Promise<Paper[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM incoming_documents
        WHERE status <> 'dismissed' AND details ->> 'reminded' IS DISTINCT FROM due_on::text
          AND due_on BETWEEN $1::timestamptz::date - 1 AND $1::timestamptz::date + 2
          AND created_at < $1::timestamptz - interval '12 hours'
          AND NOT ${ENTRY}
        ORDER BY due_on, id LIMIT $2`,
      [this.at(), limit],
    );
    return rows.map(toPaper);
  }

  /** `true` — напоминает этот вызов: отметка одна на срок, на всех серверах. */
  async claimReminder({ userId, id, dueOn }: Paper): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE incoming_documents SET details = details || jsonb_build_object('reminded', $3::text)
        WHERE id = $2 AND user_id = $1 AND details ->> 'reminded' IS DISTINCT FROM $3
        RETURNING id`,
      [userId, id, dueOn],
    );
    return rows.length > 0;
  }

  async releaseReminder({ userId, id }: Paper): Promise<void> {
    await this.sql.query(
      `UPDATE incoming_documents SET details = details - 'reminded' WHERE id = $2 AND user_id = $1`,
      [userId, id],
    );
  }

  async asked(userId: string, id: string, messageId: number): Promise<void> {
    await this.sql.query(
      `UPDATE incoming_documents SET details = details || jsonb_build_object('prompt', $3::text)
        WHERE id = $2 AND user_id = $1`,
      [userId, id, String(messageId)],
    );
  }

  /** `null` — такого документа у владельца нет. Чужая сделка не привязывается. */
  async edit(userId: string, id: string, change: PaperChange): Promise<Paper | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE incoming_documents SET
          status = coalesce($3, status),
          amount = coalesce($4::numeric, amount),
          currency = coalesce($5, currency),
          details = CASE WHEN $4::numeric IS NULL THEN details
            ELSE jsonb_set(details, '{unsure}', coalesce(details -> 'unsure', '[]'::jsonb) - 'amount')
            END,
          deal_id = coalesce((SELECT id FROM deals WHERE id = $6 AND user_id = $1), deal_id),
          updated_at = $7::timestamptz
        WHERE id = $2 AND user_id = $1 RETURNING ${COLUMNS}`,
      [
        userId,
        id,
        change.status ?? null,
        change.amount?.value ?? null,
        change.amount?.currency ?? null,
        change.dealId ?? null,
        this.at(),
      ],
    );
    return row ? toPaper(row) : null;
  }
}
