/**
 * Умения при удалении аккаунта (docs/SKILLS_V4.md, раздел 7): таблицы 0033 и следующие. Строки
 * принадлежат аккаунту, а не агенту: каскад от решений их не достаёт.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { AccountErasure, ErasureItem } from '../platform/account-erasure.js';

export const SKILLS_ERASURE_STEP = 'skills';

export interface SkillsErasureDeps {
  /** SQL базы после миграций; `null` — базы нет: шаг падает, отчёт неполный. */
  sql: () => SqlRunner | null;
}

const TABLES = [
  { table: 'staff_tasks', what: 'поручения сотрудникам (staff_tasks)' },
  { table: 'staff_members', what: 'сотрудники и их чаты (staff_members)' },
  { table: 'stock_moves', what: 'приход и расход товаров (stock_moves)' },
  { table: 'stock_items', what: 'товары и остатки (stock_items)' },
  { table: 'business_files', what: 'документы бизнеса для ответов ИИ (business_files)' },
  {
    table: 'outgoing_documents',
    what: 'КП, счета, акты и договоры для клиентов (outgoing_documents)',
  },
  { table: 'document_templates', what: 'шаблоны документов (document_templates)' },
  { table: 'ledger_entries', what: 'доходы и расходы (ledger_entries)' },
  { table: 'incoming_documents', what: 'поля присланных документов (incoming_documents)' },
  { table: 'deals', what: 'сделки с именами и контактами клиентов (deals)' },
  { table: 'customers', what: 'база клиентов (customers)' },
  { table: 'business_profiles', what: 'настройки бизнеса (business_profiles)' },
] as const;

export function registerSkillsErasure(registry: AccountErasure, deps: SkillsErasureDeps): void {
  const each = async (run: (sql: SqlRunner, table: string) => Promise<number>) => {
    const sql = deps.sql();
    if (!sql) throw new Error('база не подключена — данные умений не удалены');
    const items: ErasureItem[] = [];
    for (const { table, what } of TABLES) {
      // Миграция ещё не применена — удалять нечего.
      const [exists] = await sql.query<{ ok: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS ok',
        [table],
      );
      items.push({ what, count: exists?.ok ? await run(sql, table) : 0 });
    }
    return items;
  };
  registry.register({
    name: SKILLS_ERASURE_STEP,
    preview: (userId) =>
      each(async (sql, table) => {
        const [row] = await sql.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`,
          [userId],
        );
        return row?.n ?? 0;
      }),
    erase: async (userId) => ({
      items: await each(
        async (sql, table) =>
          (await sql.query(`DELETE FROM ${table} WHERE user_id = $1 RETURNING user_id`, [userId]))
            .length,
      ),
    }),
  });
}
