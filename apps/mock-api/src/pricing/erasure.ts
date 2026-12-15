/**
 * Очистка заявок на внедрение при удалении аккаунта (решение владельца 15.12.2026: в заявке контакт
 * клиента, хранить нечего). Удаляются строки `implementation_requests` аккаунта и записи
 * `pricing_audit_log` об этих заявках (`entity_type = 'request'`): без заявки журнал о ней не нужен,
 * а в его `previous`/`next` — части заявки.
 *
 * Один запрос (изменяющие CTE): обе таблицы — вместе или никак. Сметы (`implementation_estimates`)
 * висят на анализе и уходят с ним; ссылка заявки на анализ — `ON DELETE SET NULL`, поэтому по анализу
 * заявку не найти — только по `user_id`.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { AccountErasure } from '../platform/account-erasure.js';

export const IMPLEMENTATION_REQUEST_ERASURE_STEP = 'implementation_requests';

export interface ImplementationRequestErasureDeps {
  /** SQL базы; функция — сервер подключает базу после миграций. `null` — шаг падает с ошибкой. */
  sql: () => SqlRunner | null;
}

const REQUESTS = 'заявки на внедрение (implementation_requests)';
const AUDIT = 'журнал заявок (pricing_audit_log)';

export function registerImplementationRequestErasure(
  registry: AccountErasure,
  deps: ImplementationRequestErasureDeps,
): void {
  const sqlOrThrow = (): SqlRunner => {
    const sql = deps.sql();
    if (!sql) throw new Error('база не подключена — заявки на внедрение не удалены');
    return sql;
  };

  registry.register({
    name: IMPLEMENTATION_REQUEST_ERASURE_STEP,

    async preview(userId) {
      const [row] = await sqlOrThrow().query<{ requests: number; audit: number }>(
        `SELECT
           (SELECT count(*)::int FROM implementation_requests WHERE user_id = $1) AS requests,
           (SELECT count(*)::int FROM pricing_audit_log
             WHERE entity_type = 'request'
               AND entity_id IN (SELECT id FROM implementation_requests WHERE user_id = $1)) AS audit`,
        [userId],
      );
      return [
        { what: REQUESTS, count: Number(row?.requests ?? 0) },
        { what: AUDIT, count: Number(row?.audit ?? 0) },
      ];
    },

    async erase(userId) {
      const [row] = await sqlOrThrow().query<{ requests: number; audit: number }>(
        `WITH requests AS (
           DELETE FROM implementation_requests WHERE user_id = $1 RETURNING id
         ), audit AS (
           DELETE FROM pricing_audit_log
            WHERE entity_type = 'request' AND entity_id IN (SELECT id FROM requests)
           RETURNING 1
         )
         SELECT (SELECT count(*)::int FROM requests) AS requests,
                (SELECT count(*)::int FROM audit) AS audit`,
        [userId],
      );
      return {
        items: [
          { what: REQUESTS, count: Number(row?.requests ?? 0) },
          { what: AUDIT, count: Number(row?.audit ?? 0) },
        ],
      };
    },
  });
}
