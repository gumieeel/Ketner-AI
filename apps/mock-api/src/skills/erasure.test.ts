import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { AccountErasure, eraseAccount } from '../platform/account-erasure.js';
import { openTestSql } from '../testing/sql.js';
import { registerSkillsErasure } from './erasure.js';

test('удаление аккаунта стирает сделки и настройки бизнеса, чужие целы; до миграции удалять нечего', async (t) => {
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
    await sql.runner.query(`INSERT INTO business_profiles (user_id) VALUES ($1)`, [`u-${letter}`]);
  }
  const report = await eraseAccount('u-a', registry);
  assert.equal(report.complete, true);
  assert.deepEqual(
    report.steps[0]?.items.map((item) => item.count),
    [1, 1],
  );
  for (const table of ['deals', 'business_profiles']) {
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
