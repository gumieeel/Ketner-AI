/**
 * Почта при удалении аккаунта (docs/PRODUCT_V2.md, 2.4): ящики с паролями приложений, письма
 * (каскадом от ящиков) и примеры писем владельца. Сам пароль приложения живёт у почтового сервиса — отозвать его может только
 * владелец, об этом говорит заметка отчёта.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { AccountErasure, ErasureItem } from '../platform/account-erasure.js';
import type { MailStyleStore } from './style.js';

export const MAIL_ERASURE_STEP = 'mail';

export interface MailErasureDeps {
  /** SQL базы после миграций; `null` — базы нет: шаг падает, отчёт неполный. */
  sql: () => SqlRunner | null;
  /** Примеры писем для тона черновиков. */
  styles: Pick<MailStyleStore, 'of' | 'remove'>;
}

interface Counts {
  accounts: number;
  active: number;
  messages: number;
  styles: number;
}

const items = (counts: Counts): ErasureItem[] => [
  { what: 'почтовые ящики с паролями приложений (email_accounts)', count: counts.accounts },
  { what: 'письма и их разбор (email_messages)', count: counts.messages },
  { what: 'как владелец пишет письма (mail_style)', count: counts.styles },
];

export function registerMailErasure(registry: AccountErasure, deps: MailErasureDeps): void {
  const count = async (userId: string): Promise<{ sql: SqlRunner; counts: Counts }> => {
    const sql = deps.sql();
    if (!sql) throw new Error('база не подключена — почта не удалена');
    const styles = deps.styles.of(userId) ? 1 : 0;
    // Миграция 0028 ещё не применена — удалять нечего.
    const [table] = await sql.query<{ ok: boolean }>(
      `SELECT to_regclass('email_accounts') IS NOT NULL AS ok`,
    );
    if (!table?.ok) return { sql, counts: { accounts: 0, active: 0, messages: 0, styles } };
    const [row] = await sql.query<Omit<Counts, 'styles'>>(
      `SELECT (SELECT count(*)::int FROM email_accounts WHERE user_id = $1) AS accounts,
              (SELECT count(*)::int FROM email_accounts
                WHERE user_id = $1 AND secret_enc IS NOT NULL) AS active,
              (SELECT count(*)::int FROM email_messages WHERE user_id = $1) AS messages`,
      [userId],
    );
    return { sql, counts: { ...row!, styles } };
  };

  registry.register({
    name: MAIL_ERASURE_STEP,
    preview: async (userId) => items((await count(userId)).counts),
    async erase(userId) {
      const { sql, counts } = await count(userId);
      await deps.styles.remove(userId);
      if (counts.accounts > 0) {
        await sql.query(`DELETE FROM email_accounts WHERE user_id = $1`, [userId]);
      }
      return {
        items: items(counts),
        notes:
          counts.active > 0
            ? [
                `паролей приложений стёрто: ${counts.active} — у почтового сервиса они ещё действуют, отозвать их может только владелец в настройках почты`,
              ]
            : [],
      };
    },
  });
}
