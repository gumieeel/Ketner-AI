/**
 * Документы бизнеса (docs/SKILLS_V4.md, 4.4; таблица 0036): прайс, регламент, договор. Текст извлёк
 * браузер, файла здесь нет. Владелец — в каждом запросе.
 */

import { newDraftId } from '../builder/draft-mode.js';
import type {
  MaterialBuildResult,
  MaterialFormat,
  MaterialSection,
} from '../builder/tools/materials.js';
import type { SqlRunner } from '../code/postgres-driver.js';

export const FILES_MAX = 20;
/** Знаков во всех документах владельца: столько текста поиск читает за один вопрос. */
export const FILES_CHARS = 1_000_000;

export interface BusinessFile {
  id: string;
  name: string;
  format: MaterialFormat;
  sizeBytes: number;
  charCount: number;
  forCustomers: boolean;
  createdAt: string;
}
/** Документ с текстом — для поиска. */
export interface FileText {
  name: string;
  sections: MaterialSection[];
}

type Row = Record<string, unknown>;
const COLUMNS = 'id, name, format, size_bytes, char_count, for_customers, created_at';
const toFile = (row: Row): BusinessFile => ({
  id: String(row.id),
  name: String(row.name),
  format: row.format as MaterialFormat,
  sizeBytes: Number(row.size_bytes),
  charCount: Number(row.char_count),
  forCustomers: row.for_customers === true,
  createdAt: new Date(row.created_at as string).toISOString(),
});

export class BusinessFileStore {
  constructor(private readonly sql: SqlRunner) {}

  async list(userId: string): Promise<BusinessFile[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM business_files WHERE user_id = $1 ORDER BY created_at DESC, id`,
      [userId],
    );
    return rows.map(toFile);
  }

  /** `duplicate` — такой текст уже есть; `full` — кончились места или знаки. */
  async add(
    userId: string,
    file: Extract<MaterialBuildResult, { ok: true }>,
  ): Promise<{ status: 'created' | 'duplicate'; file: BusinessFile } | { status: 'full' }> {
    const [same] = await this.sql.query<Row>(
      `SELECT ${COLUMNS} FROM business_files WHERE user_id = $1 AND content_hash = $2`,
      [userId, file.contentHash],
    );
    if (same) return { status: 'duplicate', file: toFile(same) };
    const [row] = await this.sql.query<Row>(
      `INSERT INTO business_files (id, user_id, name, format, size_bytes, char_count, sections, content_hash)
       SELECT $1, $2, $3, $4, $5, $6::integer, $7::text::jsonb, $8
        WHERE (SELECT count(*) < ${FILES_MAX} AND coalesce(sum(char_count), 0) + $6::integer <= ${FILES_CHARS}
                 FROM business_files WHERE user_id = $2)
       ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
      [
        `fl${newDraftId().slice(-24)}`,
        userId,
        file.name,
        file.format,
        file.sizeBytes,
        file.charCount,
        JSON.stringify(file.sections),
        file.contentHash,
      ],
    );
    return row ? { status: 'created', file: toFile(row) } : { status: 'full' };
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `DELETE FROM business_files WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId],
    );
    return rows.length > 0;
  }

  /** Отвечать ли по документу клиентам; `null` — такого документа нет. */
  async setForCustomers(userId: string, id: string, open: boolean): Promise<BusinessFile | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE business_files SET for_customers = $3, updated_at = now()
        WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
      [id, userId, open],
    );
    return row ? toFile(row) : null;
  }

  /** Названия документов, открытых клиентам. */
  async openNames(userId: string): Promise<string[]> {
    const rows = await this.sql.query<Row>(
      `SELECT name FROM business_files WHERE user_id = $1 AND for_customers
        ORDER BY created_at DESC, id`,
      [userId],
    );
    return rows.map(({ name }) => String(name));
  }

  /** `forCustomers` — только открытые клиентам. */
  async texts(userId: string, { forCustomers = false } = {}): Promise<FileText[]> {
    const rows = await this.sql.query<Row>(
      `SELECT name, sections FROM business_files
        WHERE user_id = $1 AND (for_customers OR NOT $2::boolean) ORDER BY created_at DESC, id`,
      [userId, forCustomers],
    );
    return rows.map(({ name, sections }) => ({
      name: String(name),
      sections: (typeof sections === 'string'
        ? JSON.parse(sections)
        : sections) as MaterialSection[],
    }));
  }
}
