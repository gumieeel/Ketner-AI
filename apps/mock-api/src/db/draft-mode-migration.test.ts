import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0024 (docs/draft-mode/0024_bot_reply_drafts.proposal.sql, docs/DRAFT_MODE.md, раздел 4)
// одобрена владельцем 14.12.2026. Тест: запись в списке дословно совпадает с предложением; в
// Postgres — ограничения, индексы, каскады (разговор, агент, аккаунт), откат и повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/draft-mode/${name}`, import.meta.url), 'utf8');
const proposal = doc('0024_bot_reply_drafts.proposal.sql');
const rollback = doc('0024_bot_reply_drafts.rollback.sql');
const MARKER = 'CREATE TABLE bot_reply_drafts (';

test('0024: после 0023, перед 0025, текст дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0024_bot_reply_drafts');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0023_conversation_takeover');
  assert.equal(MIGRATIONS[index + 1]?.id, '0025_payments');
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
});

test('0024 в Postgres: один ждущий черновик, CHECK, внешние ключи, каскады; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = (text: string) => sql.runner.query(text, []);
  const rejects = async (label: string, text: string, constraint: string) => {
    await assert.rejects(
      () => q(text),
      (error: Error) => error.message.includes(constraint),
      label,
    );
  };
  const id = (letter: string) => `dr${letter.repeat(24)}`;
  const pending = (draftId: string, conversation = 'c1', user = 'u1') =>
    `INSERT INTO bot_reply_drafts
       (id, user_id, solution_id, conversation_id, question_message_id, content, status, decide_until)
     VALUES ('${draftId}', '${user}', 's1', '${conversation}', 'm1', 'Ответ', 'pending',
             now() + interval '15 minutes')`;
  const count = async () =>
    Number((await q('SELECT count(*)::int AS n FROM bot_reply_drafts'))[0]!.n);

  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ('s1', 'u1', 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot')`);
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('c1', 's1', 'u1', 'v_visitor0000001'), ('c2', 's1', 'u1', 'v_visitor0000002')`);

  await q(pending(id('a')));
  await rejects('второй ждущий в разговоре', pending(id('b')), 'bot_reply_drafts_one_pending');
  await rejects('неверный id', pending('dr-bad', 'c2'), 'bot_reply_drafts_id_check');
  await rejects(
    'отправлен без сообщения',
    `UPDATE bot_reply_drafts SET status = 'sent', decided_at = now() WHERE id = '${id('a')}'`,
    'bot_reply_drafts_sent',
  );
  await rejects(
    'решён без времени',
    `UPDATE bot_reply_drafts SET status = 'expired' WHERE id = '${id('a')}'`,
    'bot_reply_drafts_decided',
  );
  await rejects(
    'чат владельца без сообщения',
    `UPDATE bot_reply_drafts SET owner_chat_id = 1 WHERE id = '${id('a')}'`,
    'bot_reply_drafts_owner_message',
  );
  await rejects('чужой пользователь', pending(id('c'), 'c2', 'u2'), 'bot_reply_drafts_solution_id');
  await q(`UPDATE bot_reply_drafts
             SET status = 'sent', decided_at = now(), sent_message_id = 'msg-1'
           WHERE id = '${id('a')}'`);
  await q(pending(id('b')));
  await q(pending(id('c'), 'c2'));
  assert.equal(await count(), 3);

  // «Удалить разговор» удаляет его черновики; удаление агента (и аккаунта: каскад от solutions) —
  // все остальные.
  await q(`DELETE FROM bot_conversations WHERE id = 'c1'`);
  assert.equal(await count(), 1);
  await q(`DELETE FROM solutions WHERE id = 's1'`);
  assert.equal(await count(), 0);

  // Доступ только серверу: роли API Supabase (если есть) прав не получают.
  const grants = await q(
    `SELECT grantee FROM information_schema.role_table_grants
      WHERE table_schema = current_schema() AND table_name = 'bot_reply_drafts'
        AND grantee IN ('anon', 'authenticated')`,
  );
  assert.equal(grants.length, 0);
  const rls = await q(
    `SELECT relrowsecurity FROM pg_class
      WHERE relname = 'bot_reply_drafts' AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(rls[0]?.relrowsecurity, true);

  // Откат дважды подряд и повторное применение.
  await q(rollback);
  await q(rollback);
  const tables = await q(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = 'bot_reply_drafts'`,
  );
  assert.equal(tables.length, 0);
  await q(proposal);
  const indexes = await q(
    `SELECT indexname FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename = 'bot_reply_drafts' ORDER BY indexname`,
  );
  assert.deepEqual(
    indexes.map((row) => row.indexname),
    [
      'bot_reply_drafts_due',
      'bot_reply_drafts_edit_prompt',
      'bot_reply_drafts_one_pending',
      'bot_reply_drafts_pkey',
      'bot_reply_drafts_solution',
    ],
  );
});
