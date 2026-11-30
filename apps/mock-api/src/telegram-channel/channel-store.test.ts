import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountErasure, eraseAccount } from '../platform/account-erasure.js';
import { SEALED_TOKEN_FORMAT, openToken } from '../platform/token-crypto.js';
import { createTelegramChannelStore, type StoredTelegramChannel } from './channel-store.js';
import { registerTelegramChannelErasure } from './erasure.js';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const input = (solutionId: string, botId = 111) => ({
  userId: 'u1',
  solutionId,
  telegramBotId: botId,
  username: 'shop_bot',
  token: TOKEN,
});

test('подключение: токен только зашифрован своим ключом, секрет вебхука — только хеш', async () => {
  const saved: StoredTelegramChannel[] = [];
  const store = createTelegramChannelStore({ secret: 'server-secret' });
  store.setDbDriver({
    async upsert(record) {
      saved.push(record);
    },
    async remove() {},
  });
  const { channel, webhookSecret } = await store.connect(input('sol-a'));

  assert.equal(channel.status, 'connected');
  assert.match(channel.id, /^tgc_[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(channel).includes(TOKEN), 'в карточке нет токена');
  assert.ok(!('tokenEnc' in channel) && !('webhookSecretHash' in channel));

  const row = saved.at(-1)!;
  assert.match(row.tokenEnc!, SEALED_TOKEN_FORMAT);
  assert.ok(!JSON.stringify(row).includes(TOKEN), 'в базу токен не идёт открытым');
  assert.ok(!JSON.stringify(row).includes(webhookSecret), 'сам секрет вебхука не хранится');
  assert.match(row.webhookSecretHash!, /^[0-9a-f]{64}$/);
  assert.match(webhookSecret, /^[A-Za-z0-9_-]{43}$/);

  assert.equal(store.tokenOf(channel.id), TOKEN);
  // Свой ключ: ключом Google или GitHub токен бота не открыть.
  assert.equal(openToken(row.tokenEnc!, 'server-secret', 'google-token'), undefined);
  assert.equal(openToken(row.tokenEnc!, 'other-secret', 'telegram-bot-token'), undefined);

  assert.equal(store.verifyWebhookSecret(channel.id, webhookSecret), true);
  assert.equal(store.verifyWebhookSecret(channel.id, 'wrong'), false);
  assert.equal(store.verifyWebhookSecret(channel.id, ''), false);
});

test('одно решение — один канал: повторное подключение — та же строка и новый секрет', async () => {
  const store = createTelegramChannelStore({ secret: 's' });
  const first = await store.connect(input('sol-a'));
  const second = await store.connect(input('sol-a'));
  assert.equal(second.channel.id, first.channel.id);
  assert.notEqual(second.webhookSecret, first.webhookSecret);
  assert.equal(store.verifyWebhookSecret(first.channel.id, first.webhookSecret), false);
  assert.equal(store.listForUser('u1').length, 1);
});

test('отключение: токен и секрет стёрты; отключённый канал бота не держит', async () => {
  const store = createTelegramChannelStore({ secret: 's' });
  const { channel, webhookSecret } = await store.connect(input('sol-a'));
  assert.equal(store.holderOf(111)?.id, channel.id);

  const off = await store.disconnect(channel.id);
  assert.equal(off?.status, 'disconnected');
  assert.equal(store.tokenOf(channel.id), undefined);
  assert.equal(store.verifyWebhookSecret(channel.id, webhookSecret), false);
  assert.equal(store.holderOf(111), undefined);
  assert.equal(store.forSolution('sol-a')?.status, 'disconnected');
});

test('сбой базы: исключение, в памяти прежнее состояние', async () => {
  const store = createTelegramChannelStore({ secret: 's' });
  store.setDbDriver({
    async upsert() {
      throw new Error('db down');
    },
    async remove() {},
  });
  await assert.rejects(() => store.connect(input('sol-a')), /db down/);
  assert.equal(store.forSolution('sol-a'), undefined);
});

test('удаление аккаунта: каналы владельца удалены, чужие остаются', async () => {
  const store = createTelegramChannelStore({ secret: 's' });
  await store.connect(input('sol-a', 111));
  await store.connect({ ...input('sol-b', 222), userId: 'u2' });
  const registry = new AccountErasure();
  registerTelegramChannelErasure(registry, store);

  const report = await eraseAccount('u1', registry);
  assert.ok(report.complete);
  assert.deepEqual(store.listForUser('u1'), []);
  assert.equal(store.listForUser('u2').length, 1);
});
