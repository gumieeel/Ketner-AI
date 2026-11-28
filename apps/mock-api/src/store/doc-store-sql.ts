/**
 * Загрузка пространства `ketner_docs` в DocStore и запись обратно — для скриптов поддержки, которые
 * работают с базой без запуска сервера (scripts/erase-account.ts). Сервер делает то же в db/sync.ts.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { DocStore } from './doc-store.js';

export async function attachDocStoreSql<T extends { id: string }>(
  sql: SqlRunner,
  docs: DocStore<T>,
): Promise<void> {
  const rows = await sql.query<{ data: T | string }>(
    'SELECT data FROM ketner_docs WHERE namespace = $1',
    [docs.namespace],
  );
  docs.loadExternal(
    rows.map((row) => (typeof row.data === 'string' ? (JSON.parse(row.data) as T) : row.data)),
  );
  docs.setDbDriver({
    async upsert(namespace, doc) {
      await sql.query(
        `INSERT INTO ketner_docs (namespace, id, data, updated_at)
         VALUES ($1, $2, $3::jsonb, now())
         ON CONFLICT (namespace, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [namespace, doc.id, JSON.stringify(doc)],
      );
    },
    async remove(namespace, id) {
      await sql.query('DELETE FROM ketner_docs WHERE namespace = $1 AND id = $2', [namespace, id]);
    },
  });
}
