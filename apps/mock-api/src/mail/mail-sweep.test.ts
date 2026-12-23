import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import { AUTH_CODE, MailboxError, type Mailbox, type MailboxLetter } from './mailbox.js';
import { MemoryMailStore, type MailCursor } from './mail-store.js';
import { DAILY_LIMIT_CODE, LETTERS_PER_DAY, MailSweep } from './mail-sweep.js';
import { mailInboxEnabled, mailInboxEnabledFor, setMailInboxPilotForTests } from './switch.js';

const DAY = 86_400_000;

function setup() {
  const state = { now: Date.now(), enabled: true };
  const store = new MemoryMailStore('mail-sweep-test-secret-at-least-32-chars', () => state.now);
  const counters = new MemoryCounterStore();
  const boxes = new Map<string, MailboxLetter[]>();
  const reads: { address: string; password: string; cursor: MailCursor | null }[] = [];
  const failing = new Map<string, string>();
  const warned: string[] = [];
  const mailbox: Mailbox = {
    check: async () => {},
    read: async (login, cursor) => {
      reads.push({ address: login.address, password: login.password, cursor });
      const code = failing.get(login.address);
      if (code) throw new MailboxError(code);
      const letters = (boxes.get(login.address) ?? []).filter(
        (letter) => letter.uid > (cursor?.lastUid ?? 0),
      );
      return { letters, uidValidity: 1, lastUid: letters.at(-1)?.uid ?? cursor?.lastUid ?? 0 };
    },
  };
  const sweep = new MailSweep({
    store: () => store,
    counters: () => counters,
    mailbox,
    enabled: () => state.enabled,
    onAuthFailed: async (account) => void warned.push(account.id),
    now: () => state.now,
  });
  const letter = (uid: number, extra = '', body = 'Сколько стоит стрижка?'): MailboxLetter => ({
    uid,
    source: Buffer.from(
      `From: daria@example.com\r\nMessage-ID: <${uid}@example.com>\r\n${extra}` +
        `Content-Type: text/plain; charset=utf-8\r\n\r\n${body}`,
    ),
    receivedAt: new Date(state.now).toISOString(),
  });
  const connect = (address = 'owner@example.com', userId = 'u-a') =>
    store.connect({ userId, provider: 'gmail', address, password: 'app-pass' });
  return { state, store, counters, boxes, reads, failing, warned, sweep, letter, connect };
}

test('письма — в очередь, курсор двигается, рассылка мимо модели', async () => {
  const { store, boxes, reads, sweep, letter, connect } = setup();
  const account = await connect();
  boxes.set('owner@example.com', [
    letter(1),
    letter(2, 'List-Unsubscribe: <https://shop.example/u>\r\n', 'Новинки недели'),
  ]);
  await sweep.sweep();
  assert.equal(reads[0]!.password, 'app-pass');
  assert.equal((await store.queued(10, 10)).length, 1);
  assert.equal(store.messages.size, 2);
  assert.deepEqual((await store.accountsOf('u-a'))[0]!.cursor, { uidValidity: 1, lastUid: 2 });
  await sweep.sweep();
  assert.deepEqual(reads[1]!.cursor, { uidValidity: 1, lastUid: 2 });
  assert.equal(store.messages.size, 2);
  assert.equal(account.status, 'connected');
});

test('выключено — ящики не читаются, но сроки хранения соблюдаются раз в сутки', async () => {
  const { state, store, boxes, reads, sweep, letter, connect } = setup();
  await connect();
  boxes.set('owner@example.com', [letter(1)]);
  await sweep.sweep();
  state.enabled = false;
  state.now += 31 * DAY;
  await sweep.sweep();
  assert.equal(reads.length, 1);
  assert.equal([...store.messages.values()][0]!.text, null);
  assert.equal(mailInboxEnabled(undefined), false);
  assert.equal(mailInboxEnabled('true'), false);
  assert.equal(mailInboxEnabled(' ON '), true);
});

test('неверный пароль: со второго раза подряд, предупреждение одно', async () => {
  const { store, reads, failing, warned, sweep, connect } = setup();
  const account = await connect();
  failing.set('owner@example.com', AUTH_CODE);
  await sweep.sweep();
  assert.equal((await store.accountsOf('u-a'))[0]!.status, 'connected');
  // Между отказами ящик ответил — счёт заново.
  failing.clear();
  await sweep.sweep();
  failing.set('owner@example.com', AUTH_CODE);
  await sweep.sweep();
  assert.deepEqual(warned, []);
  await sweep.sweep();
  assert.deepEqual(warned, [account.id]);
  assert.equal((await store.accountsOf('u-a'))[0]!.status, 'auth_failed');
  await sweep.sweep();
  assert.equal(reads.length, 4);
  assert.deepEqual(warned, [account.id]);
});

test('сбой одного ящика не мешает другому', async () => {
  const { store, boxes, failing, warned, sweep, letter, connect } = setup();
  await connect('bad@example.com', 'u-a');
  await connect('good@example.com', 'u-b');
  failing.set('bad@example.com', 'ETIMEDOUT');
  boxes.set('good@example.com', [letter(1)]);
  for (let round = 0; round < 3; round += 1) await sweep.sweep();
  assert.equal((await store.accountsOf('u-a'))[0]!.lastErrorCode, 'ETIMEDOUT');
  assert.equal((await store.accountsOf('u-a'))[0]!.status, 'connected');
  assert.equal((await store.queued(10, 10))[0]!.userId, 'u-b');
  assert.deepEqual(warned, []);
});

test('дневной потолок: чтение ждёт завтра, письма не теряются', async () => {
  const { state, store, boxes, reads, sweep, letter, connect } = setup();
  await connect();
  const total = LETTERS_PER_DAY + 3;
  boxes.set(
    'owner@example.com',
    Array.from({ length: total }, (_, index) => letter(index + 1)),
  );
  await sweep.sweep();
  assert.equal(store.messages.size, LETTERS_PER_DAY);
  const [account] = await store.accountsOf('u-a');
  assert.equal(account!.cursor!.lastUid, LETTERS_PER_DAY);
  assert.equal(account!.lastErrorCode, DAILY_LIMIT_CODE);
  await sweep.sweep();
  assert.equal(reads.length, 1, 'сегодня больше не скачиваем');
  state.now += DAY;
  await sweep.sweep();
  assert.equal(store.messages.size, total);
  assert.equal((await store.accountsOf('u-a'))[0]!.lastErrorCode, null);
});

test('база не сохранила письмо — курсор на месте, место в потолке возвращено', async () => {
  const { store, counters, boxes, sweep, letter, connect } = setup();
  const account = await connect();
  boxes.set('owner@example.com', [letter(1), letter(2)]);
  const add = store.add.bind(store);
  let calls = 0;
  store.add = async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error('база недоступна');
    return add(...args);
  };
  await sweep.sweep();
  assert.equal((await store.accountsOf('u-a'))[0]!.cursor, null);
  await sweep.sweep();
  assert.equal(store.messages.size, 2);
  const key = `mail-day:${account.id}:${new Date().toISOString().slice(0, 10)}`;
  assert.equal((await counters.spent([key]))[key], 2);
});

test('испорченное письмо пропускается, ящик читается дальше', async () => {
  const { store, boxes, sweep, letter, connect } = setup();
  await connect();
  const nested = Array.from(
    { length: 200 },
    (_, index) => `Content-Type: multipart/mixed; boundary=b${index}\r\n\r\n--b${index}\r\n`,
  ).join('');
  boxes.set('owner@example.com', [{ ...letter(1), source: Buffer.from(nested) }, letter(2)]);
  await sweep.sweep();
  assert.equal(store.messages.size, 1);
  assert.equal((await store.accountsOf('u-a'))[0]!.cursor!.lastUid, 2);
});

test('почта открыта только пилоту и только при общем выключателе', async (t) => {
  t.after(() => {
    delete process.env.MAIL_INBOX_ENABLED;
    setMailInboxPilotForTests(null);
  });
  setMailInboxPilotForTests(['u-a']);
  assert.equal(mailInboxEnabledFor('u-a'), false);
  process.env.MAIL_INBOX_ENABLED = 'on';
  assert.equal(mailInboxEnabledFor('u-a'), true);
  assert.equal(mailInboxEnabledFor('u-b'), false);

  // Аккаунт убрали из пилота — его ящик больше не читается.
  const { store, counters, reads, connect } = setup();
  await connect('a@example.com', 'u-a');
  await connect('b@example.com', 'u-b');
  const sweep = new MailSweep({
    store: () => store,
    counters: () => counters,
    mailbox: {
      check: async () => {},
      read: async (login) => {
        reads.push({ address: login.address, password: login.password, cursor: null });
        return { letters: [], uidValidity: 1, lastUid: 0 };
      },
    },
    enabled: () => true,
    allowed: mailInboxEnabledFor,
  });
  await sweep.sweep();
  assert.deepEqual(
    reads.map((read) => read.address),
    ['a@example.com'],
  );
});
