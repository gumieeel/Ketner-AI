import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0034 (docs/skills-v4/0034_ledger.proposal.sql, docs/SKILLS_V4.md, разделы 3 и 4): запись в списке
// дословно совпадает с предложением; в Postgres — ограничения, повторы, связи, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/skills-v4/${name}`, import.meta.url), 'utf8');
const proposal = doc('0034_ledger.proposal.sql');
const rollback = doc('0034_ledger.rollback.sql');
const MARKER = '-- 1. Входящий документ:';
const id = (prefix: string, letter: string) => `${prefix}${letter.repeat(24)}`;
const TABLES = ['incoming_documents', 'ledger_entries'];

const insert = (table: string, row: Record<string, string>) =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
const paper = (letter: string, fields: Record<string, string> = {}) =>
  insert('incoming_documents', {
    id: `'${id('bd', letter)}'`,
    user_id: `'u-a'`,
    kind: `'receipt'`,
    status: `'review'`,
    source: `'telegram'`,
    file_hash: `'${letter.repeat(64)}'`,
    ...fields,
  });
const entry = (letter: string, fields: Record<string, string> = {}) =>
  insert('ledger_entries', {
    id: `'${id('le', letter)}'`,
    user_id: `'u-a'`,
    kind: `'expense'`,
    amount: '15000',
    currency: `'KZT'`,
    category: `'materials'`,
    occurred_on: `'2027-01-13'`,
    source: `'text'`,
    ...fields,
  });

test('0034: после 0033, текст дословно совпадает с предложением, только новые таблицы', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0034_ledger');
  const { sql } = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0033_deals');
  assert.ok(proposal.includes(MARKER));
  assert.equal(
    sql.slice(sql.indexOf(MARKER)).trimEnd(),
    proposal.slice(proposal.indexOf(MARKER)).trimEnd(),
  );
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b/im);
  const altered = [...sql.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]!);
  assert.deepEqual(altered.sort(), TABLES);
});

test('0034 в Postgres: документы, деньги, повторы, связи; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key/, label);
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0034_ledger');
  await runMigrations(sql.db, MIGRATIONS.slice(0, index + 1));
  await q(`INSERT INTO deals (id, user_id, source, title, stage, stage_by)
           VALUES ('${id('dl', 'a')}', 'u-a', 'manual', 'Ремонт', 'agreed', 'owner')`);

  // 1. Документы.
  const deal = { deal_id: `'${id('dl', 'a')}'` };
  await q(paper('a', { ...deal, amount: '184000', currency: `'KZT'`, due_on: `'2027-01-20'` }));
  await rejects('тот же файл', paper('b', { file_hash: `'${'a'.repeat(64)}'` }));
  await q(paper('b', { file_hash: `'${'a'.repeat(64)}'`, user_id: `'u-b'` }));
  await rejects('неверный отпечаток', paper('c', { file_hash: `'abc'` }));
  await rejects('незнакомый вид', paper('c', { kind: `'photo'` }));
  await rejects('сумма без валюты', paper('c', { amount: '5' }));
  await rejects('сумма меньше нуля', paper('c', { amount: '-5', currency: `'KZT'` }));
  await rejects('позиции не объектом', paper('c', { details: `'[]'` }));

  // 2. Деньги.
  const from = { document_id: `'${id('bd', 'a')}'`, source: `'document'` };
  await q(entry('a', { ...deal, ...from, source_key: `'document:1'` }));
  await rejects('тот же документ', entry('b', { source_key: `'document:1'` }));
  await q(entry('b', { source_key: `'document:1'`, user_id: `'u-b'` }));
  for (const amount of ['0', '-1']) await rejects(`сумма ${amount}`, entry('c', { amount }));
  await rejects('незнакомая валюта', entry('c', { currency: `'тенге'` }));
  await rejects('категория не кодом', entry('c', { category: `'Материалы'` }));
  await rejects('пустая заметка', entry('c', { note: `''` }));
  // Без ключа повторы не сверяются: владелец вправе записать два одинаковых такси.
  await q(entry('c'));
  await q(entry('d'));

  // Сделка и документ удалены — деньги остаются.
  await q(`DELETE FROM deals`);
  await q(`DELETE FROM incoming_documents`);
  const [kept] = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM ledger_entries WHERE deal_id IS NULL AND document_id IS NULL`,
  );
  assert.equal(kept?.n, 4);

  // 3. Доступ только серверу.
  const secured = await q<{ relname: string }>(
    `SELECT relname FROM pg_class WHERE relrowsecurity
        AND relname IN ('incoming_documents', 'ledger_entries')
        AND relnamespace = current_schema()::regnamespace ORDER BY relname`,
  );
  assert.deepEqual(
    secured.map((row) => row.relname),
    TABLES,
  );

  // Откат и повторное применение.
  await q(rollback);
  const left = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema()
        AND table_name IN ('incoming_documents', 'ledger_entries')`,
  );
  assert.equal(left.length, 0);
  await q(proposal);
  await q(entry('a'));
});
