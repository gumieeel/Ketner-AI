import assert from 'node:assert/strict';
import test from 'node:test';
import type { MailMessage, Mailer } from '../services/mailer.js';
import { notifyMailAuthFailed } from './notices.js';

test('пароль перестал подходить: письмо и Telegram со ссылкой на «Входящие»', async () => {
  const mails: MailMessage[] = [];
  const telegram: string[] = [];
  const log: string[] = [];
  await notifyMailAuthFailed(
    {
      siteUrl: () => 'https://ketner.test',
      ownerEmail: () => 'login@example.com',
      mailer: { kind: 'smtp', send: async (mail) => void mails.push(mail) } as Mailer,
      telegram: {
        canNotify: () => true,
        notifyOwner: async (_userId, text) => void telegram.push(text),
      },
      log: (line) => log.push(line),
    },
    {
      id: 'ma1',
      userId: 'u-a',
      provider: 'yandex',
      address: 'owner@example.com',
      status: 'auth_failed',
      lastErrorCode: 'auth',
      solutionId: null,
      cursor: null,
      lastOkAt: null,
    },
  );
  assert.equal(mails[0]!.to, 'login@example.com');
  assert.match(mails[0]!.subject, /owner@example\.com/);
  assert.equal(telegram.length, 1);
  assert.match(telegram[0]!, /https:\/\/ketner\.test\/inbox/);
  assert.ok(!log.join().includes('@'), 'адреса в логе нет');
});
