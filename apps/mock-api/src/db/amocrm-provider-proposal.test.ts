import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0021 (docs/amocrm/0021_amocrm_provider.proposal.sql) — предложение на одобрение владельцу, в
// migration-list.ts его нет. Тест применяет файл поверх списка миграций: amoCRM принимается, прочее — как
// было; откат при строке amoCRM останавливается, без неё — проходит; повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/amocrm/${name}`, import.meta.url), 'utf8');
const proposal = doc('0021_amocrm_provider.proposal.sql');
const rollback = doc('0021_amocrm_provider.rollback.sql');

test('0021: ещё не в списке миграций (ждёт одобрения владельца)', () => {
  assert.ok(MIGRATIONS.every((migration) => !migration.id.startsWith('0021')));
});

test('0021 в Postgres: провайдер amoCRM; откат только без строк amoCRM', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = (text: string) => sql.runner.query(text, []);
  const connection = (id: string, provider: string) =>
    `INSERT INTO integration_connections (id, user_id, provider, account_ref, scopes, n8n_credential_id, status)
     VALUES ('${id}', 'u-a', '${provider}', '31234567', '', 'cred-${id.slice(-6)}', 'connected')`;

  await assert.rejects(() => q(connection('conn_aaaaaaaaaaaaaaaa', 'amocrm')), /violates/);
  await q(proposal);
  await q(connection('conn_aaaaaaaaaaaaaaaa', 'amocrm'));
  await q(connection('conn_bbbbbbbbbbbbbbbb', 'notion'));
  await assert.rejects(() => q(connection('conn_cccccccccccccccc', 'bitrix24')), /violates/);

  // Откат при живой строке amoCRM — останавливается, схема не меняется.
  await assert.rejects(() => q(rollback), /violates|check constraint/);
  await q(`DELETE FROM integration_connections WHERE provider = 'amocrm'`);
  await q(rollback);
  await assert.rejects(() => q(connection('conn_dddddddddddddddd', 'amocrm')), /violates/);
  await q(proposal);
  await q(connection('conn_dddddddddddddddd', 'amocrm'));
});
