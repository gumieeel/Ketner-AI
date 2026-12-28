import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { createWinbackRouter } from '../routes/winback.js';
import { openTestSql } from '../testing/sql.js';
import { WinbackStore } from './winback-store.js';
import {
  pickWinbacks,
  winbackText,
  winbackWhy,
  type PastCustomer,
  type WinbackSettings,
} from './winback.js';

/** Кому из прошлых клиентов предложить вернуться и какими словами; настройка — с согласием клиентов. */

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2027-01-13T04:30:00Z');
const ZONE = 'Asia/Almaty';
const visit = (service: string | null, days: number) => ({
  booking: null,
  service,
  at: new Date(NOW - days * DAY).toISOString(),
});
const person = (
  visits: PastCustomer['visits'],
  change: Partial<PastCustomer> = {},
): PastCustomer => ({
  agentId: 'sol-a',
  visitorId: 'tg:1',
  conversationId: 'c-1',
  name: 'Марат',
  contact: null,
  contactKey: null,
  blocked: false,
  visits,
  ...change,
});
const ON: WinbackSettings = {
  enabled: true,
  days: 45,
  pairs: [{ after: 'стрижка', days: 30, offer: 'Окрашивание' }],
  consentAt: '2027-01-01T00:00:00.000Z',
};
const picked = (people: PastCustomer[], settings = ON) =>
  pickWinbacks(people, settings, NOW).map(({ reason, visit }) => [reason, visit.service]);

test('кому: давно не был, после услуги — другая; запрет и выключено — никому', () => {
  assert.deepEqual(picked([person([visit('Маникюр', 45)])]), [['back', 'Маникюр']]);
  assert.deepEqual(picked([person([visit('Маникюр', 44)])]), []);
  assert.deepEqual(picked([person([visit('Маникюр', 10), visit('Маникюр', 90)])]), []);
  assert.deepEqual(picked([person([visit('Женская  СТРИЖКА', 30)])]), [
    ['more', 'Женская  СТРИЖКА'],
  ]);
  assert.deepEqual(picked([person([visit('Стрижка', 29)])]), []);
  assert.deepEqual(
    picked([person([visit('Стрижка', 60)])]),
    [['back', 'Стрижка']],
    'срок пары прошёл',
  );
  assert.deepEqual(picked([person([visit('Окрашивание', 5), visit('Стрижка', 30)])]), []);
  assert.deepEqual(picked([person([visit('Стрижка и окрашивание', 30)])]), [], 'уже вместе');
  assert.deepEqual(picked([person([visit(null, 50)])]), [['back', null]]);

  const old = [visit('Маникюр', 50)];
  assert.deepEqual(picked([person(old, { blocked: true })]), []);
  assert.deepEqual(picked([person(old)], { ...ON, enabled: false }), []);
  assert.deepEqual(picked([person(old)], { ...ON, consentAt: null }), []);
  const phone = { contactKey: '77001112233' };
  assert.equal(
    picked([person(old, phone), person(old, phone)]).length,
    1,
    'два чата — один человек',
  );
  assert.equal(
    picked([person(old, phone), person(old, { ...phone, blocked: true })]).length,
    0,
    'просил не писать в другом чате',
  );
});

test('слова: день визита, услуга, как отказаться; без имени — просто приветствие', () => {
  const [back] = pickWinbacks([person([visit('Маникюр', 45)])], ON, NOW);
  assert.equal(
    winbackText(back!, ZONE, 'ru'),
    'Здравствуйте, Марат! Вы были у нас 29 ноября: Маникюр. Хотите прийти снова? Напишите, какой день вам удобен. Если такие сообщения не нужны, ответьте «не пишите».',
  );
  assert.equal(
    winbackWhy(back!, ZONE, NOW),
    'Давно не был: последний раз 29 ноября, 45 дней назад.',
  );
  const [more] = pickWinbacks([person([visit('Стрижка', 31)], { name: '🔥Shop' })], ON, NOW);
  assert.equal(
    winbackText(more!, ZONE, 'en'),
    'Hello! You visited us on 13 December: Стрижка. Would you like to book: Окрашивание? Tell us which day suits you. If you do not want such messages, reply “stop”.',
  );
  assert.equal(
    winbackWhy(more!, ZONE, NOW),
    'Стрижка — 13 декабря, 31 день назад. Можно предложить: Окрашивание.',
  );
});

test('настройка по HTTP: своя, с согласием при каждом включении', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new WinbackStore(sql.runner, () => NOW);
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.get('x-user');
    if (id) Object.assign(request, { user: { id } });
    next();
  });
  app.use(createWinbackRouter({ enabledFor: (id) => id !== 'u-closed', store: () => store }));
  const server = app.listen(0);
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/winback`;
  const call = async (user: string, body?: unknown) => {
    const response = await fetch(url, {
      headers: { 'x-user': user, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'PUT', body: JSON.stringify(body) }),
    });
    return [response.status, await response.json()] as [number, Record<string, unknown>];
  };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await call('u-closed'))[0], 503);
  const off = { enabled: false, days: 45, pairs: [] };
  assert.deepEqual(await call('u-a'), [200, off]);

  const on = { enabled: true, days: 60, pairs: [{ after: ' стрижка ', days: 30, offer: 'Уход' }] };
  const [status, refusal] = await call('u-a', on);
  assert.equal(status, 400);
  assert.match(JSON.stringify(refusal), /consent_required/);
  assert.deepEqual(await call('u-a'), [200, off], 'без согласия не включилось');
  const kept = { ...on, pairs: [{ after: 'стрижка', days: 30, offer: 'Уход' }] };
  assert.deepEqual(await call('u-a', { ...on, consent: true }), [200, kept]);
  assert.equal((await store.settings('u-a')).consentAt, new Date(NOW).toISOString());
  assert.deepEqual(await call('u-a', { ...on, days: 90 }), [200, { ...kept, days: 90 }]);
  assert.deepEqual(await call('u-b'), [200, off]);

  await call('u-a', { ...kept, enabled: false });
  assert.equal((await call('u-a', kept))[0], 400, 'включают снова — снова подтверждают');
  for (const bad of [
    { ...off, days: 13 },
    { ...off, days: 151 },
    { ...off, pairs: [{ after: 'x', days: 1, offer: 'Уход' }] },
    { ...off, pairs: Array(11).fill(kept.pairs[0]) },
  ]) {
    assert.equal((await call('u-a', bad))[0], 400);
  }
});
