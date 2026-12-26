/**
 * Bitrix24 при удалении аккаунта (docs/BITRIX24.md, 2): строки с зашифрованной ссылкой. Сам вебхук
 * живёт в Bitrix24 — удалить его может только владелец, об этом говорит заметка отчёта.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { AccountErasure, ErasureItem } from '../platform/account-erasure.js';
import type { Bitrix24Store } from './store.js';

export const BITRIX24_ERASURE_STEP = 'bitrix24';

export interface Bitrix24ErasureDeps {
  /** SQL базы после миграций; `null` — базы нет: шаг падает, отчёт неполный. */
  sql: () => SqlRunner | null;
  /** Память сервера; у скрипта поддержки её нет. */
  store: Pick<Bitrix24Store, 'forget'> | null;
}

export function registerBitrix24Erasure(registry: AccountErasure, deps: Bitrix24ErasureDeps): void {
  const count = async (userId: string) => {
    const sql = deps.sql();
    if (!sql) throw new Error('база не подключена — Bitrix24 не удалён');
    // Миграция 0031 ещё не применена — удалять нечего.
    const [table] = await sql.query<{ ok: boolean }>(
      `SELECT to_regclass('bitrix24_connections') IS NOT NULL AS ok`,
    );
    const [counts = { rows: 0, active: 0 }] = table?.ok
      ? await sql.query<{ rows: number; active: number }>(
          `SELECT count(*)::int AS rows, count(webhook_enc)::int AS active
           FROM bitrix24_connections WHERE user_id = $1`,
          [userId],
        )
      : [];
    const items: ErasureItem[] = [
      { what: 'подключения Bitrix24 (bitrix24_connections)', count: counts.rows },
    ];
    return { sql, counts, items };
  };

  registry.register({
    name: BITRIX24_ERASURE_STEP,
    preview: async (userId) => (await count(userId)).items,
    async erase(userId) {
      const { sql, counts, items } = await count(userId);
      if (counts.rows > 0) {
        await sql.query(`DELETE FROM bitrix24_connections WHERE user_id = $1`, [userId]);
      }
      deps.store?.forget(userId);
      return {
        items,
        notes:
          counts.active > 0
            ? [
                'ссылка на Bitrix24 стёрта — сам вебхук в Bitrix24 ещё действует, удалить его может только владелец',
              ]
            : [],
      };
    },
  });
}
