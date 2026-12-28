import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0037 (docs/skills-v4/0037_stock.proposal.sql, docs/SKILLS_V4.md, раздел 3.4): запись в списке дословно
// совпадает с предложением; в Postgres — ограничения, чужой товар, повторы, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/skills-v4/${name}`, import.meta.url), 'utf8');
const proposal = doc('0037_stock.proposal.sql');
const rollback = doc('0037_stock.rollback.sql');
const MARKER = '-- 1. Товар или материал';

const insert = (table: string, row: Record<string, string>) =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
const item = (letter: string, fields: Record<string, string> = {}) =>
  insert('stock_items', {
    id: `'si${letter.repeat(24)}'`,
    user_id: `'u-a'`,
    name: `'Шампунь'`,
    ...fields,
  });
const move = (letter: string, fields: Record<string, string> = {}) =>
  insert('stock_moves', {
    id: `'sm${letter.repeat(24)}'`,
    user_id: `'u-a'`,
    item_id: `'si${'a'.repeat(24)}'`,
    quantity: '20',
    reason: `'in'`,
    ...fields,
  });

test('0037: после 0036, текст дословно совпадает с предложением, только новые таблицы', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0037_stock');
  const { sql } = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0036_business_files');
  assert.ok(proposal.includes(MARKER));
  assert.equal(
    sql.slice(sql.indexOf(MARKER)).trimEnd(),
    proposal.slice(proposal.indexOf(MARKER)).trimEnd(),
  );
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b/im);
  const altered = [...sql.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]!);
  assert.deepEqual(altered, ['stock_items', 'stock_moves']);
});

test('0037 в Postgres: имя один раз, чужой товар, повтор, пределы, доступ; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key/, label);
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0037_stock');
  await runMigrations(sql.db, MIGRATIONS.slice(0, index + 1));

  await q(item('a'));
  await rejects('то же имя другими буквами', item('b', { name: `'шампунь'` }));
  await q(item('b', { user_id: `'u-b'` }));
  await q(item('c', { archived_at: 'now()' }));
  await rejects('пустое имя', item('d', { name: `''` }));
  await rejects('незнакомая единица', item('d', { name: `'Клей'`, unit: `'ведро'` }));
  await rejects('порог меньше нуля', item('d', { name: `'Клей'`, low_at: '-1' }));

  await q(move('a', { source_key: `'tg:1'` }));
  await rejects('то же сообщение второй раз', move('b', { source_key: `'tg:1'` }));
  await q(move('b', { quantity: '-2.5', reason: `'sold'` }));
  await rejects('движение на ноль', move('c', { quantity: '0' }));
  await rejects('незнакомая причина', move('c', { reason: `'gift'` }));
  await rejects('чужой товар', move('c', { user_id: `'u-b'` }));
  const [left] = await q<{ left: string }>(
    `SELECT sum(quantity)::text AS left FROM stock_moves WHERE voided_at IS NULL`,
  );
  assert.equal(Number(left?.left), 17.5);
  await q(`DELETE FROM stock_items WHERE id = 'si${'a'.repeat(24)}'`);
  assert.equal((await q(`SELECT 1 FROM stock_moves`)).length, 0);

  const secured = await q(
    `SELECT 1 FROM pg_class WHERE relrowsecurity AND relname IN ('stock_items', 'stock_moves')
        AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(secured.length, 2);

  await q(rollback);
  const tables = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema()
        AND table_name IN ('stock_items', 'stock_moves')`,
  );
  assert.equal(tables.length, 0);
  await q(proposal);
  await q(item('a'));
});
