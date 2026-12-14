import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0023 (docs/owner-takeover/0023_conversation_takeover.proposal.sql, docs/OWNER_TAKEOVER.md,
// раздел 4) одобрена владельцем 14.12.2026. Тест: запись в списке дословно совпадает с
// предложением и с текстом документа; в Postgres — что принимается и что отвергается; откат и
// повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/owner-takeover/${name}`, import.meta.url), 'utf8');
const proposal = doc('0023_conversation_takeover.proposal.sql');
const rollback = doc('0023_conversation_takeover.rollback.sql');
const MARKER = 'ALTER TABLE bot_conversations\n';

test('0023: после 0022, перед 0024, текст дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0023_conversation_takeover');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0022_agent_worker');
  assert.equal(MIGRATIONS[index + 1]?.id, '0024_bot_reply_drafts');
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
  // Раздел 4 документа показывает те же команды (без комментариев к колонкам).
  const design = readFileSync(
    new URL('../../../../docs/OWNER_TAKEOVER.md', import.meta.url),
    'utf8',
  );
  const commands = (text: string) =>
    text
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .replace(/\n+$/, '');
  assert.ok(design.includes(commands(reviewed)), 'OWNER_TAKEOVER.md, раздел 4');
});

test('0023 в Postgres: все три колонки вместе, активность не раньше начала; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = (text: string) => sql.runner.query(text, []);
  const rejects = async (label: string, text: string) => {
    await assert.rejects(
      () => q(text),
      (error: Error) => error.message.includes('bot_conversations_takeover'),
      label,
    );
  };

  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ('sol-t', 'u-t', 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot')`);
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-t', 'sol-t', 'u-t', 'v_visitor0000001')`);
  await q(`UPDATE bot_conversations
             SET taken_over_by = 'u-t', taken_over_at = now(), owner_active_at = now()
           WHERE id = 'conv-t'`);
  await rejects(
    'без последней активности',
    `UPDATE bot_conversations SET owner_active_at = NULL WHERE id = 'conv-t'`,
  );
  await rejects(
    'активность раньше начала',
    `UPDATE bot_conversations SET owner_active_at = taken_over_at - interval '1 second'
     WHERE id = 'conv-t'`,
  );
  await rejects(
    'только кто',
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id, taken_over_by)
     VALUES ('conv-x', 'sol-t', 'u-t', 'v_visitor0000002', 'u-t')`,
  );
  await q(`UPDATE bot_conversations
             SET taken_over_by = NULL, taken_over_at = NULL, owner_active_at = NULL
           WHERE id = 'conv-t'`);

  // Откат дважды подряд и повторное применение.
  await q(rollback);
  await q(rollback);
  const columns = await q(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'bot_conversations'
        AND column_name LIKE '%over%'`,
  );
  assert.equal(columns.length, 0);
  await q(proposal);
  await rejects(
    'после повторного применения',
    `UPDATE bot_conversations SET taken_over_by = 'u-t' WHERE id = 'conv-t'`,
  );
});
