import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0030 (docs/core-v3/0030_business_facts.proposal.sql, docs/CORE_V3.md, 9.1): запись в списке дословно
// совпадает с предложением; в Postgres — прежние записи целы, ограничения, каскад, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/core-v3/${name}`, import.meta.url), 'utf8');
const proposal = doc('0030_business_facts.proposal.sql');
const rollback = doc('0030_business_facts.rollback.sql');
const MARKER = '-- 1. Факты и правила.';
const id = (prefix: string, letter: string) => `${prefix}${letter.repeat(24)}`;
const BK = id('bk', 'a');

test('0030: после 0029, текст дословно совпадает с предложением, только добавление', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0030_business_facts');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0029_scenarios');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).trimEnd();
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).trimEnd(), reviewed);
  assert.doesNotMatch(
    entry.sql,
    /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b|ALTER COLUMN|DROP (TABLE|COLUMN|CONSTRAINT)/im,
  );
});

test('0030 в Postgres: факты, отметка о визите, прежние записи целы; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const upTo = MIGRATIONS.findIndex((migration) => migration.id === '0030_business_facts');
  await runMigrations(sql.db, MIGRATIONS.slice(0, upTo));
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key/, label);
  for (const letter of ['a', 'b']) {
    await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
             VALUES ('sol-${letter}', 'u-${letter}', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`);
  }
  await q(`INSERT INTO agent_bookings (id, user_id, solution_id, channel, service_key, service_name,
             starts_at, ends_at, customer_name, status, confirmed_by)
           VALUES ('${BK}', 'u-a', 'sol-a', 'telegram', 'cut', 'Стрижка', now() - interval '1 day',
             now() - interval '23 hours', 'Анна', 'confirmed', 'auto')`);
  const booking = async () => (await q(`SELECT * FROM agent_bookings`)).map((row) => ({ ...row }));
  const [before] = await booking();
  await runMigrations(sql.db, MIGRATIONS);
  assert.deepEqual(await booking(), [{ ...before, visit_outcome: null, visit_outcome_at: null }]);

  // 1. Факты и правила.
  const fact = (key: string, text: string, status = 'proposed', user = 'u-a', agent = 'sol-a') =>
    `INSERT INTO business_facts (id, user_id, agent_id, kind, text, status, source, decided_at)
     VALUES ('${key}', '${user}', '${agent}', 'fact', '${text}', '${status}', 'draft_edit',
       ${status === 'proposed' ? 'NULL' : 'now()'})`;
  const F = (letter: string) => id('bf', letter);
  await q(fact(F('a'), 'Стрижка — 4500', 'active'));
  await rejects('чужой агент', fact(F('b'), 'Другое', 'active', 'u-a', 'sol-b'));
  await rejects('неверный id', fact('bf-short', 'Другое'));
  await rejects('пустой текст', fact(F('b'), ''));
  await rejects('301 знак', fact(F('b'), 'я'.repeat(301)));
  await rejects('то же другим регистром', fact(F('b'), 'СТРИЖКА — 4500'));
  await q(fact(F('b'), 'Стрижка — 4500', 'active', 'u-b', 'sol-b'));
  const set = (key: string, change: string) =>
    q(`UPDATE business_facts SET ${change} WHERE id = '${key}'`);
  await assert.rejects(() => set(F('a'), `decided_at = NULL`), /decided/);
  await assert.rejects(() => set(F('a'), `replaces = id`), /replaces/);
  await assert.rejects(() => set(F('a'), `source = 'customer'`), /source/);
  // «Нет» — то же самое больше не предлагается.
  await q(fact(F('c'), 'По субботам не работаем', 'dismissed'));
  await rejects('уже отказались', fact(F('d'), 'По субботам не работаем'));
  // Заменённый факт можно вернуть; удалили прежний — новый остаётся.
  await set(F('a'), `status = 'replaced'`);
  await q(fact(F('d'), 'Стрижка — 5000', 'active'));
  await set(F('d'), `replaces = '${F('a')}'`);
  await q(fact(F('e'), 'Стрижка — 4500'));
  await q(`DELETE FROM business_facts WHERE id = '${F('a')}'`);
  assert.equal(
    (await q(`SELECT 1 FROM business_facts WHERE id = '${F('d')}' AND replaces IS NULL`)).length,
    1,
  );

  // 2. Отметка о визите не мешает отменить или перенести запись.
  const mark = (change: string) => q(`UPDATE agent_bookings SET ${change} WHERE id = '${BK}'`);
  await assert.rejects(() => mark(`visit_outcome = 'no_show'`), /visit_outcome/);
  await assert.rejects(() => mark(`visit_outcome_at = now()`), /visit_outcome/);
  await assert.rejects(
    () => mark(`visit_outcome = 'late', visit_outcome_at = now()`),
    /visit_outcome/,
  );
  await mark(`visit_outcome = 'no_show', visit_outcome_at = now()`);
  await mark(`status = 'cancelled'`);

  // 3. Доступ только серверу; агент удалён — его фактов нет, чужие на месте.
  const [rls] = await q<{ relrowsecurity: boolean }>(
    `SELECT relrowsecurity FROM pg_class WHERE relname = 'business_facts'
     AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(rls?.relrowsecurity, true);
  await q(`DELETE FROM solutions WHERE id = 'sol-a'`);
  assert.deepEqual(
    (await q<{ id: string }>(`SELECT id FROM business_facts`)).map((row) => row.id),
    [F('b')],
  );

  // Откат и повторное применение.
  await q(rollback);
  const left = await q(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
     AND (table_name = 'business_facts' OR column_name LIKE 'visit_outcome%')`,
  );
  assert.equal(left.length, 0);
  await q(proposal);
  await q(fact(F('a'), 'Стрижка — 4500', 'active', 'u-b', 'sol-b'));
});
