import assert from 'node:assert/strict';
import test from 'node:test';
import { MIGRATIONS } from '../db/migration-list.js';
import { runMigrations } from '../db/migrate.js';
import { PostgresBookingStore } from '../builder/worker/store.js';
import { createFakeAltegio, FAKE_ALTEGIO } from '../testing/fake-altegio.js';
import { openTestSql } from '../testing/sql.js';
import { createAltegioClient } from './altegio.js';
import { createRequestQueue } from './queue.js';
import { BookingConnectionStore } from './store.js';
import { VisitStore } from './visit-store.js';
import { createVisits, UNFINISHED_AFTER_MS } from './visits.js';

/**
 * Запись, перенос и отмена в Altegio (docs/ONLINE_BOOKING.md, 3) на Postgres и поддельном Altegio.
 * Главное: клиента не записывают дважды, а «записала» и «отменила» говорят только о сделанном.
 */

const SECRET = 'booking-visits-test-secret-32-chars!';
const NOW = Date.parse('2027-01-15T09:00:00+05:00');
const ELEVEN = '2027-01-16T11:00:00+05:00';
const TWO = '2027-01-16T14:00:00+05:00';

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  await query(`INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
    VALUES ('sol-a', 'u-a', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`);
  for (const letter of ['a', 'b', 'c']) {
    await query(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
       VALUES ($1, 'sol-a', 'u-a', $2)`,
      [`conv-${letter}`, `v_visitor00000${letter}`],
    );
  }
  const transaction: ConstructorParameters<typeof VisitStore>[1] = (run) => sql.db.transaction(run);
  const connections = new BookingConnectionStore(sql.runner, transaction, SECRET);
  const { key, locationId, formId } = FAKE_ALTEGIO;
  const connect = (form: number = formId) =>
    connections.connect('u-a', 'sol-a', { key, locationId, formId: form });
  await connect();
  const fake = createFakeAltegio();
  const clock = { now: NOW };
  const store = new VisitStore(sql.runner, transaction, SECRET);
  const visits = createVisits({
    client: createAltegioClient({
      queue: createRequestQueue({ sleep: async () => {}, perSecond: 1_000 }),
      fetchImpl: fake.fetchImpl,
    }),
    connections,
    store,
    now: () => clock.now,
  });
  const book = (
    letter = 'a',
    visit: Partial<Parameters<typeof visits.book>[1]> = {},
    rules: Partial<Parameters<typeof visits.book>[2]> = {},
  ) =>
    visits.book(
      {
        userId: 'u-a',
        solutionId: 'sol-a',
        conversationId: `conv-${letter}`,
        visitorId: `v_visitor00000${letter}`,
        channel: 'web',
        serviceName: 'Стрижка',
        customerName: 'Анна',
      },
      {
        serviceId: FAKE_ALTEGIO.haircut,
        staff: { id: FAKE_ALTEGIO.mia, name: 'Мия' },
        datetime: ELEVEN,
        seconds: 3_600,
        phone: '+77010000000',
        ...visit,
      },
      {
        now: clock.now,
        dayStart: 0,
        perCustomerActive: 2,
        autoPerDay: 20,
        reminders: null,
        ...rules,
      },
    );
  const booked = async (letter = 'a', visit = {}) => {
    const result = await book(letter, visit);
    assert.equal(result.status, 'ok');
    return (result as Extract<typeof result, { status: 'ok' }>).booking;
  };
  /** Что в базе: статус записи, состояние пары, начатое действие. */
  const rows = async () =>
    (
      await query<{ row: string }>(
        `SELECT concat_ws(' ', b.status, x.state, x.pending_op, x.last_error_code) AS row
           FROM agent_bookings b JOIN booking_external x ON x.booking_id = b.id
          ORDER BY b.created_at, b.starts_at`,
      )
    ).map(({ row }) => row);
  const posts = () => fake.requests.filter(({ path }) => path.includes('/book_record/')).length;
  return {
    ...sql,
    query,
    fake,
    clock,
    connections,
    connect,
    store,
    visits,
    book,
    booked,
    rows,
    posts,
  };
}
const code = (result: { status: string; code?: string }) => result.code ?? result.status;

test('записать, перенести, отменить: Altegio и «Записи» совпадают', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { fake, visits, booked, rows, store } = env;
  const booking = await booked();
  assert.deepEqual(
    [booking.status, booking.confirmedBy, booking.calendarSynced, booking.endsAt],
    ['confirmed', 'auto', true, new Date(Date.parse(ELEVEN) + 3_600_000).toISOString()],
  );
  const [record] = [...fake.records.values()];
  assert.deepEqual([record!.name, record!.staffId], ['Анна', FAKE_ALTEGIO.mia]);
  const visit = await store.get('sol-a', booking.id);
  assert.deepEqual(visit?.record, { recordId: record!.id, code: record!.hash });
  assert.equal(await store.get('sol-b', booking.id), null);
  const [stored] = await env.query<{ record_code_enc: string }>(
    'SELECT record_code_enc FROM booking_external',
  );
  assert.ok(!stored!.record_code_enc.includes(record!.hash), 'код записи — только шифром');

  const moved = await visits.move('sol-a', booking.id, TWO, null);
  assert.equal(moved.status, 'ok');
  const next = (moved as { booking: typeof booking }).booking;
  assert.equal(next.rescheduledFrom, booking.id);
  assert.equal(record!.datetime, '2027-01-16T14:00:00');
  assert.deepEqual(await rows(), ['rescheduled moved', 'confirmed created']);
  assert.equal((await store.get('sol-a', next.id))?.staffName, 'Мия');
  // По прежней строке уже ничего не сделать.
  assert.equal(code(await visits.cancel('sol-a', booking.id)), 'not_changeable');

  assert.equal((await visits.cancel('sol-a', next.id)).status, 'ok');
  assert.equal(fake.records.size, 0);
  assert.deepEqual(await rows(), ['rescheduled moved', 'cancelled cancelled']);
  assert.equal(code(await visits.cancel('sol-a', next.id)), 'not_changeable');
  // Обход копий в Google эти записи не берёт.
  const bookings = new PostgresBookingStore(env.runner, (run) => env.db.transaction(run));
  assert.deepEqual(await bookings.unsynced(10), []);
});

test('ответ о записи потерян: второй записи нет, решает человек', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { fake, book, rows, posts } = env;
  // Обрывается именно запрос на запись, а не проверка времени перед ним.
  fake.onChange = 'lose_answer';
  assert.equal((await book()).status, 'unclear');
  assert.equal(fake.records.size, 1, 'в Altegio запись есть');
  assert.deepEqual(await rows(), ['awaiting_owner unknown unclear']);
  assert.equal(posts(), 1);
  // Клиент просит ещё раз, даже на другое время: запрос не уходит.
  assert.equal(code(await book('a', { datetime: TWO })), 'unresolved');
  assert.equal(posts(), 1);
  // Другому клиенту это не мешает.
  assert.equal((await book('b', { datetime: TWO })).status, 'ok');
});

test('отказ Altegio: строк не остаётся, причина названа', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { fake, book, booked, rows, connections } = env;
  await booked('b');
  assert.equal(code(await book()), 'taken');
  assert.equal(code(await book('a', { staff: { id: FAKE_ALTEGIO.leo, name: 'Лео' } })), 'ok');
  assert.deepEqual(await rows(), ['confirmed created', 'confirmed created'], 'два сотрудника');

  // Отказ приходит уже на саму запись.
  fake.onChange = { status: 403, meta: { message: 'Нужен код' } };
  assert.equal(code(await book('c', { datetime: TWO })), 'code_required');
  fake.onChange = {
    status: 422,
    meta: { message: 'Позвоните нам', error_code: 'online_booking_refused' },
  };
  const refusal = await book('c', { datetime: TWO });
  assert.deepEqual(refusal, {
    status: 'refused',
    code: 'refused',
    customerMessage: 'Позвоните нам',
  });
  assert.equal((await rows()).length, 2);

  fake.key = 'ag_bk_pub_reissued';
  assert.equal(code(await book('c', { datetime: TWO })), 'unauthorized');
  assert.equal((await connections.activeOf('u-a', 'sol-a'))?.status, 'reconnect_required');
  assert.equal(code(await book('c', { datetime: TWO })), 'disconnected');
});

test('пределы: записей у клиента и автозаписей в день', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { book, booked, fake } = env;
  await booked();
  assert.equal(
    code(await book('a', { datetime: TWO }, { perCustomerActive: 1 })),
    'customer_limit',
  );
  assert.equal(code(await book('b', { datetime: TWO }, { autoPerDay: 1 })), 'daily_cap');
  assert.equal(fake.records.size, 1);
  // Два запроса одного клиента разом: пока первый не выяснен, второй не уходит.
  const both = await Promise.all([
    book('b', { datetime: TWO }),
    book('b', { datetime: '2027-01-18T10:00:00+05:00' }),
  ]);
  assert.ok(both.every((result) => ['ok', 'unresolved'].includes(code(result))));
  assert.equal(fake.records.size, 1 + both.filter(({ status }) => status === 'ok').length);
});

test('перенос и отмена: обрыв выясняется чтением, чужое изменение не выдаётся за своё', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { fake, visits, booked, rows, clock } = env;
  const first = await booked();
  const [record] = [...fake.records.values()];

  // Перенос выполнен, ответ потерян: запись читается, время сходится.
  fake.onChange = 'lose_answer';
  const moved = await visits.move('sol-a', first.id, TWO, null);
  assert.equal(moved.status, 'ok');
  const second = (moved as { booking: typeof first }).booking;

  // Связи нет вовсе: перенос не выполнен, но сразу этого не знаем.
  fake.onChange = 'drop';
  assert.equal((await visits.move('sol-a', second.id, ELEVEN, null)).status, 'unclear');
  assert.deepEqual((await rows()).at(-1), 'confirmed created move unclear');
  assert.equal(code(await visits.cancel('sol-a', second.id)), 'not_changeable');
  const age = async () =>
    env.query(`UPDATE booking_external SET updated_at = $1::timestamptz`, [
      new Date(clock.now - UNFINISHED_AFTER_MS - 1).toISOString(),
    ]);
  await age();
  assert.deepEqual(
    (await visits.sweep(async () => null)).map(({ kind }) => kind),
    ['unchanged'],
  );
  assert.deepEqual((await rows()).at(-1), 'confirmed created unclear');

  // Пока ответа нет, администратор передвинул запись: клиенту не говорим, что это его перенос.
  fake.onChange = 'drop';
  record!.datetime = '2027-01-18T10:00:00';
  const other = await visits.move('sol-a', second.id, ELEVEN, null);
  assert.equal(other.status, 'unclear');
  const [latest] = await env.query<{ id: string; starts_at: Date }>(
    `SELECT id, starts_at FROM agent_bookings WHERE status = 'confirmed'`,
  );
  assert.equal(
    new Date(latest!.starts_at).toISOString(),
    '2027-01-18T05:00:00.000Z',
    'в «Записях» — время из журнала',
  );

  // Отмена выполнена, ответ потерян: записи больше нет.
  fake.onChange = 'lose_answer';
  assert.equal((await visits.cancel('sol-a', latest!.id)).status, 'ok');
  assert.equal(fake.records.size, 0);
  assert.equal((await rows()).at(-1), 'cancelled cancelled');
});

test('запись убрал администратор, запрещено менять, другая форма: «отменила» не говорим', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { fake, visits, booked, rows, connect } = env;
  const booking = await booked();
  fake.allowChanges = false;
  assert.equal(code(await visits.cancel('sol-a', booking.id)), 'not_allowed');
  assert.equal(code(await visits.move('sol-a', booking.id, TWO, null)), 'not_allowed');
  fake.allowChanges = true;
  assert.equal(
    code(await visits.move('sol-a', booking.id, '2027-01-16T12:00:00+05:00', null)),
    'taken',
  );
  assert.deepEqual(await rows(), ['confirmed created taken']);
  await connect(777);
  assert.equal(code(await visits.cancel('sol-a', booking.id)), 'disconnected');
  assert.equal(fake.records.size, 1);
  // Снова та же форма, что при записи.
  await env.query(
    `UPDATE booking_external SET connection_id = (SELECT id FROM booking_connections
       WHERE status = 'connected')`,
  );
  fake.records.clear();
  assert.equal(code(await visits.cancel('sol-a', booking.id)), 'gone');
  assert.deepEqual(await rows(), ['confirmed created taken']);
});

test('процесс умер посреди запроса: обход находит след и не повторяет запись', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { store, visits, clock, rows, fake, connections } = env;
  const link = await connections.activeOf('u-a', 'sol-a');
  const begun = await store.begin(
    {
      userId: 'u-a',
      solutionId: 'sol-a',
      conversationId: 'conv-a',
      visitorId: 'v_visitor00000a',
      channel: 'web',
      serviceKey: '3412',
      serviceName: 'Стрижка',
      startsAt: Date.parse(ELEVEN),
      endsAt: Date.parse(TWO),
      customerName: 'Анна',
      customerContact: '+77010000000',
    },
    link!.id,
    { now: NOW, dayStart: NOW, perCustomerActive: 2, autoPerDay: 20 },
  );
  assert.ok(begun.ok);
  clock.now = Date.now();
  assert.deepEqual(await visits.sweep(async () => null), [], 'свежий запрос ещё идёт');
  clock.now += UNFINISHED_AFTER_MS + 60_000;
  assert.deepEqual(
    (await visits.sweep(async () => null)).map(({ kind, booking }) => [kind, booking.id]),
    [['create_unknown', begun.ok && begun.booking.id]],
  );
  assert.deepEqual(await rows(), ['awaiting_owner unknown interrupted']);
  assert.deepEqual(await visits.sweep(async () => null), [], 'об одном и том же — один раз');
  assert.equal(fake.requests.length, 0);
});
