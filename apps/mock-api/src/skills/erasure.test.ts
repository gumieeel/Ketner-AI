import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { AccountErasure, eraseAccount } from '../platform/account-erasure.js';
import { openTestSql } from '../testing/sql.js';
import { registerSkillsErasure } from './erasure.js';

test('удаление аккаунта стирает сделки, деньги, документы и настройки, чужие целы; до миграции удалять нечего', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const registry = new AccountErasure();
  registerSkillsErasure(registry, { sql: () => sql.runner });
  assert.equal((await eraseAccount('u-a', registry)).complete, true);

  await runMigrations(sql.db, MIGRATIONS);
  for (const letter of ['a', 'b']) {
    await sql.runner.query(
      `INSERT INTO deals (id, user_id, source, title, customer_name, stage, stage_by)
       VALUES ($1, $2, 'manual', 'Стрижка', 'Клиент', 'new', 'owner')`,
      [`dl${letter.repeat(24)}`, `u-${letter}`],
    );
    await sql.runner.query(
      `INSERT INTO incoming_documents (id, user_id, kind, status, source, file_hash, deal_id)
       VALUES ($1, $2, 'receipt', 'saved', 'telegram', $3, $4)`,
      [`bd${letter.repeat(24)}`, `u-${letter}`, letter.repeat(64), `dl${letter.repeat(24)}`],
    );
    await sql.runner.query(
      `INSERT INTO ledger_entries (id, user_id, kind, amount, currency, category, occurred_on,
         source, deal_id, document_id)
       VALUES ($1, $2, 'expense', 100, 'KZT', 'materials', '2027-01-13', 'document', $3, $4)`,
      [`le${letter.repeat(24)}`, `u-${letter}`, `dl${letter.repeat(24)}`, `bd${letter.repeat(24)}`],
    );
    await sql.runner.query(
      `INSERT INTO document_templates (id, user_id, kind, name, body) VALUES ($1, $2, 'act', 'Акт', 'Акт')`,
      [`dt${letter.repeat(24)}`, `u-${letter}`],
    );
    await sql.runner.query(
      `INSERT INTO outgoing_documents (id, user_id, kind, number, template_id, deal_id, status, body)
       VALUES ($1, $2, 'act', '1', $3, $4, 'draft', 'Акт')`,
      [`od${letter.repeat(24)}`, `u-${letter}`, `dt${letter.repeat(24)}`, `dl${letter.repeat(24)}`],
    );
    await sql.runner.query(
      `INSERT INTO business_files (id, user_id, name, format, size_bytes, char_count, sections, content_hash)
       VALUES ($1, $2, 'Прайс', 'txt', 10, 5, '[]', $3)`,
      [`fl${letter.repeat(24)}`, `u-${letter}`, letter.repeat(64)],
    );
    await sql.runner.query(
      `INSERT INTO stock_items (id, user_id, name) VALUES ($1, $2, 'Шампунь')`,
      [`si${letter.repeat(24)}`, `u-${letter}`],
    );
    await sql.runner.query(
      `INSERT INTO stock_moves (id, user_id, item_id, quantity, reason) VALUES ($1, $2, $3, 20, 'in')`,
      [`sm${letter.repeat(24)}`, `u-${letter}`, `si${letter.repeat(24)}`],
    );
    await sql.runner.query(
      `INSERT INTO staff_members (id, user_id, name) VALUES ($1, $2, 'Асель')`,
      [`sf${letter.repeat(24)}`, `u-${letter}`],
    );
    await sql.runner.query(
      `INSERT INTO staff_tasks (id, user_id, staff_id, text, status)
       VALUES ($1, $2, $3, 'Перезвонить', 'open')`,
      [`st${letter.repeat(24)}`, `u-${letter}`, `sf${letter.repeat(24)}`],
    );
    await sql.runner.query(
      `INSERT INTO customers (id, user_id, name, source) VALUES ($1, $2, 'Марат', 'manual')`,
      [`cu${letter.repeat(24)}`, `u-${letter}`],
    );
    await sql.runner.query(`INSERT INTO business_profiles (user_id) VALUES ($1)`, [`u-${letter}`]);
  }
  const report = await eraseAccount('u-a', registry);
  assert.equal(report.complete, true);
  assert.deepEqual(
    report.steps[0]?.items.map((item) => item.count),
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  );
  for (const table of [
    'staff_tasks',
    'staff_members',
    'stock_moves',
    'stock_items',
    'business_files',
    'outgoing_documents',
    'document_templates',
    'ledger_entries',
    'incoming_documents',
    'deals',
    'customers',
    'business_profiles',
  ]) {
    const rows: Array<{ user_id: string }> = await sql.runner.query(`SELECT user_id FROM ${table}`);
    assert.deepEqual(
      rows.map((row) => row.user_id),
      ['u-b'],
      table,
    );
  }
});

test('базы нет — отчёт неполный, а не «удалено»', async () => {
  const registry = new AccountErasure();
  registerSkillsErasure(registry, { sql: () => null });
  assert.equal((await eraseAccount('u-a', registry)).complete, false);
});
