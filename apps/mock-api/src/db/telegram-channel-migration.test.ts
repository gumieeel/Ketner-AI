import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// Канал Telegram (docs/TELEGRAM_CHANNEL.md): запись 0017 — дословно текст, одобренный владельцем
// (docs/telegram-channel/0017_telegram_channels.proposal.sql, начиная с раздела «1. Канал»).
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/telegram-channel/${name}`, import.meta.url), 'utf8');
const proposal = doc('0017_telegram_channels.proposal.sql');
const rollback = doc('0017_telegram_channels.rollback.sql');
const MARKER = '-- 1. Канал: один бот Telegram владельца';

test('0017: текст после заголовка дословно совпадает с одобренным; дальше — только 0018–0026', () => {
  const index = MIGRATIONS.findIndex((item) => item.id === '0017_telegram_channels');
  const last = MIGRATIONS[index]!;
  assert.deepEqual(
    MIGRATIONS.slice(index + 1).map((item) => item.id),
    [
      '0018_n8n_templates',
      '0019_template_approval',
      '0020_whatsapp_channels',
      '0021_amocrm_provider',
      '0022_agent_worker',
      '0023_conversation_takeover',
      '0024_bot_reply_drafts',
      '0025_payments',
      '0026_telegram_business',
      '0027_sales_followups',
      '0028_email_triage',
      '0029_scenarios',
      '0030_business_facts',
      '0031_bitrix24',
      '0032_online_booking',
      '0033_deals',
      '0034_ledger',
      '0035_outgoing_documents',
      '0036_business_files',
      '0037_stock',
      '0038_staff_tasks',
      '0039_customers',
    ],
  );
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(last.sql.slice(last.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
  // String.raw: обратные косые черты регулярного выражения формы токена не потерялись.
  assert.ok(last.sql.includes(String.raw`'^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'`));
});

test('0017 в Postgres: канал и чаты — что принимается и что отвергается; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  const rejects = async (label: string, text: string) => {
    await assert.rejects(() => q(text), /violates|duplicate key|is not allowed/, label);
  };

  for (const id of ['sol-a', 'sol-b', 'sol-c']) {
    await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
             VALUES ('${id}', 'u-t', 'customer_bot', 'active', 'Бот', 1, 1, 'customer_bot')`);
  }
  const hash = `'${'a'.repeat(64)}'`;
  const channel = (values: string) =>
    `INSERT INTO telegram_channels (id, user_id, solution_id, telegram_bot_id, username, token_enc, webhook_secret_hash, status, last_error_code)
     VALUES ${values}`;
  await q(
    channel(
      `('ch_aaaaaaaaaaaaaaaa', 'u-t', 'sol-a', 111, 'shop_bot', 'v1.aaa.bbb.ccc', ${hash}, 'connected', NULL)`,
    ),
  );

  await rejects(
    'открытый токен бота',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-b', 222, 'b_bot', '123456789:AAHplainTokenValue', ${hash}, 'connected', NULL)`,
    ),
  );
  await rejects(
    'секрет вебхука в открытом виде',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-b', 222, 'b_bot', 'v1.a.b.c', 'plain-secret', 'connected', NULL)`,
    ),
  );
  await rejects(
    'подключён без токена',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-b', 222, 'b_bot', NULL, ${hash}, 'connected', NULL)`,
    ),
  );
  await rejects(
    'отключён с токеном',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-b', 222, 'b_bot', 'v1.a.b.c', ${hash}, 'disconnected', NULL)`,
    ),
  );
  await rejects(
    'текст вместо кода ошибки',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-b', 222, 'b_bot', 'v1.a.b.c', ${hash}, 'token_invalid', 'Unauthorized: bot token')`,
    ),
  );
  await rejects(
    'тот же бот ко второму решению',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-b', 111, 'shop_bot', 'v1.a.b.c', ${hash}, 'connected', NULL)`,
    ),
  );
  await rejects(
    'второй канал у того же решения',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-a', 222, 'b_bot', 'v1.a.b.c', ${hash}, 'connected', NULL)`,
    ),
  );
  await rejects(
    'решение другого владельца',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-other', 'sol-b', 222, 'b_bot', 'v1.a.b.c', ${hash}, 'connected', NULL)`,
    ),
  );

  // Сломанный канал бота держит; отключённый — нет: тот же бот можно подключить к другому решению.
  await q(
    `UPDATE telegram_channels SET status = 'token_invalid', last_error_code = 'webhook_taken' WHERE id = 'ch_aaaaaaaaaaaaaaaa'`,
  );
  await rejects(
    'бот сломанного канала ко второму решению',
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-b', 111, 'shop_bot', 'v1.a.b.c', ${hash}, 'connected', NULL)`,
    ),
  );
  await q(
    `UPDATE telegram_channels SET status = 'disconnected', token_enc = NULL, webhook_secret_hash = NULL WHERE id = 'ch_aaaaaaaaaaaaaaaa'`,
  );
  await q(
    channel(
      `('ch_bbbbbbbbbbbbbbbb', 'u-t', 'sol-b', 111, 'shop_bot', 'v1.a.b.c', ${hash}, 'connected', NULL)`,
    ),
  );

  // Чаты: живут, пока есть разговор и канал; имя заявки — только на шаге контакта.
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-1', 'sol-b', 'u-t', 'tg:555'), ('conv-2', 'sol-b', 'u-t', 'tg:556')`);
  const chat = (values: string) =>
    `INSERT INTO telegram_chats (channel_id, chat_id, conversation_id, lead_step, lead_name) VALUES ${values}`;
  await q(chat(`('ch_bbbbbbbbbbbbbbbb', 555, 'conv-1', 'contact', 'Анна')`));
  await q(chat(`('ch_bbbbbbbbbbbbbbbb', 556, 'conv-2', NULL, NULL)`));
  await rejects(
    'имя без шага контакта',
    chat(`('ch_bbbbbbbbbbbbbbbb', 557, 'conv-2', 'name', 'Анна')`),
  );
  await rejects('тот же чат дважды', chat(`('ch_bbbbbbbbbbbbbbbb', 555, 'conv-2', NULL, NULL)`));
  await rejects('чат без разговора', chat(`('ch_bbbbbbbbbbbbbbbb', 558, 'conv-x', NULL, NULL)`));

  await q(`DELETE FROM bot_conversations WHERE id = 'conv-1'`);
  const left = await q<{ chat_id: string }>(
    `SELECT chat_id::text FROM telegram_chats ORDER BY chat_id`,
  );
  assert.deepEqual(
    left.map((row) => row.chat_id),
    ['556'],
    'chat.id удаляется вместе с разговором',
  );
  // Удаление решения снимает канал и его чаты.
  await q(`DELETE FROM solutions WHERE id = 'sol-b'`);
  const after = await q<{ n: string }>(
    `SELECT (SELECT count(*) FROM telegram_channels WHERE solution_id = 'sol-b') + (SELECT count(*) FROM telegram_chats) AS n`,
  );
  assert.equal(Number(after[0]!.n), 0);

  // Только сервер: RLS включён на обеих таблицах.
  const rls = await q<{ relname: string; relrowsecurity: boolean }>(
    `SELECT relname, relrowsecurity FROM pg_class
     WHERE relname IN ('telegram_channels', 'telegram_chats') AND relnamespace = to_regnamespace(current_schema())
     ORDER BY relname`,
  );
  assert.deepEqual(
    rls.map((row) => [row.relname, row.relrowsecurity]),
    [
      ['telegram_channels', true],
      ['telegram_chats', true],
    ],
  );

  // Сообщение из Telegram — исполнение агента без изменений журнала: channel_event и ключ по update_id.
  await q(`INSERT INTO executions (id, user_id, solution_id, kind, runtime, trigger_kind, trigger_ref, status, trace_id, idempotency_key)
           VALUES ('tg-1', 'u-t', 'sol-c', 'agent', 'agent_gateway', 'channel_event', 'conversation:c9', 'queued', 't1', 'tg:ch_c:42')`);
  await rejects(
    'повтор того же update_id',
    `INSERT INTO executions (id, user_id, solution_id, kind, runtime, trigger_kind, trigger_ref, status, trace_id, idempotency_key)
     VALUES ('tg-2', 'u-t', 'sol-c', 'agent', 'agent_gateway', 'channel_event', 'conversation:c9', 'queued', 't2', 'tg:ch_c:42')`,
  );

  // Откат: обе таблицы удалены, остальная схема на месте.
  for (const statement of rollback
    .split('\n')
    .filter((line) => !line.startsWith('--') && line.trim())
    .join('\n')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)) {
    await q(statement);
  }
  const tables = await q<{ name: string | null }>(
    `SELECT to_regclass('telegram_channels')::text AS name UNION ALL SELECT to_regclass('telegram_chats')::text
     UNION ALL SELECT to_regclass('bot_conversations')::text`,
  );
  assert.deepEqual(
    tables.map((row) => row.name),
    [null, null, 'bot_conversations'],
  );
});
