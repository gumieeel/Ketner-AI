import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeImap } from '../testing/fake-imap.js';
import {
  AUTH_CODE,
  FIRST_READ_DAYS,
  ImapMailbox,
  LETTERS_PER_READ,
  MailboxError,
  imapUser,
} from './mailbox.js';
import { parseLetter } from './mime.js';

const LOGIN = { provider: 'yandex' as const, address: 'owner@example.com', password: 'app-pass' };
const NOW = Date.parse('2026-12-23T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000);
const source = (subject: string) =>
  `From: Daria <daria@example.com>\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@example.com>\r\n\r\nHello\r\n`;

async function setup(t: test.TestContext, timeoutMs?: number) {
  const server = await createFakeImap({ user: LOGIN.address, pass: LOGIN.password });
  t.after(() => server.close());
  const mailbox = new ImapMailbox({
    server: { host: '127.0.0.1', port: server.port, secure: false },
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  return { server, mailbox };
}

const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof MailboxError);
  assert.equal(error.code, expected);
  assert.ok(!error.message.includes('example.com'), 'адреса ящика в ошибке нет');
  return true;
};

test('первое чтение — последние дни, дальше — только новое; отметка «прочитано» не меняется', async (t) => {
  const { server, mailbox } = await setup(t);
  assert.deepEqual(await mailbox.read(LOGIN, null, NOW), {
    letters: [],
    uidValidity: 1,
    lastUid: 0,
  });
  server.letters = [
    { uid: 3, source: source('old'), at: daysAgo(FIRST_READ_DAYS + 2) },
    { uid: 7, source: source('one'), at: daysAgo(1) },
    { uid: 9, source: source('two'), at: daysAgo(0.5) },
  ];
  const first = await mailbox.read(LOGIN, null, NOW);
  assert.deepEqual(
    first.letters.map((letter) => letter.uid),
    [7, 9],
  );
  assert.equal(first.lastUid, 9);
  assert.equal(first.letters[0]!.receivedAt, daysAgo(1).toISOString());
  const parsed = await parseLetter(first.letters[0]!);
  assert.equal(parsed.letter.subject, 'one');
  assert.equal(parsed.messageId, '<one@example.com>');

  const cursor = { uidValidity: 1, lastUid: 9 };
  assert.deepEqual((await mailbox.read(LOGIN, cursor, NOW)).letters, []);
  server.letters.push({ uid: 12, source: source('three'), at: daysAgo(0) });
  const next = await mailbox.read(LOGIN, cursor, NOW);
  assert.deepEqual(
    next.letters.map((letter) => letter.uid),
    [12],
  );
  // Курсор впереди писем (последнее удалили): «N:*» возвращает последнее письмо — оно не новое.
  assert.deepEqual(
    (await mailbox.read(LOGIN, { uidValidity: 1, lastUid: 11 }, NOW)).letters.map((l) => l.uid),
    [12],
  );
  assert.equal((await mailbox.read(LOGIN, { uidValidity: 1, lastUid: 20 }, NOW)).lastUid, 20);

  // Ящик пересоздан — снова последние дни.
  server.uidValidity = 2;
  const rebuilt = await mailbox.read(LOGIN, cursor, NOW);
  assert.equal(rebuilt.uidValidity, 2);
  assert.equal(rebuilt.letters.length, 3);

  const sent = server.commands.join('\n');
  assert.match(sent, /EXAMINE/);
  assert.doesNotMatch(sent, /^(SELECT|UID STORE|STORE|EXPUNGE|APPEND)/mu);
  assert.doesNotMatch(sent, /BODY\[/u, 'только BODY.PEEK');
});

test('много писем — по частям, без пропусков', async (t) => {
  const { server, mailbox } = await setup(t);
  const total = LETTERS_PER_READ + 5;
  server.letters = Array.from({ length: total }, (_, index) => ({
    uid: index + 1,
    source: source(`n${index}`),
    at: daysAgo(1),
  }));
  const first = await mailbox.read(LOGIN, null, NOW);
  assert.equal(first.letters.length, LETTERS_PER_READ);
  assert.equal(first.lastUid, LETTERS_PER_READ);
  const rest = await mailbox.read(LOGIN, { uidValidity: 1, lastUid: first.lastUid }, NOW);
  assert.equal(rest.letters.length, 5);
  assert.equal(rest.lastUid, total);
});

test('ошибки: пароль, временный отказ, молчание, сервер недоступен', async (t) => {
  const { server, mailbox } = await setup(t, 1_500);
  await mailbox.check(LOGIN);
  await assert.rejects(mailbox.check({ ...LOGIN, password: 'wrong' }), code(AUTH_CODE));
  server.loginReply = 'NO [UNAVAILABLE] Try later owner@example.com';
  await assert.rejects(mailbox.read(LOGIN, null, NOW), code('login_unavailable'));
  server.loginReply = null;
  server.silentOn = 'EXAMINE';
  await assert.rejects(mailbox.read(LOGIN, null, NOW), code('timeout'));
  await server.close();
  await assert.rejects(mailbox.read(LOGIN, null, NOW), code('ECONNREFUSED'));
});

test('логин: у Яндекса — часть до «@», у своего домена и других — весь адрес', () => {
  const user = (provider: 'gmail' | 'yandex' | 'mailru', address: string) =>
    imapUser({ provider, address });
  assert.equal(user('yandex', 'salon@yandex.ru'), 'salon');
  assert.equal(user('yandex', 'salon@ya.ru'), 'salon');
  assert.equal(user('yandex', 'info@salon.example'), 'info@salon.example');
  assert.equal(user('gmail', 'salon@gmail.com'), 'salon@gmail.com');
  assert.equal(user('mailru', 'salon@mail.ru'), 'salon@mail.ru');
});
