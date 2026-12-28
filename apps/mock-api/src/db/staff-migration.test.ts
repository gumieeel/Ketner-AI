import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0038 (docs/skills-v4/0038_staff_tasks.proposal.sql, docs/SKILLS_V4.md, раздел 5): запись в списке
// дословно совпадает с предложением; в Postgres — ограничения, чужой сотрудник, повторы, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/skills-v4/${name}`, import.meta.url), 'utf8');
const proposal = doc('0038_staff_tasks.proposal.sql');
const rollback = doc('0038_staff_tasks.rollback.sql');
const MARKER = '-- 1. Сотрудник.';

const insert = (table: string, row: Record<string, string>) =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
const member = (letter: string, fields: Record<string, string> = {}) =>
  insert('staff_members', {
    id: `'sf${letter.repeat(24)}'`,
    user_id: `'u-a'`,
    name: `'Асель'`,
    ...fields,
  });
const task = (letter: string, fields: Record<string, string> = {}) =>
  insert('staff_tasks', {
    id: `'st${letter.repeat(24)}'`,
    user_id: `'u-a'`,
    staff_id: `'sf${'a'.repeat(24)}'`,
    text: `'Перезвонить Марату'`,
    status: `'open'`,
    ...fields,
  });

test('0038: после 0037, текст дословно совпадает с предложением, только новые таблицы', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0038_staff_tasks');
  const { sql } = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0037_stock');
  assert.ok(proposal.includes(MARKER));
  assert.equal(
    sql.slice(sql.indexOf(MARKER)).trimEnd(),
    proposal.slice(proposal.indexOf(MARKER)).trimEnd(),
  );
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b/im);
  const altered = [...sql.matchAll(/ALTER TABLE (\w+)/g)].map((match) => match[1]!);
  assert.deepEqual(altered, ['staff_members', 'staff_tasks']);
});

test('0038 в Postgres: приглашение, один чат, чужой сотрудник, повтор, доступ; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key/, label);
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0038_staff_tasks');
  await runMigrations(sql.db, MIGRATIONS.slice(0, index + 1));

  const joined = { telegram_chat_id: `'77'`, joined_at: 'now()' };
  await q(member('a', joined));
  await rejects('тот же чат у того же бизнеса', member('b', joined));
  await q(member('b', { ...joined, user_id: `'u-b'` }));
  await rejects('чат без времени подключения', member('c', { telegram_chat_id: `'78'` }));
  const invite = { invite_hash: `'${'0'.repeat(64)}'`, invite_until: 'now()' };
  await q(member('c', invite));
  await rejects('та же ссылка', member('d', invite));
  await rejects('ссылка без срока', member('d', { invite_hash: `'${'1'.repeat(64)}'` }));
  await rejects(
    'убранный с чатом',
    member('d', { ...joined, telegram_chat_id: `'79'`, removed_at: 'now()' }),
  );
  await rejects('пустое имя', member('d', { name: `''` }));

  await q(task('a', { source_key: `'tg:1'`, due_at: 'now()', remind_at: 'now()' }));
  await rejects('то же сообщение второй раз', task('b', { source_key: `'tg:1'` }));
  await rejects('чужой сотрудник', task('b', { user_id: `'u-b'` }));
  await rejects('сделано без времени', task('b', { status: `'done'` }));
  await rejects(
    'напоминание о сделанном',
    task('b', { status: `'done'`, finished_at: 'now()', remind_at: 'now()' }),
  );
  await q(task('b', { status: `'done'`, finished_at: 'now()' }));

  const deal = `dl${'a'.repeat(24)}`;
  await q(
    insert('deals', {
      id: `'${deal}'`,
      user_id: `'u-a'`,
      title: `'Окна'`,
      source: `'manual'`,
      stage: `'new'`,
      stage_by: `'owner'`,
    }),
  );
  await q(task('c', { deal_id: `'${deal}'` }));
  await q(`DELETE FROM deals WHERE id = '${deal}'`);
  const [kept] = await q(`SELECT deal_id FROM staff_tasks WHERE id = 'st${'c'.repeat(24)}'`);
  assert.ok(kept && kept.deal_id === null, 'сделку стёрли — поручение осталось');
  await q(`DELETE FROM staff_members WHERE id = 'sf${'a'.repeat(24)}'`);
  assert.equal((await q(`SELECT 1 FROM staff_tasks`)).length, 0);

  const secured = await q(
    `SELECT 1 FROM pg_class WHERE relrowsecurity AND relname IN ('staff_members', 'staff_tasks')
        AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(secured.length, 2);

  await q(rollback);
  const tables = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema()
        AND table_name IN ('staff_members', 'staff_tasks')`,
  );
  assert.equal(tables.length, 0);
  await q(proposal);
  await q(member('a'));
});
