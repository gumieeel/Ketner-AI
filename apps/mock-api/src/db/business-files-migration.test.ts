import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0036 (docs/skills-v4/0036_business_files.proposal.sql, docs/SKILLS_V4.md, раздел 4.4): запись в списке
// дословно совпадает с предложением; в Postgres — ограничения, повторы, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/skills-v4/${name}`, import.meta.url), 'utf8');
const proposal = doc('0036_business_files.proposal.sql');
const rollback = doc('0036_business_files.rollback.sql');
const MARKER = '-- 1. Документ владельца';

const file = (letter: string, fields: Record<string, string> = {}) => {
  const row = {
    id: `'fl${letter.repeat(24)}'`,
    user_id: `'u-a'`,
    name: `'Регламент'`,
    format: `'docx'`,
    size_bytes: '100',
    char_count: '7',
    sections: `'[{"id":"s1","label":"1","text":"Возврат","chars":7}]'`,
    content_hash: `'${letter.repeat(64)}'`,
    ...fields,
  };
  return `INSERT INTO business_files (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
};

test('0036: после 0035, текст дословно совпадает с предложением, только новая таблица', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0036_business_files');
  const { sql } = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0035_outgoing_documents');
  assert.ok(proposal.includes(MARKER));
  assert.equal(
    sql.slice(sql.indexOf(MARKER)).trimEnd(),
    proposal.slice(proposal.indexOf(MARKER)).trimEnd(),
  );
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b/im);
  const altered = [...sql.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]!);
  assert.deepEqual(altered, ['business_files']);
});

test('0036 в Postgres: повторы, по умолчанию только владельцу, пределы, доступ; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key/, label);
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0036_business_files');
  await runMigrations(sql.db, MIGRATIONS.slice(0, index + 1));

  await q(file('a'));
  const [saved] = await q<{ open: boolean }>(`SELECT for_customers AS open FROM business_files`);
  assert.equal(saved?.open, false);
  await rejects('тот же текст', file('b', { content_hash: `'${'a'.repeat(64)}'` }));
  await q(file('b', { user_id: `'u-b'`, content_hash: `'${'a'.repeat(64)}'` }));
  await rejects('чужой вид id', file('c', { id: `'bf${'c'.repeat(24)}'` }));
  await rejects('пустое название', file('c', { name: `''` }));
  await rejects('незнакомый формат', file('c', { format: `'exe'` }));
  await rejects('текста слишком много', file('c', { char_count: '200001' }));
  await rejects('части не списком', file('c', { sections: `'{}'` }));
  await rejects('не отпечаток', file('c', { content_hash: `'текст'` }));

  const secured = await q(
    `SELECT 1 FROM pg_class WHERE relrowsecurity AND relname = 'business_files'
        AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(secured.length, 1);

  await q(rollback);
  const left = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema()
        AND table_name = 'business_files'`,
  );
  assert.equal(left.length, 0);
  await q(proposal);
  await q(file('a'));
});
