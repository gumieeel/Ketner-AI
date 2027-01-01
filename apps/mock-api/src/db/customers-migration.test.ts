import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0039 (docs/skills-v4/0039_customers.proposal.sql, docs/SKILLS_V4.md, 2.7): запись в списке
// дословно совпадает с предложением; в Postgres — ограничения, повторы, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/skills-v4/${name}`, import.meta.url), 'utf8');
const proposal = doc('0039_customers.proposal.sql');
const rollback = doc('0039_customers.rollback.sql');
const MARKER = '-- 1. Клиент бизнеса';

const customer = (letter: string, fields: Record<string, string> = {}) => {
  const row = {
    id: `'cu${letter.repeat(24)}'`,
    user_id: `'u-a'`,
    name: `'Марат'`,
    source: `'manual'`,
    ...fields,
  };
  return `INSERT INTO customers (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
};

test('0039: после 0038, текст дословно совпадает с предложением, данные не трогает', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0039_customers');
  const { sql } = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0038_staff_tasks');
  assert.ok(proposal.includes(MARKER));
  assert.equal(
    sql.slice(sql.indexOf(MARKER)).trimEnd(),
    proposal.slice(proposal.indexOf(MARKER)).trimEnd(),
  );
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b/im);
  const altered = [...sql.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]!);
  assert.deepEqual(altered, ['deals', 'customers']);
  assert.match(sql, /ALTER TABLE deals ADD COLUMN customer_id text REFERENCES/);
});

test('0039 в Postgres: один телефон и почта у владельца, пределы, доступ; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key/, label);
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0039_customers');
  await runMigrations(sql.db, MIGRATIONS.slice(0, index + 1));

  const phone = { phone: `'+7 700 000 00 01'`, phone_key: `'77000000001'` };
  await q(customer('a', phone));
  await rejects('тот же телефон', customer('b', phone));
  await q(customer('b', { ...phone, user_id: `'u-b'` }));
  await q(customer('c', { mail_key: `'m@example.test'`, email: `'m@example.test'` }));
  await rejects('та же почта', customer('d', { mail_key: `'m@example.test'` }));
  await q(customer('d'));
  await rejects('ни имени, ни контакта', customer('e', { name: 'NULL' }));
  await rejects('телефон не цифрами', customer('e', { phone_key: `'+7700'` }));
  await rejects('незнакомый источник', customer('e', { source: `'crm'` }));

  const deal = `dl${'a'.repeat(24)}`;
  await q(
    `INSERT INTO deals (id, user_id, title, source, stage, stage_by, customer_id)
     VALUES ('${deal}', 'u-a', 'Окна', 'manual', 'new', 'owner', 'cu${'a'.repeat(24)}')`,
  );
  await q(`DELETE FROM customers WHERE id = 'cu${'a'.repeat(24)}'`);
  const [kept] = await q(`SELECT customer_id FROM deals WHERE id = '${deal}'`);
  assert.ok(kept && kept.customer_id === null, 'клиента удалили — сделка осталась');

  const secured = await q(
    `SELECT 1 FROM pg_class WHERE relrowsecurity AND relname = 'customers'
        AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(secured.length, 1);

  await q(rollback);
  const left = await q(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
        AND (table_name = 'customers' OR (table_name = 'deals' AND column_name = 'customer_id'))`,
  );
  assert.equal(left.length, 0);
});
