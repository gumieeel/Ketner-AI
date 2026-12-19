import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { PostgresBuilderStore } from '../builder/store.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { PostgresExecutionJournal, type StartExecution } from '../platform/journal.js';
import { openTestSql } from '../testing/sql.js';
import { createTelegramChannelStore } from './channel-store.js';
import { attachTelegramChannelStore } from './db.js';
import { createPostgresTelegramChatStore } from './chat-store.js';

/**
 * Канал Telegram на настоящем Postgres: приём исполнения до `200` (`queued`), повтор `update_id`,
 * взятие один раз, отмена приёма, обход, счёт обращений; чаты клиентов и каскад с разговором.
 */

test('журнал: queued → claim один раз → succeeded засчитан; повтор ключа, discard, cancel, обход', async (t) => {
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
           VALUES ('sol-t', 'u-t', 'customer_bot', 'active', 'Бот', 1, 1, 'customer_bot')`);
  const journal = new PostgresExecutionJournal(sql.runner);
  const input = (id: string, key: string): StartExecution => ({
    id,
    userId: 'u-t',
    solutionId: 'sol-t',
    solutionVersion: 1,
    deploymentId: null,
    triggerKind: 'channel_event',
    triggerRef: 'conversation:c1',
    idempotencyKey: key,
    inputMeta: { channel: 'telegram', messageId: 'm1', chars: 7 },
    traceId: id,
  });

  assert.deepEqual(await journal.enqueue(input('exec_a', 'tg:ch:1')), {
    duplicate: false,
    executionId: 'exec_a',
  });
  assert.deepEqual(await journal.enqueue(input('exec_b', 'tg:ch:1')), {
    duplicate: true,
    executionId: 'exec_a',
  });
  const [row] = await q<{ status: string; started_at: unknown }>(
    `SELECT status, started_at FROM executions WHERE id = 'exec_a'`,
  );
  assert.deepEqual(row, { status: 'queued', started_at: null });

  // Свежее принятое обход не видит; «застрявшее» — видит.
  assert.equal(
    (await journal.listQueued({ triggerKind: 'channel_event', olderThanMs: 60_000, limit: 10 }))
      .length,
    0,
  );
  await q(`UPDATE executions SET queued_at = now() - interval '2 minutes' WHERE id = 'exec_a'`);
  const queued = await journal.listQueued({
    triggerKind: 'channel_event',
    olderThanMs: 60_000,
    limit: 10,
  });
  assert.deepEqual(
    queued.map((item) => [item.id, item.idempotencyKey, item.inputMeta.messageId]),
    [['exec_a', 'tg:ch:1', 'm1']],
  );
  // Фильтр по началу ключа — в запросе: обход личных чатов (`tgb:`) не видит канал Telegram.
  const only = async (keyPrefix: string) =>
    (
      await journal.listQueued({
        triggerKind: 'channel_event',
        olderThanMs: 60_000,
        limit: 10,
        keyPrefix,
      })
    ).map((item) => item.id);
  assert.deepEqual(await only('tg:'), ['exec_a']);
  assert.deepEqual(await only('tgb:'), []);
  assert.deepEqual(await only('wa:'), []);

  assert.equal(await journal.claim('exec_a', 'u-t', null), true);
  assert.equal(await journal.claim('exec_a', 'u-t', null), false, 'второй раз не берётся');
  await journal.finish('exec_a', 'u-t', {
    status: 'succeeded',
    stopReason: 'answer',
    costUsd: 0.002,
    creditsUsd: 0.002,
    outputMeta: { channel: 'telegram', steps: 1, chars: 10 },
    error: null,
  });
  assert.equal(
    await journal.reserveEffect(
      'exec_a',
      'u-t',
      'telegram_send',
      'telegram.send_message',
      'legacy_bot_enablement:sol-t',
    ),
    'reserved',
  );
  await journal.finishEffect('exec_a', 'u-t', 'telegram_send', 'committed', { outcome: 'sent' });
  const counted = await journal.countRequests(
    new Date(Date.now() - 3_600_000).toISOString(),
    new Date(Date.now() + 3_600_000).toISOString(),
    'u-t',
  );
  assert.deepEqual(counted, [{ userId: 'u-t', count: 1 }]);

  // Отмена приёма удаляет только queued; старое событие закрывается как отменённое.
  await journal.enqueue(input('exec_c', 'tg:ch:2'));
  await journal.discard('exec_c', 'u-t');
  await journal.discard('exec_a', 'u-t');
  const left = await q<{ id: string }>(`SELECT id FROM executions ORDER BY id`);
  assert.deepEqual(
    left.map((item) => item.id),
    ['exec_a'],
  );
  await journal.enqueue(input('exec_d', 'tg:ch:3'));
  await journal.cancelQueued('exec_d', 'u-t', 'stale_event');
  const [cancelled] = await q<{ status: string; stop_reason: string; error: unknown }>(
    `SELECT status, stop_reason, error FROM executions WHERE id = 'exec_d'`,
  );
  assert.equal(cancelled!.status, 'cancelled');
  assert.equal(cancelled!.stop_reason, 'cancelled');
  assert.equal(await journal.claim('exec_d', 'u-t', null), false);
});

test('чаты: разговор чата, отметка блокировки, снятие при новом сообщении, каскад', async (t) => {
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
           VALUES ('sol-c', 'u-c', 'customer_bot', 'active', 'Бот', 1, 1, 'customer_bot')`);
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-1', 'sol-c', 'u-c', 'tg:555'), ('conv-2', 'sol-c', 'u-c', 'tg:555')`);
  const channels = createTelegramChannelStore({ secret: 's' });
  await attachTelegramChannelStore(sql.runner, channels);
  const { channel } = await channels.connect({
    userId: 'u-c',
    solutionId: 'sol-c',
    telegramBotId: 123456,
    username: 'shop_bot',
    token: '123456:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawZ',
  });
  const chats = createPostgresTelegramChatStore(sql.runner);

  assert.equal(await chats.get(channel.id, 555), null);
  const first = await chats.upsert(channel.id, 555, 'conv-1');
  assert.equal(first.conversationId, 'conv-1');
  assert.equal((await chats.byConversation('conv-1'))?.chatId, 555);
  await chats.markBlocked(channel.id, 555);
  assert.ok((await chats.get(channel.id, 555))!.blockedAt);
  // Клиент написал снова (или /start — новый разговор): отметка снята.
  const again = await chats.upsert(channel.id, 555, 'conv-2');
  assert.equal(again.blockedAt, null);
  assert.equal(again.conversationId, 'conv-2');

  // Диалог заявки: имя хранится только на шаге «контакт»; новое сообщение шаг не сбрасывает.
  await chats.setLead(channel.id, 555, 'name');
  assert.deepEqual(
    [(await chats.get(channel.id, 555))!.leadStep, (await chats.get(channel.id, 555))!.leadName],
    ['name', null],
  );
  await chats.setLead(channel.id, 555, 'name', 'не сохранится');
  assert.equal((await chats.get(channel.id, 555))!.leadName, null);
  await chats.setLead(channel.id, 555, 'contact', 'Анна');
  await chats.upsert(channel.id, 555, 'conv-2');
  const step = (await chats.get(channel.id, 555))!;
  assert.deepEqual([step.leadStep, step.leadName], ['contact', 'Анна']);
  await chats.setLead(channel.id, 555, null);
  const cleared = (await chats.get(channel.id, 555))!;
  assert.deepEqual([cleared.leadStep, cleared.leadName], [null, null]);

  // chat.id не живёт дольше разговора.
  await q(`DELETE FROM bot_conversations WHERE id = 'conv-2'`);
  assert.equal(await chats.get(channel.id, 555), null);

  // «Удалить разговор» в кабинете: строка чата уходит той же командой (каскад), заявка из разговора —
  // тоже; forgetConversation после этого ничего не ломает.
  await chats.upsert(channel.id, 556, 'conv-1');
  await q(`INSERT INTO bot_leads (id, solution_id, user_id, conversation_id, name, contact, status)
           VALUES ('lead-1', 'sol-c', 'u-c', 'conv-1', 'Анна', '+77000000000', 'new')`);
  const builder = new PostgresBuilderStore(sql.runner);
  assert.deepEqual(await builder.deleteConversation('u-c', 'sol-c', 'conv-1'), { leads: 1 });
  assert.equal(await chats.get(channel.id, 556), null);
  assert.equal((await q(`SELECT id FROM bot_leads WHERE id = 'lead-1'`)).length, 0);
  await chats.forgetConversation('conv-1');
});
