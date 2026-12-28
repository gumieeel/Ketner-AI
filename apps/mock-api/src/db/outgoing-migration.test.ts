import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0035 (docs/skills-v4/0035_outgoing_documents.proposal.sql, docs/SKILLS_V4.md, раздел 4): запись в списке
// дословно совпадает с предложением; в Postgres — ограничения, номера, ссылка, связи, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/skills-v4/${name}`, import.meta.url), 'utf8');
const proposal = doc('0035_outgoing_documents.proposal.sql');
const rollback = doc('0035_outgoing_documents.rollback.sql');
const MARKER = '-- 1. Шаблон — текст документа';
const id = (prefix: string, letter: string) => `${prefix}${letter.repeat(24)}`;
const TABLES = ['document_templates', 'outgoing_documents'];

const insert = (table: string, row: Record<string, string>) =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
const template = (letter: string, fields: Record<string, string> = {}) =>
  insert('document_templates', {
    id: `'${id('dt', letter)}'`,
    user_id: `'u-a'`,
    kind: `'act'`,
    name: `'Акт'`,
    body: `'Акт № {{number}}'`,
    ...fields,
  });
const paper = (letter: string, fields: Record<string, string> = {}) =>
  insert('outgoing_documents', {
    id: `'${id('od', letter)}'`,
    user_id: `'u-a'`,
    kind: `'offer'`,
    number: `'${letter}'`,
    status: `'draft'`,
    body: `'Предложение'`,
    ...fields,
  });

test('0035: после 0034, текст дословно совпадает с предложением, только новые таблицы', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0035_outgoing_documents');
  const { sql } = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0034_ledger');
  assert.ok(proposal.includes(MARKER));
  assert.equal(
    sql.slice(sql.indexOf(MARKER)).trimEnd(),
    proposal.slice(proposal.indexOf(MARKER)).trimEnd(),
  );
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b/im);
  const altered = [...sql.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]!);
  assert.deepEqual(altered.sort(), TABLES);
});

test('0035 в Postgres: номера, повторы, ссылка только у проверенного, связи; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key/, label);
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0035_outgoing_documents');
  await runMigrations(sql.db, MIGRATIONS.slice(0, index + 1));
  await q(`INSERT INTO deals (id, user_id, source, title, stage, stage_by)
           VALUES ('${id('dl', 'a')}', 'u-a', 'manual', 'Ремонт', 'agreed', 'owner')`);

  // 1. Шаблоны.
  await q(template('a'));
  await rejects('пустой текст', template('b', { body: `''` }));
  await rejects('незнакомый вид', template('b', { kind: `'letter'` }));

  // 2. Документы.
  const from = { template_id: `'${id('dt', 'a')}'`, deal_id: `'${id('dl', 'a')}'` };
  await q(paper('a', { ...from, source_key: `'tg:1:2'`, amount: '1200', currency: `'KZT'` }));
  await rejects('тот же номер', paper('b', { number: `'a'` }));
  await q(paper('b', { number: `'a'`, kind: `'invoice'` }));
  await q(paper('c', { number: `'a'`, user_id: `'u-b'`, source_key: `'tg:1:2'` }));
  await rejects('то же сообщение', paper('d', { source_key: `'tg:1:2'` }));
  await rejects('сумма без валюты', paper('d', { amount: '5' }));
  await rejects('сумма меньше нуля', paper('d', { amount: '-5', currency: `'KZT'` }));
  await rejects('позиции не списком', paper('d', { lines: `'{}'` }));
  await rejects('подробности не объектом', paper('d', { details: `'[]'` }));
  await rejects('пустой получатель', paper('d', { customer: `''` }));

  // Ссылка — только у проверенного документа, со сроком и отпечатком, а не секретом.
  const link = { link_hash: `'${'a'.repeat(64)}'`, link_until: 'now()' };
  const approved = { status: `'approved'`, approved_at: 'now()' };
  await rejects('ссылка у черновика', paper('d', link));
  await rejects('ссылка без срока', paper('d', { ...approved, link_hash: link.link_hash }));
  await rejects('не отпечаток', paper('d', { ...approved, ...link, link_hash: `'секрет'` }));
  await rejects('проверен без времени', paper('d', { status: `'approved'` }));
  await q(paper('d', { ...approved, ...link }));
  await rejects('та же ссылка', paper('e', { ...approved, ...link }));

  // Сделка и шаблон удалены — документ остаётся.
  await q(`DELETE FROM deals`);
  await q(`DELETE FROM document_templates`);
  const [kept] = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM outgoing_documents WHERE deal_id IS NULL AND template_id IS NULL`,
  );
  assert.equal(kept?.n, 4);

  // 3. Доступ только серверу.
  const secured = await q<{ relname: string }>(
    `SELECT relname FROM pg_class WHERE relrowsecurity
        AND relname IN ('document_templates', 'outgoing_documents')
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
        AND table_name IN ('document_templates', 'outgoing_documents')`,
  );
  assert.equal(left.length, 0);
  await q(proposal);
  await q(paper('a'));
});
