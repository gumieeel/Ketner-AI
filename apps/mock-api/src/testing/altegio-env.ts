/**
 * Агент с подключённым Altegio (docs/ONLINE_BOOKING.md) для тестов: Postgres и поддельный Altegio.
 * Без базы тест пропускается.
 */

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createAltegioClient } from '../booking-systems/altegio.js';
import { createBookingCatalog } from '../booking-systems/catalog.js';
import { createRequestQueue } from '../booking-systems/queue.js';
import { BookingConnectionStore } from '../booking-systems/store.js';
import { VisitStore } from '../booking-systems/visit-store.js';
import { createVisits } from '../booking-systems/visits.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { createFakeAltegio, FAKE_ALTEGIO } from './fake-altegio.js';
import { openTestSql } from './sql.js';

const SECRET = 'booking-visits-test-secret-32-chars!';
export const NOW = Date.parse('2027-01-15T09:00:00+05:00');
export const ELEVEN = '2027-01-16T11:00:00+05:00';
export const TWO = '2027-01-16T14:00:00+05:00';

export async function altegioEnv(t: TestContext) {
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
  const client = createAltegioClient({
    queue: createRequestQueue({ sleep: async () => {}, perSecond: 1_000 }),
    fetchImpl: fake.fetchImpl,
  });
  /** Подключения, ключ которых перестали принимать. */
  const rejected: string[] = [];
  const deps = {
    client,
    connections,
    onRejected: ({ solutionId }: { solutionId: string }) => void rejected.push(solutionId),
    now: () => clock.now,
  };
  const visits = createVisits({ ...deps, store });
  const catalog = createBookingCatalog(deps);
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
    catalog,
    rejected,
    book,
    booked,
    rows,
    posts,
  };
}
