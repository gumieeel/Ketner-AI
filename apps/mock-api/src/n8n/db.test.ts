import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { AccountErasure, eraseAccount } from '../platform/account-erasure.js';
import { attachDocStoreSql } from '../store/doc-store-sql.js';
import { FAKE_NOTION_SETTINGS, createFakeN8n, createFakeNotion } from '../testing/fake-notion.js';
import { createIntegrationConnectionStore } from './connection-store.js';
import { attachIntegrationConnectionStore, sqlPurgeQueue } from './db.js';
import { registerN8nErasure } from './erasure.js';
import { createNotionConnections } from './notion-connections.js';
import { exchangeNotionCode } from './notion-oauth.js';
import { createNotionStateStore } from './notion-state-store.js';
import { processPurgeQueue } from './purge.js';

// Подключения Notion в Postgres поверх предложения 0018 (в migration-list.ts его нет до одобрения
// владельца): строки проходят все проверки схемы, переживают перезапуск, стирание аккаунта не
// оставляет удалённое в очереди очистки, а недоступный n8n — оставляет.
const proposal = readFileSync(
  new URL('../../../../docs/n8n/0018_n8n_templates.proposal.sql', import.meta.url),
  'utf8',
);
const SECRET = 'db-test-secret-0123456789abcdef0123';

test('подключения Notion в Postgres (предложение 0018)', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, [...MIGRATIONS, { id: '0018_n8n_templates', sql: proposal }]);
  const q = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  // ketner_docs создаёт db/sync.ts при старте сервера; в тестовой схеме — сами.
  await q(`CREATE TABLE IF NOT EXISTS ketner_docs (
    namespace text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (namespace, id))`);

  const notion = createFakeNotion();
  const n8n = createFakeN8n();
  const purge = sqlPurgeQueue(sql.runner);
  const build = async () => {
    const store = createIntegrationConnectionStore({ secret: SECRET });
    await attachIntegrationConnectionStore(sql.runner, store);
    const service = createNotionConnections({
      store,
      n8n: () => n8n.adapter,
      settings: () => FAKE_NOTION_SETTINGS,
      purge: () => purge,
      fetchImpl: notion.fetchImpl,
      log: () => {},
    });
    return { store, service };
  };
  const grant = () => exchangeNotionCode(FAKE_NOTION_SETTINGS, 'code', notion.fetchImpl);

  const { store, service } = await build();
  assert.equal(store.durable(), true);
  const connection = await service.connect('u-a', await grant());
  assert.equal(await service.refresh(connection.id), 'refreshed');

  // В базе — только зашифрованная пара (формат v1), без открытого токена.
  const [row] = await q<{ token_enc: string; n8n_credential_id: string; status: string }>(
    'SELECT token_enc, n8n_credential_id, status FROM integration_connections WHERE id = $1',
    [connection.id],
  );
  assert.match(row!.token_enc, /^v1\./);
  assert.ok(!row!.token_enc.includes('ntn_'));
  assert.equal(row!.status, 'connected');

  // Перезапуск: подключение и действующий (ротированный) refresh-токен на месте.
  const reloaded = await build();
  assert.deepEqual(reloaded.store.tokensOf(connection.id), {
    accessToken: 'ntn_access_r000001',
    refreshToken: 'ntn_refresh_r000001',
  });
  assert.equal(await reloaded.service.refresh(connection.id), 'refreshed');

  // Код сбоя проходит проверку схемы.
  notion.failNext = 'invalid_grant';
  assert.equal(await reloaded.service.refresh(connection.id), 'reconnect_required');
  const [failed] = await q<{ status: string; last_error_code: string }>(
    'SELECT status, last_error_code FROM integration_connections WHERE id = $1',
    [connection.id],
  );
  assert.deepEqual({ ...failed }, { status: 'reconnect_required', last_error_code: 'revoked' });

  // Повторное согласие возвращает connected; отключение — строка без токена и учётных данных.
  const again = await reloaded.service.connect('u-a', await grant());
  assert.equal(again.status, 'connected');
  await reloaded.service.disconnect('u-a', connection.id);
  const [off] = await q<{
    status: string;
    token_enc: string | null;
    n8n_credential_id: string | null;
  }>('SELECT status, token_enc, n8n_credential_id FROM integration_connections WHERE id = $1', [
    connection.id,
  ]);
  assert.deepEqual(
    { ...off },
    { status: 'disconnected', token_enc: null, n8n_credential_id: null },
  );
  assert.equal(await purge.size(), 0);

  // После отключения — новое подключение того же пространства (уникальный индекс — по живым).
  const second = await reloaded.service.connect('u-a', await grant());
  assert.notEqual(second.id, connection.id);

  // Стирание аккаунта при живом n8n: строк нет, очередь пуста (триггер не ставит удалённое).
  const states = createNotionStateStore();
  await attachDocStoreSql(sql.runner, states.docs);
  await states.put({ id: 'nonce-1', userId: 'u-a', expiresAt: Date.now() + 60_000 });
  const registry = new AccountErasure();
  registerN8nErasure(registry, {
    store: reloaded.store,
    connections: reloaded.service,
    states,
  });
  const report = await eraseAccount('u-a', registry);
  assert.equal(report.complete, true);
  assert.equal(
    (
      await q<{ n: number }>(
        "SELECT count(*)::int AS n FROM integration_connections WHERE user_id = 'u-a'",
      )
    )[0]!.n,
    0,
  );
  assert.equal(
    (
      await q<{ n: number }>(
        "SELECT count(*)::int AS n FROM ketner_docs WHERE namespace = 'notion_oauth'",
      )
    )[0]!.n,
    0,
  );
  assert.equal(await purge.size(), 0);

  // Стирание при недоступном n8n: учётные данные в очереди (кодом и триггером — одна строка).
  const third = await reloaded.service.connect('u-b', await grant());
  n8n.down = 'unavailable';
  await eraseAccount('u-b', registry);
  const queued = await purge.list(10);
  assert.deepEqual(
    queued.map((item) => ({ kind: item.kind, n8nId: item.n8nId })),
    [{ kind: 'credential', n8nId: third.n8nCredentialId }],
  );
  const [reason] = await q<{ reason: string }>('SELECT reason FROM n8n_purge_queue');
  assert.equal(reason!.reason, 'n8n_unavailable');

  // Обход: n8n снова доступен — объект удалён, очередь пуста.
  n8n.down = null;
  assert.deepEqual(await processPurgeQueue(n8n.adapter, purge, { log: () => {} }), {
    deleted: 1,
    failed: 0,
  });
  assert.equal(await purge.size(), 0);
});
