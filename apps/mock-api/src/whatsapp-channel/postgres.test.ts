import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { AccountErasure, eraseAccount } from '../platform/account-erasure.js';
import { openTestSql } from '../testing/sql.js';
import { createWhatsAppChannelStore } from './channel-store.js';
import { createPostgresWhatsAppChatStore } from './chat-store.js';
import { attachWhatsAppChannelStore } from './db.js';
import { registerWhatsAppChannelErasure } from './erasure.js';

/**
 * Канал WhatsApp на настоящем Postgres (миграция 0020): канал пилота без токена, загрузка после
 * перезапуска, отметки сбоев; чат — окно только растёт, «стоп», шаг заявки, каскад с разговором;
 * удаление аккаунта.
 */

test('каналы и чаты WhatsApp в Postgres; удаление аккаунта', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ('sol-w', 'u-w', 'customer_bot', 'active', 'Бот', 1, 1, 'customer_bot')`);

  const store = createWhatsAppChannelStore();
  await attachWhatsAppChannelStore(sql.runner, store);
  const channel = await store.connectPlatform({
    userId: 'u-w',
    solutionId: 'sol-w',
    phoneNumberId: '106540352242922',
    wabaId: '102290129340398',
    displayPhone: '+1 555-010-0000',
    verifiedName: 'Test Number',
  });
  await store.markError(channel.id, 'payment_required');
  await store.markTokenInvalid(channel.id, 'unauthorized');

  // После перезапуска — то же из базы.
  const reloaded = createWhatsAppChannelStore();
  await attachWhatsAppChannelStore(sql.runner, reloaded);
  const loaded = reloaded.get(channel.id);
  assert.equal(loaded?.status, 'token_invalid');
  assert.equal(loaded?.lastErrorCode, 'unauthorized');
  assert.equal(loaded?.access, 'platform');
  assert.equal(reloaded.holderOf('106540352242922')?.id, channel.id);

  // Повторное подключение того же решения — та же строка; номер снова работает.
  const again = await reloaded.connectPlatform({
    userId: 'u-w',
    solutionId: 'sol-w',
    phoneNumberId: '106540352242922',
    wabaId: '102290129340398',
    displayPhone: '+1 555-010-0000',
    verifiedName: null,
  });
  assert.equal(again.id, channel.id);
  assert.equal(again.status, 'connected');

  // Чаты: окно только растёт, «стоп» снимается новым сообщением, имя — только на шаге «контакт».
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id, message_count)
           VALUES ('conv-w', 'sol-w', 'u-w', 'wa:77010000000', 0)`);
  const chats = createPostgresWhatsAppChatStore(sql.runner);
  const later = new Date('2026-12-10T10:00:00.000Z');
  await chats.upsert(channel.id, '77010000000', 'conv-w', later);
  const replay = await chats.upsert(
    channel.id,
    '77010000000',
    'conv-w',
    new Date('2026-12-10T09:00:00.000Z'),
  );
  assert.equal(
    replay.lastInboundAt,
    later.toISOString(),
    'повтор старого сообщения окно не сдвигает',
  );
  await chats.setLead(channel.id, '77010000000', 'contact', 'Анна');
  assert.equal((await chats.get(channel.id, '77010000000'))?.leadName, 'Анна');
  await chats.markStopped(channel.id, '77010000000');
  const stopped = await chats.get(channel.id, '77010000000');
  assert.ok(stopped?.stoppedAt);
  assert.equal(stopped?.leadStep, null);
  await chats.upsert(channel.id, '77010000000', 'conv-w', new Date('2026-12-10T11:00:00.000Z'));
  assert.equal((await chats.get(channel.id, '77010000000'))?.stoppedAt, null);
  assert.equal((await chats.byConversation('conv-w'))?.waUser, '77010000000');

  // Удаление разговора удаляет чат.
  await q(`DELETE FROM bot_conversations WHERE id = 'conv-w'`);
  assert.equal(await chats.get(channel.id, '77010000000'), null);

  // Удаление аккаунта: строка канала уходит.
  const registry = new AccountErasure();
  registerWhatsAppChannelErasure(registry, reloaded);
  const report = await eraseAccount('u-w', registry);
  assert.ok(JSON.stringify(report).includes('"count":1'));
  assert.equal((await q(`SELECT 1 FROM whatsapp_channels`)).length, 0);
});
