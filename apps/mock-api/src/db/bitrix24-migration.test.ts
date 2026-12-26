import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sealToken } from '../platform/token-crypto.js';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0031 (docs/bitrix24/0031_bitrix24.proposal.sql, docs/BITRIX24.md, 3): запись в списке дословно
// совпадает с предложением; в Postgres — ограничения, доступ, откат и повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/bitrix24/${name}`, import.meta.url), 'utf8');
const proposal = doc('0031_bitrix24.proposal.sql');
const rollback = doc('0031_bitrix24.rollback.sql');
const MARKER = '-- 1. Подключения Bitrix24.';

test('0031: после 0030, текст дословно совпадает с предложением, только добавление', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0031_bitrix24');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0030_business_facts');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).trimEnd();
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).trimEnd(), reviewed);
  assert.doesNotMatch(entry.sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE|ALTER TABLE (?!bitrix24_))\b/im);
});

test('0031 в Postgres: одно действующее подключение, секрет только шифром; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  const id = (letter: string) => `bx${letter.repeat(24)}`;
  const sealed = sealToken('1/secret', 'test-secret-test-secret-test-secret', 'bitrix24-webhook');
  const add = (
    key: string,
    {
      user = 'u-a',
      host = 'firma.bitrix24.kz',
      secret = sealed as string | null,
      status = 'connected',
    } = {},
  ) =>
    q(
      `INSERT INTO bitrix24_connections (id, user_id, portal_host, webhook_enc, status)
       VALUES ($1, $2, $3, $4, $5)`,
      [key, user, host, secret, status],
    );
  const rejects = (label: string, run: Promise<unknown>) =>
    assert.rejects(run, /violates|duplicate key/, label);

  await add(id('a'));
  await rejects('второе действующее', add(id('b'), { host: 'drugaya.bitrix24.ru' }));
  await add(id('b'), { user: 'u-b' });
  await rejects('неверный id', add('bx-short', { user: 'u-c' }));
  await rejects('открытый секрет', add(id('c'), { user: 'u-c', secret: '1/secret' }));
  await rejects('подключено без секрета', add(id('c'), { user: 'u-c', secret: null }));
  await rejects('отключено с секретом', add(id('c'), { user: 'u-c', status: 'disconnected' }));
  for (const host of [
    'example.com',
    'bitrix24.ru',
    'firma.bitrix24.ru.example.com',
    'firma.bitrix24.ru:8080',
    'a.b.bitrix24.ru',
    'firmaxbitrix24.ru',
    'FIRMA.bitrix24.ru',
  ]) {
    await rejects(host, add(id('c'), { user: 'u-c', host }));
  }
  await rejects(
    'текст ошибки вместо кода',
    q(`UPDATE bitrix24_connections SET last_error_code = 'Access denied'`),
  );

  // Отключили — секрета нет, подключить можно снова.
  await q(
    `UPDATE bitrix24_connections SET status = 'disconnected', webhook_enc = NULL WHERE id = $1`,
    [id('a')],
  );
  await add(id('c'));

  const [rls] = await q<{ relrowsecurity: boolean }>(
    `SELECT relrowsecurity FROM pg_class WHERE relname = 'bitrix24_connections'
     AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(rls?.relrowsecurity, true);

  await q(rollback);
  const [gone] = await q<{ name: string | null }>(
    `SELECT to_regclass('bitrix24_connections')::text AS name`,
  );
  assert.equal(gone?.name, null);
  await q(proposal);
  await add(id('a'));
});
