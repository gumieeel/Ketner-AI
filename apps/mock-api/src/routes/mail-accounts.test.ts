import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Solution } from '../builder/types.js';
import { AUTH_CODE, MailboxError, type MailboxLogin } from '../mail/mailbox.js';
import { MemoryMailStore } from '../mail/mail-store.js';
import { createMailStyleStore } from '../mail/style.js';
import { setMailInboxPilotForTests } from '../mail/switch.js';
import { readJson, startTestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';
import {
  CONNECTS_PER_ADDRESS,
  CONNECTS_PER_USER,
  MAIL_ACCOUNTS_MAX,
  createMailAccountsRouter,
} from './mail-accounts.js';

/** Карточка почты (docs/PRODUCT_V2.md, 2.3, шаг 2a-5): маршруты; почтовый сервис — подделка. */

const PASSWORD = 'abcd efgh ijkl mnop';
interface View {
  id: string;
  address: string;
  status: string;
  agent: { id: string; name: string } | null;
}
type Refusal = { error: { code: string; message: string } };

async function setup(t: test.TestContext) {
  const state = {
    failure: null as string | null,
    enabled: true,
    hour: 8 as number | null,
    timeZone: 'Europe/Moscow',
  };
  const logins: MailboxLogin[] = [];
  const store = new MemoryMailStore('mail-routes-test-secret-at-least-32-ch');
  const solutions = [
    { id: 'sol-a', ownerId: 'u-a', type: 'customer_bot', name: 'Салон' },
    { id: 'sol-tool', ownerId: 'u-a', type: 'tool', name: 'Инструмент' },
    { id: 'sol-b', ownerId: 'u-b', type: 'customer_bot', name: 'Чужой' },
  ] as Solution[];
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createMailAccountsRouter({
      enabledFor: () => state.enabled,
      store: () => store,
      solutions: () => ({
        getSolution: async (ownerId, id) =>
          solutions.find((item) => item.ownerId === ownerId && item.id === id) ?? null,
        listSolutions: async (ownerId) => solutions.filter((item) => item.ownerId === ownerId),
      }),
      mailbox: {
        check: async (login) => {
          logins.push(login);
          if (state.failure) throw new MailboxError(state.failure);
        },
      },
      hasTier: () => false,
      styles: createMailStyleStore(),
      digest: {
        of: () => ({ hour: state.hour, timeZone: state.timeZone, telegram: true }),
        setHour: (_userId, hour) => void (state.hour = hour),
        rememberTimeZone: (_userId, timeZone) => void (state.timeZone = timeZone),
      },
    }),
  );
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mail-accounts`;
  const call = (method: string, path = '', body?: unknown, user: string | null = 'u-a') =>
    fetch(`${url}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const connect = (address: string, user = 'u-a', extra: object = {}) =>
    call('POST', '', { provider: 'gmail', address, password: PASSWORD, ...extra }, user);
  return { state, logins, store, call, connect };
}

const codeOf = async (response: Response) => (await readJson<Refusal>(response)).error.code;

test('подключение: вход проверен, пробелы пароля убраны, пароль не возвращается', async (t) => {
  const { logins, store, call, connect } = await setup(t);
  const response = await connect(' Owner@Gmail.com ', 'u-a', { solutionId: 'sol-a' });
  assert.equal(response.status, 201);
  const text = await response.text();
  assert.ok(!text.includes('abcd'));
  const account = JSON.parse(text) as View;
  assert.equal(account.address, 'owner@gmail.com');
  assert.deepEqual(account.agent, { id: 'sol-a', name: 'Салон' });
  assert.equal(logins[0]!.password, 'abcdefghijklmnop');
  assert.equal(await store.password(account.id), 'abcdefghijklmnop');

  const card = await readJson<{ accounts: View[]; agents: unknown[]; hasTier: boolean }>(
    await call('GET'),
  );
  assert.deepEqual(card.accounts, [account]);
  assert.deepEqual(card.agents, [{ id: 'sol-a', name: 'Салон' }]);
  assert.equal(card.hasTier, false);

  // Новый пароль того же ящика без агента в запросе — агент остаётся.
  const again = await readJson<View>(await connect('owner@gmail.com'));
  assert.equal(again.id, account.id);
  assert.equal(again.agent?.id, 'sol-a');
});

test('отказ почты: ящик не сохраняется, ответ объясняет', async (t) => {
  const { state, store, connect } = await setup(t);
  state.failure = AUTH_CODE;
  const refused = await connect('owner@gmail.com');
  assert.equal(refused.status, 422);
  const { error } = await readJson<Refusal>(refused);
  assert.equal(error.code, 'mail_auth_failed');
  assert.match(error.message, /пароль приложения/);
  const yandex = await connect('owner@yandex.ru', 'u-a', { provider: 'yandex' });
  assert.match((await readJson<Refusal>(yandex)).error.message, /2–3 часа/);
  state.failure = 'timeout';
  const down = await connect('owner@gmail.com');
  assert.equal(down.status, 502);
  assert.equal(await codeOf(down), 'mail_unavailable');
  assert.deepEqual(await store.accountsOf('u-a'), []);
});

test('неверный запрос не доходит до почты', async (t) => {
  const { logins, connect } = await setup(t);
  for (const [address, extra, code] of [
    ['не адрес', {}, 'invalid_address'],
    ['<b>a</b>@gmail.com', {}, 'invalid_address'],
    ['a@gmail.com\r\nA LOGOUT', {}, 'invalid_address'],
    ['owner@gmail.com', { password: 'short' }, 'invalid_password'],
    ['owner@gmail.com', { password: 'пароль-от-почты' }, 'invalid_password'],
    ['owner@example.com', { provider: 'outlook' }, 'invalid_request'],
    ['owner@example.com', { host: 'evil.example' }, 'invalid_request'],
    ['owner@yandex.ru', {}, 'provider_mismatch'],
  ] as const) {
    const response = await connect(address, 'u-a', extra);
    assert.equal(response.status, 400, address);
    assert.equal(await codeOf(response), code, address);
  }
  assert.equal((await connect('owner@gmail.com', 'u-a', { solutionId: 'sol-b' })).status, 404);
  assert.equal((await connect('owner@gmail.com', 'u-a', { solutionId: 'sol-tool' })).status, 404);
  assert.equal(logins.length, 0);
});

test('чужой ящик не виден, не меняется и не отключается', async (t) => {
  const { store, call, connect } = await setup(t);
  const { id } = await readJson<View>(await connect('owner@gmail.com'));
  const others = await readJson<{ accounts: View[] }>(await call('GET', '', undefined, 'u-b'));
  assert.deepEqual(others.accounts, []);
  assert.equal((await call('PATCH', `/${id}`, { solutionId: 'sol-b' }, 'u-b')).status, 404);
  assert.equal((await call('DELETE', `/${id}`, undefined, 'u-b')).status, 404);

  assert.equal((await call('PATCH', `/${id}`, { solutionId: 'sol-b' })).status, 404);
  assert.equal((await call('PATCH', `/${id}`, {})).status, 400);
  const chosen = await readJson<View>(await call('PATCH', `/${id}`, { solutionId: 'sol-a' }));
  assert.equal(chosen.agent?.id, 'sol-a');
  assert.equal((await call('DELETE', `/${id}`)).status, 200);
  assert.equal(await store.password(id), null);
  assert.equal((await call('DELETE', `/${id}`)).status, 404);
});

test('письма отключённого ящика: сколько осталось и стереть — только свои', async (t) => {
  const { state, store, call, connect } = await setup(t);
  const { id } = await readJson<View>(await connect('owner@gmail.com'));
  const letter = {
    fromAddress: 'client@example.com',
    fromName: null,
    subject: 'Вопрос',
    text: 'Сколько стоит стрижка?',
    headers: {},
    receivedAt: new Date().toISOString(),
  };
  await store.add(id, { letter, messageId: '<1@x>', replyTo: null, triage: null });
  const leftover = async (user = 'u-a') =>
    (await readJson<{ leftover: number }>(await call('GET', '', undefined, user))).leftover;
  assert.equal(await leftover(), 0);
  assert.equal((await call('DELETE', `/${id}`)).status, 200);
  assert.equal(await leftover(), 1);
  assert.equal(await leftover('u-b'), 0);
  const erase = async (user = 'u-a') =>
    readJson<{ erased: number }>(await call('DELETE', '/letters', undefined, user));
  assert.deepEqual(await erase('u-b'), { erased: 0 });
  assert.equal((await call('DELETE', '/letters', undefined, null)).status, 401);
  assert.deepEqual(await erase(), { erased: 1 });
  assert.equal(await leftover(), 0);
  state.enabled = false;
  assert.equal((await call('DELETE', '/letters')).status, 503);
});

test('не больше трёх ящиков; пароль подключённого меняется и на пределе', async (t) => {
  const { call, connect } = await setup(t);
  for (let i = 0; i < MAIL_ACCOUNTS_MAX; i += 1) {
    assert.equal((await connect(`box${i}@gmail.com`)).status, 201);
  }
  const extra = await connect('extra@gmail.com');
  assert.equal(extra.status, 409);
  assert.equal(await codeOf(extra), 'too_many_accounts');
  assert.equal((await connect('box0@gmail.com')).status, 201);
  const { accounts } = await readJson<{ accounts: View[] }>(await call('GET'));
  assert.equal(accounts.length, MAIL_ACCOUNTS_MAX);
});

test('подбор пароля: предел на владельца и на ящик, даже с разных аккаунтов', async (t) => {
  const { state, logins, connect } = await setup(t);
  state.failure = AUTH_CODE;
  for (let i = 0; i < CONNECTS_PER_USER; i += 1) await connect(`a${i}@gmail.com`);
  const limited = await connect('b@gmail.com');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  for (let i = 0; i < CONNECTS_PER_ADDRESS; i += 1) await connect('target@gmail.com', `u-${i}`);
  const before = logins.length;
  assert.equal((await connect('Target@gmail.com', 'u-fresh')).status, 429);
  assert.equal(logins.length, before, 'почту больше не спрашиваем');
});

test('утренняя сводка: час, пояс браузера, выключение; неверный час — отказ', async (t) => {
  const { state, call, connect } = await setup(t);
  await connect('owner@gmail.com', 'u-a', { timeZone: 'Asia/Almaty' });
  const card = await readJson<{ digest: unknown }>(await call('GET'));
  assert.deepEqual(card.digest, { hour: 8, timeZone: 'Asia/Almaty', telegram: true });
  const saved = await call('PUT', '/digest', { hour: 7, timeZone: 'Asia/Tokyo' });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { hour: 7, timeZone: 'Asia/Tokyo', telegram: true });
  for (const body of [{}, { hour: 4 }, { hour: 13 }, { hour: 7.5 }, { hour: '7' }]) {
    assert.equal((await call('PUT', '/digest', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(state.hour, 7);
  assert.equal((await call('PUT', '/digest', { hour: null })).status, 200);
  assert.equal(state.hour, null);
});

test('как пишет владелец: сохранить, увидеть, стереть; чужое не видно; лишнее — отказ', async (t) => {
  const { call } = await setup(t);
  type Style = { note: string; samples: string[] };
  const read = async (user = 'u-a') =>
    (await readJson<{ style: Style }>(await call('GET', '', undefined, user))).style;
  assert.deepEqual(await read(), { note: '', samples: [] });
  const saved = await call('PUT', '/style', {
    note: '  На «вы», коротко ',
    samples: ['Добрый день!\nВсё готово.\n> цитата клиента', '  '],
  });
  assert.equal(saved.status, 200);
  const style = { note: 'На «вы», коротко', samples: ['Добрый день!\nВсё готово.'] };
  assert.deepEqual(await saved.json(), style);
  assert.deepEqual(await read(), style);
  assert.deepEqual(await read('u-b'), { note: '', samples: [] });
  for (const body of [
    {},
    { note: 'я'.repeat(501), samples: [] },
    { note: '', samples: ['я'.repeat(1501)] },
    { note: '', samples: Array(6).fill('Пример') },
    { note: '', samples: [], extra: 1 },
  ]) {
    assert.equal((await call('PUT', '/style', body)).status, 400);
  }
  assert.deepEqual(await read(), style);
  assert.equal((await call('PUT', '/style', { note: '', samples: [' '] })).status, 200);
  assert.deepEqual(await read(), { note: '', samples: [] });
});

test('закрыто — 503; на сервере: без входа — 401, вне пилота — 503, пилоту — карточка', async (t) => {
  const { state, call } = await setup(t);
  state.enabled = false;
  assert.equal(await codeOf(await call('GET')), 'feature_unavailable');

  const server = await startTestServer();
  t.after(async () => {
    delete process.env.MAIL_INBOX_ENABLED;
    setMailInboxPilotForTests(null);
    await server.close();
  });
  process.env.MAIL_INBOX_ENABLED = 'on';
  const url = `${server.baseUrl}/api/mail-accounts`;
  assert.equal((await fetch(url)).status, 401);
  const session = await readJson<AuthSession>(
    await signupAndVerify(server.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `mail-${Date.now()}@example.com`,
        password: 'password123',
        name: 'Почта',
      }),
    }),
  );
  const get = () => fetch(url, { headers: { Authorization: `Bearer ${session.token}` } });
  assert.equal((await get()).status, 503);
  setMailInboxPilotForTests([session.user.id]);
  const card = await get();
  assert.equal(card.status, 200);
  const body = await readJson<{ accounts: View[]; digest: unknown }>(card);
  assert.deepEqual(body.accounts, []);
  assert.deepEqual(body.digest, { hour: 8, timeZone: 'Europe/Moscow', telegram: false });
  // Настоящие хранилища: час и пояс сохраняются, «не присылать» — не то же, что «не выбрано».
  const put = (value: unknown) =>
    fetch(`${url}/digest`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
  assert.equal((await put({ hour: null, timeZone: 'Asia/Almaty' })).status, 200);
  assert.deepEqual((await readJson<{ digest: unknown }>(await get())).digest, {
    hour: null,
    timeZone: 'Asia/Almaty',
    telegram: false,
  });
  await put({ hour: 9, timeZone: 'нет такого' });
  assert.deepEqual((await readJson<{ digest: unknown }>(await get())).digest, {
    hour: 9,
    timeZone: 'Asia/Almaty',
    telegram: false,
  });
});
