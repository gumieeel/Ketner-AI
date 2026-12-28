import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0033 (docs/skills-v4/0033_deals.proposal.sql, docs/SKILLS_V4.md, раздел 7): запись в списке дословно
// совпадает с предложением; в Postgres — журнал цел, ограничения, связи, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/skills-v4/${name}`, import.meta.url), 'utf8');
const proposal = doc('0033_deals.proposal.sql');
const rollback = doc('0033_deals.rollback.sql');
const MARKER = '-- 1. Настройки бизнеса:';
const id = (prefix: string, letter: string) => `${prefix}${letter.repeat(24)}`;
const D = (letter: string) => id('dl', letter);

test('0033: после 0032, текст дословно совпадает с предложением, только добавление', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0033_deals');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0032_online_booking');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).trimEnd();
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).trimEnd(), reviewed);
  // Снимается только CHECK происхождения — чтобы тут же вернуться шире.
  assert.doesNotMatch(
    entry.sql.replace('DROP CONSTRAINT ai_actions_origin_check', ''),
    /^\s*(DROP|DELETE|UPDATE|TRUNCATE)\b|ALTER COLUMN|DROP (TABLE|COLUMN|CONSTRAINT)/im,
  );
});

test('0033 в Postgres: сделки, настройки, журнал цел; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key/, label);
  const upTo = MIGRATIONS.findIndex((migration) => migration.id === '0033_deals');
  await runMigrations(sql.db, MIGRATIONS.slice(0, upTo));
  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
           VALUES ('sol-a', 'u-a', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`);
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-a', 'sol-a', 'u-a', 'tg:1')`);
  const action = (key: string, origin: string) =>
    `INSERT INTO ai_actions (id, user_id, origin, action, status)
     VALUES ('${key}', 'u-a', '${origin}', 'owner.notify', 'done')`;
  await q(action(id('ac', 'a'), 'command'));
  const journal = async () => (await q(`SELECT * FROM ai_actions`)).map((row) => ({ ...row }));
  const [before] = await journal();
  await runMigrations(sql.db, MIGRATIONS.slice(0, upTo + 1));
  assert.deepEqual(await journal(), [{ ...before, deal_id: null }]);

  // 1. Настройки бизнеса.
  await q(`INSERT INTO business_profiles (user_id) VALUES ('u-a')`);
  await rejects('вторая строка', `INSERT INTO business_profiles (user_id) VALUES ('u-a')`);
  await rejects('не объект', `UPDATE business_profiles SET settings = '[]'`);
  await rejects(
    'слишком большие настройки',
    `UPDATE business_profiles SET settings = jsonb_build_object('a', repeat('я', 9000))`,
  );

  // 2. Сделки.
  const deal = (key: string, fields: Record<string, string> = {}) => {
    const row: Record<string, string> = {
      id: `'${key}'`,
      user_id: `'u-a'`,
      agent_id: `'sol-a'`,
      source: `'telegram'`,
      title: `'Стрижка'`,
      stage: `'new'`,
      stage_by: `'code'`,
      ...fields,
    };
    return `INSERT INTO deals (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
  };
  await q(deal(D('a'), { conversation_id: `'conv-a'` }));
  await rejects('вторая открытая в разговоре', deal(D('b'), { conversation_id: `'conv-a'` }));
  await rejects('неверный id', deal('dl-short'));
  await rejects('незнакомый этап', deal(D('b'), { stage: `'maybe'` }));
  await rejects('пустое название', deal(D('b'), { title: `''` }));
  await rejects('закрыта без даты', deal(D('b'), { stage: `'won'` }));
  await rejects('сумма без валюты', deal(D('b'), { amount: '5' }));
  const priced = { amount: '5', currency: `'KZT'` };
  await rejects('сумма меньше нуля', deal(D('b'), { ...priced, amount: '-5' }));
  await rejects('причина у открытой', deal(D('b'), { lost_reason: `'price'` }));
  await rejects('незнакомое поле', deal(D('b'), { owner_fields: `'{stage}'` }));
  await rejects('CRM без номера', deal(D('b'), { crm: `'amocrm'` }));
  await q(deal(D('b'), { ...priced, source: `'form'`, source_key: `'form:1'` }));
  await rejects('та же заявка', deal(D('c'), { source_key: `'form:1'` }));
  await q(deal(D('c'), { source_key: `'form:1'`, user_id: `'u-b'`, agent_id: 'NULL' }));
  // Сделка закрыта — в том же разговоре можно начать новую.
  await q(`UPDATE deals SET stage = 'lost', lost_reason = 'price', closed_at = now()
           WHERE id = '${D('a')}'`);
  await q(deal(D('d'), { conversation_id: `'conv-a'` }));

  // 3. Журнал: происхождение «умение» и сделка.
  await q(action(id('ac', 'b'), 'skill'));
  await rejects('незнакомое происхождение', action(id('ac', 'c'), 'other'));
  await q(`UPDATE ai_actions SET deal_id = '${D('d')}' WHERE id = '${id('ac', 'b')}'`);

  // Разговор и агент удалены — сделки остаются, без связей. Сделка удалена — строка журнала цела.
  await q(`DELETE FROM solutions WHERE id = 'sol-a'`);
  const [kept] = await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM deals WHERE conversation_id IS NULL AND agent_id IS NULL`,
  );
  assert.equal(kept?.n, 4);
  await q(`DELETE FROM deals WHERE id = '${D('d')}'`);
  assert.equal((await q(`SELECT 1 FROM ai_actions WHERE deal_id IS NULL`)).length, 2);

  // 4. Доступ только серверу.
  const secured = await q<{ relname: string }>(
    `SELECT relname FROM pg_class WHERE relrowsecurity AND relname IN ('deals', 'business_profiles')
     AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(secured.length, 2);

  // Откат и повторное применение.
  await q(rollback);
  const left = await q(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
     AND (table_name IN ('deals', 'business_profiles') OR column_name = 'deal_id')`,
  );
  assert.equal(left.length, 0);
  await rejects('прежний CHECK вернулся', action(id('ac', 'c'), 'skill'));
  await q(proposal);
  await q(deal(D('a'), { agent_id: 'NULL' }));
});
