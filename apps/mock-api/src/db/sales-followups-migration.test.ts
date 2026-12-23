import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0027 (docs/product-v2/0027_sales_followups.proposal.sql, docs/PRODUCT_V2.md, 1.4, шаг 1e) одобрена
// владельцем в принципе 19.12.2026. Тест: запись в списке дословно совпадает с предложением; в
// Postgres — строки до миграции целы, этапы продажи, напоминания — бот только шаг 1 (решение
// владельца), остальное отправляет владелец; один шаг цепочки — одна строка; откат и повторное
// применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/product-v2/${name}`, import.meta.url), 'utf8');
const proposal = doc('0027_sales_followups.proposal.sql');
const rollback = doc('0027_sales_followups.rollback.sql');

const MARKER = '-- 1. Этап продажи и отказ клиента от напоминаний — у разговора.';

test('0027: после 0026, следом 0028, текст дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0027_sales_followups');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0026_telegram_business');
  assert.equal(MIGRATIONS[index + 1]?.id, '0028_email_triage');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
  // Других миграций с этой таблицей и этапами нет.
  assert.equal(
    MIGRATIONS.filter((migration) => /conversation_followups|sales_stage/.test(migration.sql))
      .length,
    1,
  );
});

test('0027 в Postgres: прежние разговоры целы, этапы продажи и напоминания; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  // База до 0027 с разговорами — как в продакшене: миграция их не трогает.
  const before = MIGRATIONS.findIndex((migration) => migration.id === '0027_sales_followups');
  await runMigrations(sql.db, MIGRATIONS.slice(0, before));
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key|invalid input/, label);

  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'A', 1, 1, 'customer_bot')`);
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-1', 'sol-a', 'u-a', 'tgb:9001'), ('conv-2', 'sol-a', 'u-a', 'tgb:9002')`);
  await runMigrations(sql.db, MIGRATIONS);
  const old = await q(
    `SELECT id, sales_stage, sales_stage_at, followups_opt_out_at FROM bot_conversations ORDER BY id`,
  );
  assert.deepEqual(
    [...old],
    [
      { id: 'conv-1', sales_stage: null, sales_stage_at: null, followups_opt_out_at: null },
      { id: 'conv-2', sales_stage: null, sales_stage_at: null, followups_opt_out_at: null },
    ],
  );

  // Этап продажи — всегда со временем; неизвестного этапа нет.
  await q(
    `UPDATE bot_conversations SET sales_stage = 'price', sales_stage_at = now() WHERE id = 'conv-1'`,
  );
  await rejects(
    'этап без времени',
    `UPDATE bot_conversations SET sales_stage_at = NULL WHERE id = 'conv-1'`,
  );
  await rejects(
    'неизвестный этап',
    `UPDATE bot_conversations SET sales_stage = 'lost' WHERE id = 'conv-1'`,
  );

  const id = (letter: string) => `fu${letter.repeat(24)}`;
  const followup = (
    fid: string,
    step: number,
    delivery: string,
    status = `'scheduled'`,
    rest = `NULL, NULL, NULL`,
    conversation = 'conv-1',
  ) =>
    `INSERT INTO conversation_followups (id, user_id, solution_id, conversation_id, anchor_message_id, step,
       due_at, delivery, status, skip_reason, content, sent_message_id)
     VALUES ('${fid}', 'u-a', 'sol-a', '${conversation}', 'msg-1', ${step}, now() + interval '22 hours',
       '${delivery}', ${status}, ${rest})`;

  // Решение владельца: бот — только шаг 1; шаги 2 и 3 — владелец.
  await q(followup(id('a'), 1, 'bot'));
  await rejects('бот отправляет шаг 2', followup(id('b'), 2, 'bot'));
  await rejects('бот отправляет шаг 3', followup(id('b'), 3, 'bot'));
  await q(followup(id('b'), 2, 'owner'));
  await q(followup(id('c'), 3, 'owner'));
  await rejects('шаг 4', followup(id('d'), 4, 'owner'));
  // Один шаг цепочки — одна строка: второй обход не создаст второе напоминание.
  await rejects('тот же шаг дважды', followup(id('d'), 1, 'bot'));
  await rejects(
    'шаг владельца «бот отправил»',
    followup(id('d'), 2, 'owner', `'sent'`, `NULL, 'Напомню о записи', 'm-1'`, 'conv-2'),
  );
  await rejects(
    'шаг бота «отправил сам»',
    followup(id('d'), 1, 'bot', `'owner_sent'`, `NULL, 'Напомню о записи', NULL`, 'conv-2'),
  );
  await rejects(
    '«отправил» без сообщения',
    followup(id('d'), 1, 'bot', `'sent'`, `NULL, 'Напомню о записи', NULL`, 'conv-2'),
  );
  await rejects(
    'готов без текста',
    followup(id('d'), 2, 'owner', `'drafted'`, `NULL, NULL, NULL`, 'conv-2'),
  );
  await rejects(
    'снят без причины',
    followup(id('d'), 2, 'owner', `'skipped'`, `NULL, NULL, NULL`, 'conv-2'),
  );
  await rejects(
    'неизвестная причина',
    followup(id('d'), 2, 'owner', `'skipped'`, `'spam', NULL, NULL`, 'conv-2'),
  );
  await rejects(
    'текст длиннее 1000',
    followup(id('d'), 2, 'owner', `'drafted'`, `NULL, repeat('а', 1001), NULL`, 'conv-2'),
  );

  // Бот отправил шаг 1; шаг 2 подготовлен владельцу, он отметил «отправил сам».
  await q(`UPDATE conversation_followups SET status = 'sent', content = 'Добрый день! Удалось подумать?', sent_message_id = 'm-2'
           WHERE id = '${id('a')}'`);
  await q(
    `UPDATE conversation_followups SET status = 'drafted', content = 'Напомню о нашем разговоре' WHERE id = '${id('b')}'`,
  );
  await q(`UPDATE conversation_followups SET status = 'owner_sent' WHERE id = '${id('b')}'`);

  // «Стоп» от клиента: отметка у разговора, ждущие шаги сняты одним запросом.
  await q(`UPDATE bot_conversations SET followups_opt_out_at = now() WHERE id = 'conv-1'`);
  const stopped = await q(
    `UPDATE conversation_followups SET status = 'skipped', skip_reason = 'opt_out'
     WHERE conversation_id = 'conv-1' AND status IN ('scheduled', 'drafted') RETURNING id`,
  );
  assert.deepEqual(
    stopped.map((row) => row.id),
    [id('c')],
  );

  // Удаление разговора убирает напоминания; доступ только серверу.
  await q(`DELETE FROM bot_conversations WHERE id = 'conv-1'`);
  assert.equal((await q(`SELECT 1 FROM conversation_followups`)).length, 0);
  const [rls] = await q<{ relrowsecurity: boolean }>(
    `SELECT relrowsecurity FROM pg_class
     WHERE relname = 'conversation_followups' AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(rls?.relrowsecurity, true);

  // Откат: таблицы и столбцов нет, разговоры остаются; повторное применение.
  await q(rollback);
  const columns = await q(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
     AND table_name = 'bot_conversations' AND column_name IN ('sales_stage', 'sales_stage_at', 'followups_opt_out_at')`,
  );
  assert.equal(columns.length, 0);
  const tables = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'conversation_followups'`,
  );
  assert.equal(tables.length, 0);
  assert.equal((await q(`SELECT 1 FROM bot_conversations WHERE id = 'conv-2'`)).length, 1);
  await q(proposal);
  await q(followup(id('e'), 1, 'bot', `'scheduled'`, `NULL, NULL, NULL`, 'conv-2'));
});
