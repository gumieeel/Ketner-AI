import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0020 (docs/whatsapp-channel/0020_whatsapp_channels.proposal.sql) одобрена владельцем 09.12.2026:
// запись в migration-list.ts — дословно текст предложения с раздела «1. Канал». Тест проверяет
// совпадение, применяет список миграций, что принимается и что отвергается, откат и повторное
// применение файла предложения.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/whatsapp-channel/${name}`, import.meta.url), 'utf8');
const proposal = doc('0020_whatsapp_channels.proposal.sql');
const rollback = doc('0020_whatsapp_channels.rollback.sql');

const SEALED = 'v1.aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbb.cccccccccccc';

const MARKER = '-- 1. Канал: один номер WhatsApp Business — одно решение Ketner.';

test('0020: после 0019, текст после заголовка дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0020_whatsapp_channels');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0019_template_approval');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
  // String.raw: обратные косые черты регулярного выражения формы токена не потерялись.
  assert.ok(entry.sql.includes(String.raw`'^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'`));
});

test('0020 в Postgres (из списка миграций): каналы и чаты WhatsApp — что принимается и что нет; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  // 0020 — тем же путём, что при запуске сервера.
  await runMigrations(sql.db, MIGRATIONS);
  const q = (text: string) => sql.runner.query(text, []);
  const rejects = async (label: string, text: string) => {
    await assert.rejects(() => q(text), /violates|duplicate key/, label);
  };
  for (const [id, user] of [
    ['sol-a', 'u-a'],
    ['sol-b', 'u-a'],
    ['sol-c', 'u-c'],
  ]) {
    await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
             VALUES ('${id}', '${user}', 'customer_bot', 'active', 'Агент', 1, 1, 'customer_bot')`);
  }
  const channel = (
    id: string,
    solution: string,
    user: string,
    extra: { number?: string; access?: string; token?: string | null; status?: string } = {},
  ) =>
    `INSERT INTO whatsapp_channels (id, user_id, solution_id, phone_number_id, waba_id, display_phone,
       verified_name, access, token_enc, status)
     VALUES ('${id}', '${user}', '${solution}', '${extra.number ?? '106540352242922'}', '102290129340398',
       '+7 701 000-00-00', 'Цветы Лизы', '${extra.access ?? 'platform'}',
       ${extra.token === undefined || extra.token === null ? 'NULL' : `'${extra.token}'`},
       '${extra.status ?? 'connected'}')`;

  // Пилот: номер в аккаунте Ketner, токена в базе нет.
  await q(channel('chan_aaaaaaaaaaaaaaaa', 'sol-a', 'u-a'));
  await rejects(
    'platform с токеном',
    channel('chan_bbbbbbbbbbbbbbbb', 'sol-b', 'u-a', { number: '200000', token: SEALED }),
  );
  // Номер владельца (Embedded Signup): токен зашифрован, пока канал не отключён.
  await rejects(
    'embedded без токена',
    channel('chan_bbbbbbbbbbbbbbbb', 'sol-b', 'u-a', { number: '200000', access: 'embedded' }),
  );
  await rejects(
    'открытый токен',
    channel('chan_bbbbbbbbbbbbbbbb', 'sol-b', 'u-a', {
      number: '200000',
      access: 'embedded',
      token: 'EAAGm0PX4ZCpsBAKZA',
    }),
  );
  await q(
    channel('chan_bbbbbbbbbbbbbbbb', 'sol-b', 'u-a', {
      number: '200000',
      access: 'embedded',
      token: SEALED,
    }),
  );
  await rejects(
    'отключён, а токен остался',
    `UPDATE whatsapp_channels SET status = 'disconnected' WHERE id = 'chan_bbbbbbbbbbbbbbbb'`,
  );
  await q(
    `UPDATE whatsapp_channels SET status = 'disconnected', token_enc = NULL WHERE id = 'chan_bbbbbbbbbbbbbbbb'`,
  );
  // Тот же номер у второго действующего канала — нет; отключённый номер не держит.
  await rejects(
    'номер занят',
    channel('chan_cccccccccccccccc', 'sol-c', 'u-c', { number: '106540352242922' }),
  );
  await q(channel('chan_cccccccccccccccc', 'sol-c', 'u-c', { number: '200000' }));
  await rejects(
    'второй канал у решения',
    channel('chan_dddddddddddddddd', 'sol-a', 'u-a', { number: '300000' }),
  );
  await rejects(
    'чужое решение',
    channel('chan_dddddddddddddddd', 'sol-c', 'u-a', { number: '300000' }),
  );
  await rejects(
    'id номера — не число',
    channel('chan_dddddddddddddddd', 'sol-b', 'u-a', { number: '12ab45' }),
  );
  await rejects(
    'код ошибки с текстом',
    `UPDATE whatsapp_channels SET last_error_code = 'Invalid OAuth token' WHERE id = 'chan_aaaaaaaaaaaaaaaa'`,
  );

  // Чаты: номер или BSUID, окно от последнего входящего, «стоп», шаг заявки.
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id, message_count)
           VALUES ('conv-1', 'sol-a', 'u-a', 'wa:77010000000', 0)`);
  const chat = (user: string, extra = '') =>
    `INSERT INTO whatsapp_chats (channel_id, wa_user, conversation_id, last_inbound_at${extra ? ', lead_step, lead_name' : ''})
     VALUES ('chan_aaaaaaaaaaaaaaaa', '${user}', 'conv-1', now()${extra})`;
  await q(chat('77010000000'));
  await q(chat('KZ.1234567890abcdef'));
  await rejects('адрес с пробелом', chat('7 701 000'));
  await rejects('имя без шага «контакт»', chat('77010000001', ", 'name', 'Анна'"));
  await q(chat('77010000001', ", 'contact', 'Анна'"));
  await rejects('тот же клиент дважды', chat('77010000000'));

  // Удаление разговора удаляет чат; удаление решения — канал и чаты.
  await q(`DELETE FROM bot_conversations WHERE id = 'conv-1'`);
  assert.equal((await q(`SELECT 1 FROM whatsapp_chats`)).length, 0);
  await q(`DELETE FROM solutions WHERE id = 'sol-a'`);
  assert.equal(
    (await q(`SELECT 1 FROM whatsapp_channels WHERE id = 'chan_aaaaaaaaaaaaaaaa'`)).length,
    0,
  );

  // Откат и повторное применение.
  await q(rollback);
  // Только своя схема: параллельные файлы тестов держат свои таблицы WhatsApp в той же базе.
  assert.equal(
    (
      await q(
        `SELECT 1 FROM information_schema.tables
          WHERE table_schema = current_schema() AND table_name LIKE 'whatsapp_%'`,
      )
    ).length,
    0,
  );
  await q(proposal);
});
