import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { createAltegioClient } from '../booking-systems/altegio.js';
import { createRequestQueue } from '../booking-systems/queue.js';
import { BookingConnectionStore } from '../booking-systems/store.js';
import { bookingSystemsEnabledFor, bookingSystemsMode } from '../booking-systems/switch.js';
import type { Solution } from '../builder/types.js';
import type { AgentWorkerAccess } from '../builder/worker/worker-switch.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { errorHandler } from '../middleware/errors.js';
import { createFakeAltegio, FAKE_ALTEGIO } from '../testing/fake-altegio.js';
import { openTestSql } from '../testing/sql.js';
import { CONNECTS_PER_USER, createBookingSystemsRouter } from './booking-systems.js';

/** Подключение Altegio (docs/ONLINE_BOOKING.md, 2) через маршруты и Postgres; Altegio — подделка. */

const SECRET = 'booking-systems-test-secret-32-chars';
const good = { key: FAKE_ALTEGIO.key as string, form: FAKE_ALTEGIO.link as string };

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const letter of ['a', 'b']) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
      [`sol-${letter}`, `u-${letter}`],
    );
  }
  const store = new BookingConnectionStore(sql.runner, (run) => sql.db.transaction(run), SECRET);
  const fake = createFakeAltegio();
  const state = { access: 'open' as AgentWorkerAccess };
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    '/api',
    createBookingSystemsRouter({
      store: () => store,
      solutions: () => ({
        getSolution: async (userId, id) =>
          id === `sol-${userId.slice(2)}` ? ({ id, type: 'customer_bot' } as Solution) : null,
      }),
      client: createAltegioClient({
        queue: createRequestQueue({ sleep: async () => {}, perSecond: 1_000 }),
        fetchImpl: fake.fetchImpl,
      }),
      access: () => state.access,
    }),
  );
  app.use(errorHandler);
  const server = app.listen(0);
  t.after(() => server.close());
  const call = async (method: string, body?: unknown, user: string | null = 'u-a') => {
    const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${origin}/api/solutions/sol-a/booking-system`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.ok(!text.includes('ag_bk_pub_test'), 'ключ не возвращается');
    const data = JSON.parse(text);
    return { status: response.status, body: data, code: data.error?.code as string | undefined };
  };
  return { sql, store, fake, state, call };
}

test('подключить, заменить ключ, отключить; ключ в базе — только шифром', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { sql, store, fake, call } = env;
  assert.equal((await call('GET')).body.connected, false);

  const connected = await call('POST', good);
  assert.equal(connected.status, 201);
  assert.deepEqual(connected.body, {
    available: true,
    connected: true,
    system: 'altegio',
    status: 'connected',
    formId: 123,
    lastErrorCode: null,
    services: 1,
    staff: 2,
    phoneConfirmation: false,
  });
  const rows = async () =>
    (
      await sql.runner.query<{ id: string; status: string; key_enc: string | null }>(
        'SELECT id, status, key_enc FROM booking_connections ORDER BY created_at, id',
        [],
      )
    ).map((row) => ({ ...row }));
  const [first] = await rows();
  assert.match(first!.key_enc!, /^v1\./);
  assert.ok(!first!.key_enc!.includes('test_key'));
  const found = await store.accessOf('u-a', 'sol-a');
  assert.deepEqual(found?.access, { key: good.key, locationId: 760920, formId: 123 });
  assert.equal(await store.accessOf('u-b', 'sol-a'), null, 'чужому ключ не отдаётся');

  // Ключ перевыпустили: прежний не принимается, нужен новый. Строка та же.
  const { connection, access } = found!;
  await store.noted(connection, access.key, 'unavailable');
  assert.equal((await call('GET')).body.status, 'connected');
  await store.noted(connection, access.key, 'unauthorized');
  const broken = (await call('GET')).body;
  assert.deepEqual([broken.status, broken.lastErrorCode], ['reconnect_required', 'unauthorized']);
  assert.equal(await store.accessOf('u-a', 'sol-a'), null);
  fake.key = 'ag_bk_pub_test_key_2';
  assert.equal((await call('POST', { ...good, key: fake.key })).status, 201);
  assert.deepEqual(
    (await rows()).map(({ id, status }) => [id, status]),
    [[first!.id, 'connected']],
  );
  // Запоздалый сбой прежнего ключа новый не портит.
  await store.noted(connection, access.key, 'unauthorized');
  assert.equal((await call('GET')).body.status, 'connected');

  // Другая форма — новая строка: у прежних записей остаётся их филиал.
  await store.connect('u-a', 'sol-a', { key: good.key, locationId: 5, formId: 7 });
  assert.deepEqual((await rows()).map(({ status, key_enc }) => [status, key_enc !== null]).sort(), [
    ['connected', true],
    ['disconnected', false],
  ]);
  assert.equal(
    await store.connect('u-b', 'sol-a', { key: good.key, locationId: 5, formId: 7 }),
    null,
  );

  assert.equal((await call('DELETE')).body.connected, false);
  assert.ok((await rows()).every((row) => row.status === 'disconnected' && !row.key_enc));
});

test('одновременные подключения: действующее одно', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const input = (formId: number) => ({ key: good.key, locationId: 5, formId });
  await Promise.all([1, 2, 3].map((id) => env.store.connect('u-a', 'sol-a', input(id))));
  const active = await env.sql.runner.query(
    `SELECT id FROM booking_connections WHERE status <> 'disconnected'`,
    [],
  );
  assert.equal(active.length, 1);
});

test('отказы: чужой агент, неверный ввод, ключ не подошёл, тариф, выключатель, частота', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { fake, state, call } = env;
  for (const [method, body] of [['GET'], ['POST', good], ['DELETE']] as const) {
    assert.equal((await call(method, body, null)).status, 401, method);
    assert.equal((await call(method, body, 'u-b')).status, 404, method);
  }
  assert.equal((await call('POST', { ...good, key: 'secret' })).code, 'invalid_key');
  assert.equal((await call('POST', { ...good, extra: 1 })).status, 400);
  assert.equal(
    (await call('POST', { ...good, form: 'https://n123.alteg.io.example.com' })).code,
    'invalid_form',
  );
  state.access = 'tier_required';
  assert.equal((await call('POST', good)).code, 'tier_required');
  assert.equal((await call('GET')).body.available, false);
  state.access = 'open';
  assert.equal(fake.requests.length, 0, 'до проверок Altegio не спрашиваем');

  fake.key = 'ag_bk_pub_other';
  assert.deepEqual(
    [(await call('POST', good)).code, (await call('GET')).body.connected],
    ['booking_key_rejected', false],
  );
  fake.key = good.key;
  const other = await call('POST', { ...good, form: 'n999.alteg.io' });
  assert.equal(other.code, 'booking_form_mismatch');
  fake.next = 'lost';
  assert.equal((await call('POST', good)).code, 'booking_system_unavailable');
  fake.form = { ...fake.form, group_id: 77 };
  assert.equal((await call('POST', good)).code, 'booking_form_chain');
  fake.form = { ...fake.form, group_id: 0, phone_confirmation: true };
  const services = fake.services.splice(0);
  assert.equal((await call('POST', good)).code, 'booking_no_services');
  fake.services.push(...services);
  assert.equal((await call('POST', good)).body.phoneConfirmation, true);

  // Раздел закрыли: подключить нельзя, увидеть и отключить — можно.
  state.access = 'off';
  assert.equal((await call('POST', good)).status, 503);
  assert.deepEqual(
    [(await call('GET')).body.available, (await call('GET')).body.connected],
    [false, true],
  );
  assert.equal((await call('DELETE')).status, 200);
  assert.equal((await call('GET')).status, 503);

  state.access = 'open';
  let limited = 0;
  for (let i = 0; i < CONNECTS_PER_USER; i += 1) {
    if ((await call('POST', good)).status === 429) limited += 1;
  }
  assert.ok(limited > 0);
  assert.equal((await call('GET')).status, 200);
});

test('BOOKING_SYSTEMS: по умолчанию и при опечатке — никому', () => {
  for (const value of [undefined, '', 'off', 'yes', 'ON!']) {
    assert.equal(bookingSystemsMode(value), 'off', String(value));
  }
  assert.equal(bookingSystemsMode(' Pilot '), 'pilot');
  assert.equal(bookingSystemsEnabledFor('u-a', 'off', ['u-a']), false);
  assert.equal(bookingSystemsEnabledFor('u-a', 'pilot', ['u-a']), true);
  assert.equal(bookingSystemsEnabledFor('u-b', 'pilot', ['u-a']), false);
  assert.equal(bookingSystemsEnabledFor('u-b', 'on', []), true);
});
