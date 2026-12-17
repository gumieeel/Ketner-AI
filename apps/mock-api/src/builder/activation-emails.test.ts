/**
 * Письма активации (очередь J): окна шагов, не больше 3 писем, только после включения, запустил —
 * писем нет, отписка по подписанной ссылке, экранирование, без картинок. Без сети и почты.
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import { config } from '../config.js';
import { createAdminRouter } from '../routes/admin.js';
import { createEmailRouter } from '../routes/email.js';
import type { MailMessage } from '../services/mailer.js';
import { DocStore } from '../store/doc-store.js';
import type { User } from '../types.js';
import {
  ActivationSwitch,
  activationLetter,
  activationStepAt,
  sendActivationEmails,
  unsubscribeLinks,
  unsubscribeToken,
  verifyUnsubscribeToken,
  type ActivationDeps,
  type ActivationSettings,
} from './activation-emails.js';
import type { Solution, SolutionVersion } from './types.js';

const HOUR = 60 * 60_000;
const SECRET = 'test-secret';
const ENABLED_AT = Date.UTC(2026, 11, 10, 0, 0, 0);

function user(id: string, createdAt: number, extra: Partial<User> = {}): User {
  return {
    id,
    email: `${id}@example.com`,
    name: id,
    plan: 'free',
    createdAt: new Date(createdAt).toISOString(),
    ...extra,
  };
}

function solution(id: string, ownerId: string, activeVersion: number | null): Solution {
  return {
    id,
    ownerId,
    name: `Агент ${id}`,
    activeVersion,
    currentVersion: 1,
    createdAt: new Date(ENABLED_AT + HOUR).toISOString(),
  } as unknown as Solution;
}

function harness(
  users: User[],
  options: {
    solutions?: Solution[];
    optedOut?: string[];
    enabled?: boolean;
    failOnce?: boolean;
    /** Язык настроек агента по id; `'throw'` — версию не прочитать. */
    languages?: Record<string, 'ru' | 'en' | 'throw'>;
  } = {},
) {
  const sent: MailMessage[] = [];
  let now = ENABLED_AT;
  let fail = options.failOnce ?? false;
  const claims = new MemoryCounterStore();
  const deps: ActivationDeps = {
    users: { list: () => users },
    solutions: () => ({
      listSolutions: async (ownerId: string) =>
        (options.solutions ?? []).filter((item) => item.ownerId === ownerId),
      getVersion: async (_ownerId: string, solutionId: string, number: number) => {
        const language = options.languages?.[solutionId] ?? 'ru';
        if (language === 'throw') throw new Error('db down');
        return { solutionId, number, config: { language } } as unknown as SolutionVersion;
      },
    }),
    claims: () => claims,
    settings: () => ({
      enabled: options.enabled ?? true,
      enabledAt: new Date(ENABLED_AT).toISOString(),
    }),
    optedOut: (userId) => (options.optedOut ?? []).includes(userId),
    isAdmin: (item) => item.isAdmin === true,
    mailer: {
      kind: 'smtp',
      send: async (message) => {
        if (fail) {
          fail = false;
          throw Object.assign(new Error('smtp down'), { code: 'ECONNREFUSED' });
        }
        sent.push(message);
      },
    },
    siteUrl: () => 'https://ketner.org/',
    unsubscribeSecret: SECRET,
    now: () => now,
    log: () => undefined,
  };
  return {
    sent,
    run: () => sendActivationEmails(deps),
    at: (hoursAfterEnable: number) => {
      now = ENABLED_AT + hoursAfterEnable * HOUR;
    },
  };
}

test('окна шагов: день 0 — 1–24 ч, день 1 — 24–72 ч, день 3 — 72–120 ч; вне окон — ничего', () => {
  const created = new Date(ENABLED_AT).toISOString();
  const at = (hours: number) => activationStepAt(created, ENABLED_AT + hours * HOUR);
  assert.equal(at(0.5), null);
  assert.equal(at(1), 'day0');
  assert.equal(at(23.9), 'day0');
  assert.equal(at(24), 'day1');
  assert.equal(at(71), 'day1');
  assert.equal(at(72), 'day3');
  assert.equal(at(119), 'day3');
  assert.equal(at(120), null);
  assert.equal(activationStepAt('не дата', ENABLED_AT), null);
});

test('без агента: три письма за 5 дней, по одному на шаг, со ссылкой на заготовки и отпиской', async () => {
  const h = harness([user('u1', ENABLED_AT)]);
  for (const hours of [0.5, 2, 3, 30, 31, 80, 100, 130, 200]) {
    h.at(hours);
    await h.run();
  }
  assert.equal(h.sent.length, 3, 'не больше 3 писем');
  assert.deepEqual(
    h.sent.map((m) => m.subject),
    [
      'Первый агент — за 10 минут',
      'Агент из заготовки: что внутри',
      'Последнее письмо о запуске агента',
    ],
  );
  for (const message of h.sent) {
    assert.equal(message.to, 'u1@example.com');
    assert.match(message.text, /https:\/\/ketner\.org\/solutions\/new/);
    const links = unsubscribeLinks('https://ketner.org', SECRET, 'u1');
    assert.ok(message.text.includes(links.page));
    assert.equal(message.headers?.['List-Unsubscribe'], `<${links.oneClick}>`);
    assert.equal(message.headers?.['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    // Без пикселей и переадресаций: ни картинок, ни чужих адресов.
    assert.doesNotMatch(message.html, /<img|tracking|utm_/i);
    for (const href of message.html.matchAll(/href="([^"]+)"/g)) {
      assert.match(href[1]!, /^https:\/\/ketner\.org\//);
    }
  }
});

test('агент создан, но не включён — ссылка на включение этого агента; включил — писем больше нет', async () => {
  const solutions = [solution('s1', 'u1', null)];
  const h = harness([user('u1', ENABLED_AT)], { solutions });
  h.at(2);
  await h.run();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.subject, 'Ваш агент почти готов');
  assert.match(
    h.sent[0]!.text,
    /Включить агента «Агент s1»: https:\/\/ketner\.org\/solutions\/s1\/launch/,
  );
  solutions[0] = solution('s1', 'u1', 1);
  h.at(30);
  await h.run();
  assert.equal(h.sent.length, 1, 'запустил — шаг день 1 не уходит');
});

test('кому не пишем: созданные до включения, отписавшиеся, администраторы, без почты; выключено — никому', async () => {
  const users = [
    user('old', ENABLED_AT - HOUR),
    user('opted', ENABLED_AT),
    user('adm', ENABLED_AT, { isAdmin: true }),
    user('tg', ENABLED_AT, { email: 'tg-1@telegram.invalid' }),
    user('ok', ENABLED_AT),
  ];
  const h = harness(users, { optedOut: ['opted'] });
  h.at(2);
  await h.run();
  assert.deepEqual(
    h.sent.map((m) => m.to),
    ['ok@example.com'],
  );
  const off = harness([user('ok', ENABLED_AT)], { enabled: false });
  off.at(2);
  assert.equal(await off.run(), null);
  assert.equal(off.sent.length, 0);
});

test('не ушло — отметка снята, следующий обход отправляет; отправленное не повторяется', async () => {
  const h = harness([user('u1', ENABLED_AT)], { failOnce: true });
  h.at(2);
  assert.deepEqual(await h.run(), { sent: 0, skipped: 0, failed: 1 });
  h.at(3);
  assert.deepEqual(await h.run(), { sent: 1, skipped: 0, failed: 0 });
  h.at(4);
  await h.run();
  assert.equal(h.sent.length, 1);
});

test('письмо: имя и название агента экранированы в HTML, в одну строку', () => {
  const letter = activationLetter({
    step: 'day0',
    userName: '<script>alert(1)</script>\nИван',
    solution: { id: 's"1', name: '<a href="x">Салон</a>' },
    site: 'https://ketner.org',
    unsubscribe: 'https://ketner.org/unsubscribe?u=u1&t=abc',
  });
  assert.doesNotMatch(letter.html, /<script|<a href="x">/);
  assert.match(letter.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; Иван/);
  assert.match(letter.html, /&lt;a href=&quot;x&quot;&gt;Салон&lt;\/a&gt;/);
  assert.match(letter.text, /solutions\/s%221\/launch/);
  assert.match(letter.html, /<a href="https:\/\/ketner\.org\/unsubscribe\?u=u1&amp;t=abc">/);
});

test('язык письма — язык последнего агента: en — английское письмо; ru, нет агента, сбой — русское', async () => {
  const users = [
    user('en1', ENABLED_AT),
    user('ru1', ENABLED_AT),
    user('none', ENABLED_AT),
    user('err', ENABLED_AT),
  ];
  const h = harness(users, {
    solutions: [
      solution('s-en', 'en1', null),
      solution('s-ru', 'ru1', null),
      solution('s-err', 'err', null),
    ],
    languages: { 's-en': 'en', 's-ru': 'ru', 's-err': 'throw' },
  });
  h.at(2);
  assert.deepEqual(await h.run(), { sent: 4, skipped: 0, failed: 0 });
  const to = (id: string) => h.sent.find((item) => item.to === `${id}@example.com`)!;
  assert.equal(to('en1').subject, 'Your agent is almost ready');
  assert.match(to('en1').text, /^Hello, en1!/);
  assert.match(
    to('en1').text,
    /Switch on the agent “Агент s-en”: https:\/\/ketner\.org\/solutions\/s-en\/launch/,
  );
  assert.match(to('en1').text, /Stop sending these: https:\/\/ketner\.org\/unsubscribe\?u=en1&t=/);
  for (const id of ['ru1', 'none', 'err']) assert.match(to(id).text, /^Здравствуйте, /, id);
  assert.equal(to('ru1').subject, 'Ваш агент почти готов');
  assert.equal(to('none').subject, 'Первый агент — за 10 минут');
});

test('английское письмо: все три шага, без русского текста, экранирование то же', () => {
  const site = 'https://ketner.org';
  const unsubscribe = 'https://ketner.org/unsubscribe?u=u1&t=abc';
  for (const step of ['day0', 'day1', 'day3'] as const) {
    for (const solution of [null, { id: 's1', name: 'Salon' }]) {
      const letter = activationLetter({
        step,
        solution,
        site,
        unsubscribe,
        language: 'en',
        userName: 'Ann',
      });
      assert.doesNotMatch(
        letter.subject + letter.text,
        /[а-яё]/i,
        `${step} ${solution?.id ?? 'none'}`,
      );
      assert.match(letter.text, /Stop sending these: https:\/\/ketner\.org\/unsubscribe/);
      assert.equal(
        (letter.text.match(/https:\/\//g) ?? []).length,
        2,
        'одна ссылка действия и отписка',
      );
    }
  }
  const letter = activationLetter({
    step: 'day1',
    userName: '<b>Ann</b>',
    solution: { id: 's1', name: '<img src=x onerror=alert(1)>' },
    site,
    unsubscribe,
    language: 'en',
  });
  assert.doesNotMatch(letter.html, /<b>|<img/);
  assert.match(letter.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(letter.subject, /^The agent “<img src=x onerror=alert\(1\)>” is waiting/);
});

test('подпись ссылки отписки: своя — да; чужой id, изменённая подпись, мусор — нет', () => {
  const token = unsubscribeToken(SECRET, 'u1');
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.equal(verifyUnsubscribeToken(SECRET, 'u1', token), true);
  assert.equal(verifyUnsubscribeToken(SECRET, 'u2', token), false);
  assert.equal(verifyUnsubscribeToken('other', 'u1', token), false);
  assert.equal(
    verifyUnsubscribeToken(
      SECRET,
      'u1',
      token.replace(/.$/, (c) => (c === '0' ? '1' : '0')),
    ),
    false,
  );
  assert.equal(verifyUnsubscribeToken(SECRET, 'u1', 'zz'), false);
  assert.equal(verifyUnsubscribeToken(SECRET, '', token), false);
});

async function serve(app: express.Express) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('отписка по ссылке: только POST с верной подписью; одним нажатием почтовой программы — тоже', async (t) => {
  const opted: string[] = [];
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(
    '/api',
    createEmailRouter({
      secret: SECRET,
      users: { findById: (id) => (id === 'u1' ? { id } : undefined) },
      optOut: (userId) => void opted.push(userId),
    }),
  );
  const server = await serve(app);
  t.after(() => server.close());
  const token = unsubscribeToken(SECRET, 'u1');

  assert.equal((await fetch(`${server.base}/api/email/unsubscribe?u=u1&t=${token}`)).status, 404);
  assert.equal(opted.length, 0, 'GET (сканер почты) не отписывает');

  const bad = await fetch(`${server.base}/api/email/unsubscribe?u=u1&t=${'0'.repeat(32)}`, {
    method: 'POST',
  });
  assert.equal(bad.status, 400);

  // RFC 8058: почтовая программа шлёт POST на адрес из заголовка с телом формы.
  const oneClick = await fetch(`${server.base}/api/email/unsubscribe?u=u1&t=${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'List-Unsubscribe=One-Click',
  });
  assert.equal(oneClick.status, 200);
  // Страница сайта шлёт JSON.
  const page = await fetch(`${server.base}/api/email/unsubscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ u: 'u1', t: token }),
  });
  assert.equal(page.status, 200);
  assert.deepEqual(opted, ['u1', 'u1']);

  // Удалённый аккаунт: подпись верна, писать некуда — тот же ответ.
  const gone = await fetch(`${server.base}/api/email/unsubscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ u: 'gone', t: unsubscribeToken(SECRET, 'gone') }),
  });
  assert.equal(gone.status, 200);
  assert.deepEqual(opted, ['u1', 'u1']);
});

test('выключатель в /admin: только администратору; включение ставит дату, повторное — не сдвигает', async (t) => {
  let now = new Date(ENABLED_AT);
  const activation = new ActivationSwitch(
    new DocStore<ActivationSettings>(
      'activation_emails',
      join(mkdtempSync(join(tmpdir(), 'ketner-activation-')), 'a.json'),
    ),
    () => now,
  );
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter({ activation }));
  const server = await serve(app);
  t.after(() => server.close());
  const url = `${server.base}/api/admin/activation-emails`;
  const admin = { 'x-admin-key': config.adminApiKey, 'Content-Type': 'application/json' };

  assert.equal((await fetch(url)).status, 403);
  assert.deepEqual(await (await fetch(url, { headers: admin })).json(), {
    enabled: false,
    enabledAt: null,
  });
  const put = (enabled: unknown) =>
    fetch(url, { method: 'PUT', headers: admin, body: JSON.stringify({ enabled }) });
  assert.equal((await put('yes')).status, 400);
  assert.deepEqual(await (await put(true)).json(), {
    enabled: true,
    enabledAt: new Date(ENABLED_AT).toISOString(),
  });
  now = new Date(ENABLED_AT + HOUR);
  const again = (await (await put(true)).json()) as { enabledAt: string };
  assert.equal(again.enabledAt, new Date(ENABLED_AT).toISOString());
  assert.deepEqual(await (await put(false)).json(), { enabled: false, enabledAt: null });
  assert.equal(activation.get().setBy, 'admin-key');
});
