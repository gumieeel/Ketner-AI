import assert from 'node:assert/strict';
import test from 'node:test';
import type { MailMessage, Mailer } from '../services/mailer.js';
import { brokenChannelText, notifyBrokenChannel } from './notices.js';

const CHANNEL = {
  id: 'tgc_1',
  userId: 'u1',
  solutionId: 'sol-1',
  telegramBotId: 1,
  username: 'shop_bot',
  status: 'token_invalid' as const,
  lastErrorCode: 'unauthorized',
  lastErrorAt: null,
  lastOkAt: null,
  connectedAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

test('тексты поломки: бот, причина и ссылка на кабинет агента; без токена', () => {
  const unauthorized = brokenChannelText(
    'unauthorized',
    'shop_bot',
    'https://ketner.test/solutions/sol-1',
  );
  assert.match(unauthorized.subject, /@shop_bot больше не отвечает/);
  assert.match(unauthorized.text, /Токен бота @shop_bot больше не действует/);
  assert.match(unauthorized.text, /https:\/\/ketner\.test\/solutions\/sol-1/);
  assert.match(
    brokenChannelText('webhook_taken', 'shop_bot', 'L').text,
    /подключён к другому сервису/,
  );
  assert.match(brokenChannelText('webhook_removed', 'shop_bot', 'L').text, /снят адрес/);
});

test('уведомление: письмо и Telegram владельцу, строка в логе на канал', async () => {
  const mails: MailMessage[] = [];
  const telegram: Array<{ userId: string; text: string }> = [];
  const logs: string[] = [];
  const mailer: Mailer = {
    kind: 'smtp',
    async send(message) {
      mails.push(message);
    },
  };
  await notifyBrokenChannel(
    {
      siteUrl: () => 'https://ketner.test',
      ownerEmail: () => 'owner@example.com',
      mailer,
      telegram: {
        canNotify: () => true,
        notifyOwner: async (userId, text) => {
          telegram.push({ userId, text });
        },
      },
      log: (line) => logs.push(line),
    },
    CHANNEL,
    'unauthorized',
  );
  assert.equal(mails.length, 1);
  assert.equal(mails[0]!.to, 'owner@example.com');
  assert.match(mails[0]!.text ?? '', /solutions\/sol-1/);
  assert.equal(telegram.length, 1);
  assert.equal(telegram[0]!.userId, 'u1');
  assert.deepEqual(logs, [
    '[telegram-channel] уведомление владельцу u1 (канал tgc_1, unauthorized): письмо — отправлено',
    '[telegram-channel] уведомление владельцу u1 (канал tgc_1, unauthorized): Telegram — отправлено',
  ]);
});
