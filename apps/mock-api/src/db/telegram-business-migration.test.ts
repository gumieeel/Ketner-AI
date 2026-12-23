import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0026 (docs/product-v2/0026_telegram_business.proposal.sql, docs/PRODUCT_V2.md, раздел 1.3)
// одобрена владельцем 19.12.2026, резервная копия базы — 19.12.2026. Тест: запись в списке дословно
// совпадает с предложением; в Postgres — ограничения принимают и отвергают то, что обещает проект,
// каскады, RLS, откат и повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/product-v2/${name}`, import.meta.url), 'utf8');
const proposal = doc('0026_telegram_business.proposal.sql');
const rollback = doc('0026_telegram_business.rollback.sql');

const MARKER = '-- 1. Подключение бота Ketner к аккаунту владельца.';

test('0026: после 0025, следом 0027, текст дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0026_telegram_business');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0025_payments');
  assert.equal(MIGRATIONS[index + 1]?.id, '0027_sales_followups');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
  // Других миграций с этими таблицами нет.
  assert.equal(
    MIGRATIONS.filter((migration) => migration.sql.includes('telegram_business_')).length,
    1,
  );
});

test('0026 в Postgres: подключения и чаты Telegram Business, канал записи; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key|invalid input/, label);

  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'A', 1, 1, 'customer_bot')`);
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-1', 'sol-a', 'u-a', 'tgb:9001'), ('conv-2', 'sol-a', 'u-a', 'tgb:9002')`);

  const connection = (id: string, values: string) =>
    `INSERT INTO telegram_business_connections (id, user_id, solution_id, tg_user_id, user_chat_id, is_enabled, status)
     VALUES ('${id}', ${values})`;

  // Подключение: найден пользователь Ketner — 'connected'; нет — 'pending_link' без пользователя.
  await q(connection('bc-1', `'u-a', 'sol-a', 111, 111, true, 'connected'`));
  await q(connection('bc-2', `NULL, NULL, 222, 222, true, 'pending_link'`));
  await rejects(
    'connected без пользователя',
    connection('bc-3', `NULL, NULL, 333, 333, true, 'connected'`),
  );
  await rejects(
    'pending_link с пользователем',
    connection('bc-3', `'u-b', NULL, 333, 333, true, 'pending_link'`),
  );
  await rejects(
    'агент без пользователя',
    connection('bc-3', `NULL, 'sol-a', 333, 333, true, 'pending_link'`),
  );
  await rejects(
    'без личного чата владельца с ботом',
    `INSERT INTO telegram_business_connections (id, tg_user_id, is_enabled, status) VALUES ('bc-3', 333, true, 'pending_link')`,
  );
  // Одно действующее подключение на Telegram-аккаунт; отключённое не мешает новому.
  await rejects(
    'второе подключение того же аккаунта',
    connection('bc-4', `'u-a', NULL, 111, 111, true, 'connected'`),
  );
  await q(
    `UPDATE telegram_business_connections SET status = 'disconnected', is_enabled = false WHERE id = 'bc-1'`,
  );
  await q(connection('bc-4', `'u-a', 'sol-a', 111, 111, true, 'connected'`));
  // Режим по умолчанию — «Черновик»; другого значения нет.
  const [created] = await q<{ mode: string; can_reply: boolean }>(
    `SELECT mode, can_reply FROM telegram_business_connections WHERE id = 'bc-4'`,
  );
  assert.equal(created?.mode, 'draft');
  assert.equal(created?.can_reply, false);
  await rejects(
    'неизвестный режим',
    `UPDATE telegram_business_connections SET mode = 'always' WHERE id = 'bc-4'`,
  );

  // Чаты: разговор создаётся, только когда агент взялся за чат; до этого — id и время входящего.
  await q(
    `INSERT INTO telegram_business_chats (connection_id, chat_id, last_inbound_at) VALUES ('bc-4', 9001, now())`,
  );
  await q(`UPDATE telegram_business_chats SET conversation_id = 'conv-1' WHERE chat_id = 9001`);
  await rejects(
    'один разговор — один чат',
    `INSERT INTO telegram_business_chats (connection_id, chat_id, conversation_id) VALUES ('bc-4', 9003, 'conv-1')`,
  );
  await rejects(
    'исключён без причины',
    `INSERT INTO telegram_business_chats (connection_id, chat_id, ignored_at) VALUES ('bc-4', 9004, now())`,
  );
  await rejects(
    'неизвестная причина',
    `INSERT INTO telegram_business_chats (connection_id, chat_id, ignored_at, ignore_reason) VALUES ('bc-4', 9004, now(), 'spam')`,
  );
  await q(
    `INSERT INTO telegram_business_chats (connection_id, chat_id, ignored_at, ignore_reason) VALUES ('bc-4', 9004, now(), 'personal')`,
  );
  await rejects(
    'имя заявки без шага контакта',
    `INSERT INTO telegram_business_chats (connection_id, chat_id, lead_step, lead_name) VALUES ('bc-4', 9005, 'name', 'Анна')`,
  );

  // Подпись «— ИИ-помощник <бизнес>» — один раз на чат: решает тот же UPDATE, что ставит отметку.
  const sign = () =>
    q(`UPDATE telegram_business_chats SET ai_signed_at = now()
       WHERE connection_id = 'bc-4' AND chat_id = 9001 AND ai_signed_at IS NULL RETURNING chat_id`);
  assert.equal((await sign()).length, 1);
  assert.equal((await sign()).length, 0);

  // Удаление разговора убирает и чат; удаление подключения — все его чаты.
  await q(
    `INSERT INTO telegram_business_chats (connection_id, chat_id, conversation_id) VALUES ('bc-4', 9002, 'conv-2')`,
  );
  await q(`DELETE FROM bot_conversations WHERE id = 'conv-2'`);
  assert.equal((await q(`SELECT 1 FROM telegram_business_chats WHERE chat_id = 9002`)).length, 0);

  // Доступ только серверу.
  const rls = await q<{ relname: string; relrowsecurity: boolean }>(
    `SELECT relname, relrowsecurity FROM pg_class
     WHERE relname IN ('telegram_business_connections', 'telegram_business_chats') AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(rls.length, 2);
  assert.ok(rls.every((row) => row.relrowsecurity));

  // Запись из личного чата: канал 'telegram_business'.
  await q(`INSERT INTO agent_bookings (id, user_id, solution_id, channel, service_key, service_name, starts_at, ends_at,
             customer_name, status, confirmed_by, reminder_status, remind_at)
           VALUES ('bk${'a'.repeat(24)}', 'u-a', 'sol-a', 'telegram_business', 'cut', 'Стрижка',
             now() + interval '2 day', now() + interval '2 day 1 hour', 'Анна', 'confirmed', 'auto',
             'scheduled', now() + interval '1 day')`);
  await q(`DELETE FROM telegram_business_connections WHERE id = 'bc-4'`);
  assert.equal((await q(`SELECT 1 FROM telegram_business_chats`)).length, 0);

  // Откат: записи остаются с каналом 'telegram' и снятым напоминанием, таблиц нет.
  await q(rollback);
  const [booking] = await q<{ channel: string; reminder_status: string; remind_at: unknown }>(
    `SELECT channel, reminder_status, remind_at FROM agent_bookings`,
  );
  assert.deepEqual(booking, {
    channel: 'telegram',
    reminder_status: 'skipped_no_channel',
    remind_at: null,
  });
  const tables = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema()
     AND table_name IN ('telegram_business_connections', 'telegram_business_chats')`,
  );
  assert.equal(tables.length, 0);
  await rejects(
    'после отката канала нет',
    `UPDATE agent_bookings SET channel = 'telegram_business'`,
  );
  // Повторное применение после отката.
  await q(proposal);
  await q(connection('bc-5', `NULL, NULL, 555, 555, true, 'pending_link'`));
});
