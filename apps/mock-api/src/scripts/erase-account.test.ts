import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { createIntegrationConnectionStore } from '../n8n/connection-store.js';
import { attachIntegrationConnectionStore } from '../n8n/db.js';
import { createAutomationDeploymentStore } from '../n8n/deployment-store.js';
import {
  GOOGLE_TEMPLATES_OAUTH_NAMESPACE,
  createGoogleTemplatesStateStore,
} from '../n8n/google-state-store.js';
import { createNotionStateStore, type NotionStateDoc } from '../n8n/notion-state-store.js';
import { DocStore } from '../store/doc-store.js';
import { attachDocStoreSql } from '../store/doc-store-sql.js';
import { createFakeGoogle } from '../testing/fake-google.js';
import { openTestSql } from '../testing/sql.js';
import { runEraseAccount } from './erase-account.js';

/**
 * Скрипт поддержки стирает в разделе шаблонов n8n то же, что сервер (store/index.ts): подключения
 * Google для шаблонов и amoCRM, их учётные данные в n8n и незавершённые подключения.
 */

const SECRET = 'erase-script-test-secret';
const USER = 'u-erase-n8n';

test('скрипт удаления: подключения Google для шаблонов и amoCRM, отзыв Google, очередь n8n', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(`CREATE TABLE IF NOT EXISTS ketner_docs (
    namespace text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (namespace, id))`);

  const store = createIntegrationConnectionStore({ secret: SECRET });
  const deployments = createAutomationDeploymentStore({ secret: SECRET });
  await attachIntegrationConnectionStore(sql.runner, store, deployments);
  await store.create({
    userId: USER,
    provider: 'google',
    accountRef: 'sub-tmpl',
    accountLabel: 'owner@example.com',
    scopes: 'https://www.googleapis.com/auth/calendar.app.created',
    tokens: { accessToken: 'ya29.tmpl-access', refreshToken: '1//tmpl-refresh' },
    n8nCredentialId: 'cred-google',
  });
  await store.create({
    userId: USER,
    provider: 'amocrm',
    accountRef: '31234567',
    accountLabel: 'Студия',
    scopes: 'crm',
    tokens: { accessToken: 'amo_access', refreshToken: 'amo_refresh', host: 'studio.amocrm.ru' },
    n8nCredentialId: 'cred-amocrm',
  });
  const googleStates = createGoogleTemplatesStateStore();
  await attachDocStoreSql(sql.runner, googleStates.docs);
  await googleStates.put({
    id: 'g-nonce',
    userId: USER,
    verifier: 'v',
    expiresAt: Date.now() + 60_000,
  });
  const amocrmStates = createNotionStateStore(new DocStore<NotionStateDoc>('amocrm_oauth'));
  await attachDocStoreSql(sql.runner, amocrmStates.docs);
  await amocrmStates.put({ id: 'a-nonce', userId: USER, expiresAt: Date.now() + 60_000 });

  const google = createFakeGoogle();
  const deps = { sql: sql.runner, secret: SECRET, fetchImpl: google.fetchImpl, log: () => {} };
  const count = async (text: string, params: unknown[] = []) =>
    (await sql.runner.query<{ n: number }>(text, params))[0]!.n;

  const dry = await runEraseAccount({ userId: USER, confirm: false }, deps);
  assert.match(dry.text, /строки integration_connections: 2/);
  assert.match(dry.text, /отзыв доступа Google \(шаблоны\): 1/);
  assert.match(dry.text, /учётные данные в n8n: 2/);
  assert.match(dry.text, /незавершённые подключения \(google_templates_oauth\): 1/);
  assert.match(dry.text, /незавершённые подключения \(amocrm_oauth\): 1/);
  assert.ok(
    !dry.text.includes('tmpl-refresh') && !dry.text.includes('amo_'),
    'токены не печатаются',
  );
  assert.deepEqual(google.revoked, []);

  const done = await runEraseAccount({ userId: USER, confirm: true }, deps);
  assert.equal(done.report.complete, true);
  assert.deepEqual(google.revoked, ['1//tmpl-refresh']);
  assert.equal(
    await count('SELECT count(*)::int AS n FROM integration_connections WHERE user_id = $1', [
      USER,
    ]),
    0,
  );
  assert.equal(
    await count('SELECT count(*)::int AS n FROM ketner_docs WHERE namespace = ANY($1)', [
      [GOOGLE_TEMPLATES_OAUTH_NAMESPACE, 'amocrm_oauth'],
    ]),
    0,
  );
  // n8n в тесте не настроен: учётные данные обоих подключений ждут в очереди очистки.
  const queued = await sql.runner.query<{ n8n_id: string }>(
    "SELECT n8n_id FROM n8n_purge_queue WHERE object_kind = 'credential' ORDER BY n8n_id",
  );
  assert.deepEqual(
    queued.map((row) => row.n8n_id),
    ['cred-amocrm', 'cred-google'],
  );
});
