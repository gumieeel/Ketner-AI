import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../../db/migrate.js';
import { MIGRATIONS } from '../../db/migration-list.js';
import {
  MemoryDeliveryJournal,
  PostgresDeliveryJournal,
  type DeliveryJournal,
} from '../../google/delivery-journal.js';
import { openTestSql } from '../../testing/sql.js';
import { BOOKING_SYNC, syncSubject } from './sync.js';
import {
  BOOKING_ID,
  MemoryBookingStore,
  newBookingId,
  PostgresBookingStore,
  type BookingRules,
  type BookingStore,
  type NewBooking,
} from './store.js';

const HOUR = 3_600_000;
const NOW = Date.now();
/** Начало следующего часа: записи по сетке. */
const BASE = Math.ceil(NOW / HOUR) * HOUR + 24 * HOUR;

const rules = (over: Partial<BookingRules> = {}): BookingRules => ({
  bufferMinutes: 0,
  perCustomerActive: 3,
  autoPerDay: 20,
  dayStart: NOW - HOUR,
  now: Date.now(),
  ...over,
});

const input = (over: Partial<NewBooking> = {}): NewBooking => ({
  userId: 'u-w',
  solutionId: 'sol-w',
  conversationId: 'conv-1',
  visitorId: 'tg:1',
  channel: 'telegram',
  serviceKey: 'cut',
  serviceName: 'Стрижка',
  startsAt: BASE,
  endsAt: BASE + HOUR,
  customerName: 'Анна',
  customerContact: null,
  ...over,
});

test('id записи: bk + 24 символа base32hex (id события Google)', () => {
  const ids = new Set(Array.from({ length: 200 }, () => newBookingId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, BOOKING_ID);
});

interface Harness {
  store: BookingStore;
  /** Журнал копии в Google, который видит хранилище. */
  journal: DeliveryJournal;
  /** Прямой SQL (только Postgres). */
  q?: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
  deleteConversation(id: string): Promise<void>;
}

async function suite(name: string, open: (t: test.TestContext) => Promise<Harness | null>) {
  const ready = async (t: test.TestContext) => {
    const harness = await open(t);
    if (!harness) t.skip('нет PGlite и TEST_DATABASE_URL');
    return harness;
  };

  test(`${name}: пересечение и перерыв; чужое решение не мешает`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const first = await h.store.create(input(), rules());
    assert.equal(first.ok, true);
    assert.deepEqual(
      await h.store.create(input({ visitorId: 'tg:2', conversationId: 'conv-2' }), rules()),
      {
        ok: false,
        code: 'slot_taken',
      },
    );
    // Сразу после: без перерыва — можно, с перерывом 30 минут — занято.
    const next = input({
      visitorId: 'tg:2',
      conversationId: 'conv-2',
      startsAt: BASE + HOUR,
      endsAt: BASE + 2 * HOUR,
    });
    assert.deepEqual(await h.store.create(next, rules({ bufferMinutes: 30 })), {
      ok: false,
      code: 'slot_taken',
    });
    assert.equal((await h.store.create(next, rules())).ok, true);
    assert.equal(
      (
        await h.store.create(
          input({
            solutionId: 'sol-x',
            userId: 'u-x',
            conversationId: 'conv-x',
            visitorId: 'tg:9',
          }),
          rules(),
        )
      ).ok,
      true,
    );
  });

  test(`${name}: лимит на клиента — по всем разговорам посетителя`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const at = (n: number) => ({
      startsAt: BASE + n * 2 * HOUR,
      endsAt: BASE + n * 2 * HOUR + HOUR,
    });
    assert.equal(
      (await h.store.create(input({ ...at(0) }), rules({ perCustomerActive: 2 }))).ok,
      true,
    );
    // «Новый диалог» в Telegram: другой разговор того же чата.
    assert.equal(
      (
        await h.store.create(
          input({ ...at(1), conversationId: 'conv-1b' }),
          rules({ perCustomerActive: 2 }),
        )
      ).ok,
      true,
    );
    assert.deepEqual(await h.store.create(input({ ...at(2) }), rules({ perCustomerActive: 2 })), {
      ok: false,
      code: 'customer_limit',
    });
    assert.equal(
      (
        await h.store.create(
          input({ ...at(2), visitorId: 'tg:2', conversationId: 'conv-2' }),
          rules({ perCustomerActive: 2 }),
        )
      ).ok,
      true,
    );
    const mine = await h.store.activeForVisitor('sol-w', 'tg:1', Date.now());
    assert.equal(mine.length, 2);
    assert.deepEqual(await h.store.activeForVisitor('sol-w', 'tg:3', Date.now()), []);
  });

  test(`${name}: дневной предел автозаписей — отменённая считается, перенос нет`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const cap = rules({ autoPerDay: 3, perCustomerActive: 3 });
    const made = [];
    for (let n = 0; n < 3; n += 1) {
      const result = await h.store.create(
        input({
          visitorId: `tg:${n}`,
          conversationId: `conv-${n}`,
          startsAt: BASE + n * 2 * HOUR,
          endsAt: BASE + n * 2 * HOUR + HOUR,
        }),
        cap,
      );
      assert.equal(result.ok, true);
      if (result.ok) made.push(result.booking);
    }
    const fourth = input({
      visitorId: 'tg:7',
      conversationId: 'conv-7',
      startsAt: BASE + 10 * HOUR,
      endsAt: BASE + 11 * HOUR,
    });
    assert.deepEqual(await h.store.create(fourth, cap), { ok: false, code: 'daily_cap' });
    // Отмена места не освобождает.
    assert.ok(await h.store.cancel(made[0]));
    assert.deepEqual(await h.store.create(fourth, cap), { ok: false, code: 'daily_cap' });
    // Перенос в предел не входит.
    const moved = await h.store.reschedule(made[1], BASE + 20 * HOUR, BASE + 21 * HOUR, cap);
    assert.equal(moved.ok, true);
    assert.deepEqual(await h.store.create(fourth, cap), { ok: false, code: 'daily_cap' });
    // Новый день бизнеса — снова сами.
    assert.equal(
      (await h.store.create(fourth, { ...cap, dayStart: Date.now() + 60_000 })).ok,
      true,
    );
  });

  test(`${name}: перенос и отмена`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const a = await h.store.create(input(), rules());
    const b = await h.store.create(
      input({
        visitorId: 'tg:2',
        conversationId: 'conv-2',
        startsAt: BASE + 2 * HOUR,
        endsAt: BASE + 3 * HOUR,
      }),
      rules(),
    );
    assert.ok(a.ok && b.ok);
    if (!a.ok || !b.ok) return;
    // Своё же время не мешает переносу на час позже (пересекается с собой).
    assert.deepEqual(
      await h.store.reschedule(a.booking, BASE + 2 * HOUR, BASE + 3 * HOUR, rules()),
      { ok: false, code: 'slot_taken' },
    );
    const moved = await h.store.reschedule(
      a.booking,
      BASE + 30 * 60_000,
      BASE + 90 * 60_000,
      rules(),
    );
    assert.ok(moved.ok);
    if (!moved.ok) return;
    assert.equal(moved.booking.status, 'confirmed');
    assert.equal(moved.booking.rescheduledFrom, a.booking.id);
    assert.equal(moved.booking.customerName, 'Анна');
    assert.equal((await h.store.get('sol-w', a.booking.id))?.status, 'rescheduled');
    assert.deepEqual(
      await h.store.reschedule(a.booking, BASE + 5 * HOUR, BASE + 6 * HOUR, rules()),
      { ok: false, code: 'not_changeable' },
    );
    const cancelled = await h.store.cancel(moved.booking);
    assert.equal(cancelled?.status, 'cancelled');
    assert.equal(cancelled?.calendarSynced, false);
    assert.equal(await h.store.cancel(moved.booking), null);
    assert.deepEqual((await h.store.unsynced(10)).map((row) => row.status).sort(), [
      'cancelled',
      'confirmed',
      'rescheduled',
    ]);
    assert.equal(await h.store.markSynced(b.booking.id, 'cancelled'), false);
    assert.equal(await h.store.markSynced(b.booking.id, 'confirmed'), true);
    assert.equal((await h.store.unsynced(10)).length, 2);
  });

  test(`${name}: удаление владельцем — будущую подтверждённую сначала отменить`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const made = await h.store.create(input(), rules());
    assert.ok(made.ok);
    if (!made.ok) return;
    const id = made.booking.id;
    assert.deepEqual(await h.store.deleteByOwner('u-other', 'sol-w', id, Date.now()), {
      ok: false,
      code: 'not_found',
    });
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', id, Date.now()), {
      ok: false,
      code: 'cancel_first',
    });
    const sync = (op: 'create' | 'cancel') =>
      h.journal.start({
        userId: 'u-w',
        solutionId: 'sol-w',
        leadId: id,
        subject: syncSubject(id, op),
        action: op === 'create' ? 'booking.create' : 'booking.change',
        authorizedBy: op === 'create' ? 'risk_low' : 'standing_permission:booking.change',
      });
    const insert = (await sync('create')).effect!;
    await h.journal.commit((await h.journal.dispatch(insert))!, id, {
      http: 200,
      code: 'inserted',
    });
    await h.store.cancel(made.booking);
    // Событие в Google есть, отмена ещё не дошла: удалить — значит оставить событие без записи.
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', id, Date.now()), {
      ok: false,
      code: 'calendar_pending',
    });
    const cancel = (await sync('cancel')).effect!;
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', id, Date.now()), {
      ok: false,
      code: 'calendar_pending',
    });
    await h.journal.commit((await h.journal.dispatch(cancel))!, id, {
      http: 200,
      code: 'cancelled',
    });
    await h.store.markSynced(id, 'cancelled');
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', id, Date.now()), {
      ok: true,
      declinedReschedule: false,
    });
    assert.equal(await h.store.get('sol-w', id), null);
  });

  test(`${name}: удаление владельцем — окончательный сбой Google не держит запись вечно`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    // Вставка не прошла (Google отключён): события нет — отменённую можно удалить сразу.
    const failed = await h.store.create(input(), rules());
    assert.ok(failed.ok);
    if (!failed.ok) return;
    const a = failed.booking.id;
    const start = (id: string, op: 'create' | 'cancel') =>
      h.journal.start({
        userId: 'u-w',
        solutionId: 'sol-w',
        leadId: id,
        subject: syncSubject(id, op),
        action: op === 'create' ? 'booking.create' : 'booking.change',
        authorizedBy: op === 'create' ? 'risk_low' : 'standing_permission:booking.change',
      });
    await h.journal.fail((await start(a, 'create')).effect!, {
      code: 'reconnect_required',
      retry: false,
    });
    await h.store.cancel(failed.booking);
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', a, Date.now()), {
      ok: true,
      declinedReschedule: false,
    });

    // Отмена события окончательно не прошла: удалить можно (событие владелец уберёт сам).
    const made = await h.store.create(
      input({ visitorId: 'tg:2', conversationId: 'conv-2' }),
      rules(),
    );
    assert.ok(made.ok);
    if (!made.ok) return;
    const b = made.booking.id;
    const insert = (await start(b, 'create')).effect!;
    await h.journal.commit((await h.journal.dispatch(insert))!, b, { http: 200, code: 'inserted' });
    await h.store.cancel(made.booking);
    await h.journal.fail((await start(b, 'cancel')).effect!, {
      code: 'calendar_missing',
      retry: false,
    });
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', b, Date.now()), {
      ok: true,
      declinedReschedule: false,
    });
  });

  test(`${name}: удаление разговора оставляет запись без разговора`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const made = await h.store.create(input(), rules());
    assert.ok(made.ok);
    if (!made.ok) return;
    await h.deleteConversation('conv-1');
    const row = await h.store.get('sol-w', made.booking.id);
    assert.equal(row?.conversationId, null);
    assert.equal(row?.customerName, 'Анна');
    assert.deepEqual(await h.store.activeForVisitor('sol-w', 'tg:1', Date.now()), []);
  });

  test(`${name}: срок хранения`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const made = await h.store.create(input(), rules());
    assert.ok(made.ok);
    assert.equal(await h.store.purgeOlderThan(BASE, 100), 0);
    assert.equal(await h.store.purgeOlderThan(BASE + 2 * HOUR, 100), 1);
  });
}

void suite('память', async () => {
  const journal = new MemoryDeliveryJournal(Date.now, BOOKING_SYNC);
  const store = new MemoryBookingStore(
    Date.now,
    (id, op) => journal.executions.get(`booking:${id}:${op}`)?.status ?? null,
  );
  return { store, journal, deleteConversation: async (id) => store.forgetConversation(id) };
});

/**
 * Postgres: каждый тест — в своей схеме, поэтому идентификаторы решений и разговоров те же, что в
 * памяти; перед тестом — решения и разговоры.
 */
void suite('Postgres', (t) => openPostgres(t));

async function openPostgres(t: test.TestContext): Promise<Harness | null> {
  const sql = await openTestSql();
  if (!sql) return null;
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const [solution, user] of [
    ['sol-w', 'u-w'],
    ['sol-x', 'u-x'],
  ]) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
       VALUES ($1, $2, 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot')`,
      [solution, user],
    );
  }
  const conversations: Array<[string, string, string, string]> = [
    ['conv-1b', 'sol-w', 'u-w', 'tg:1'],
    ['conv-x', 'sol-x', 'u-x', 'tg:9'],
    ...Array.from(
      { length: 10 },
      (_, n) => [`conv-${n}`, 'sol-w', 'u-w', `tg:${n}`] as [string, string, string, string],
    ),
  ];
  for (const [id, solution, user, visitor] of conversations) {
    await sql.runner.query(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id) VALUES ($1, $2, $3, $4)`,
      [id, solution, user, visitor],
    );
  }
  return {
    store: new PostgresBookingStore(sql.runner, (run) => sql.db.transaction(run)),
    journal: new PostgresDeliveryJournal(sql.runner, BOOKING_SYNC),
    q: (text, params) => sql.runner.query(text, params ?? []),
    deleteConversation: async (id) => {
      await sql.runner.query(`DELETE FROM bot_conversations WHERE id = $1`, [id]);
    },
  };
}

test('Postgres: две параллельные записи на одно время — проходит ровно одна', async (t) => {
  const h = await openPostgres(t);
  if (!h) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const results = await Promise.all(
    Array.from({ length: 4 }, (_, n) =>
      h.store.create(input({ visitorId: `tg:${n}`, conversationId: `conv-${n}` }), rules()),
    ),
  );
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.deepEqual(
    results.filter((result) => !result.ok).map((result) => (result.ok ? null : result.code)),
    ['slot_taken', 'slot_taken', 'slot_taken'],
  );
});

test('Postgres: две параллельные записи на последнее место дневного предела — проходит одна', async (t) => {
  const h = await openPostgres(t);
  if (!h) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const cap = rules({ autoPerDay: 2 });
  assert.equal(
    (await h.store.create(input({ visitorId: 'tg:0', conversationId: 'conv-0' }), cap)).ok,
    true,
  );
  const results = await Promise.all(
    [1, 2].map((n) =>
      h.store.create(
        input({
          visitorId: `tg:${n}`,
          conversationId: `conv-${n}`,
          startsAt: BASE + n * 2 * HOUR,
          endsAt: BASE + n * 2 * HOUR + HOUR,
        }),
        cap,
      ),
    ),
  );
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.ok(results.some((result) => !result.ok && result.code === 'daily_cap'));
});

test('Postgres: запись с сайта без контакта не вставляется и в обход кода', async (t) => {
  const h = await openPostgres(t);
  if (!h) return t.skip('нет PGlite и TEST_DATABASE_URL');
  await assert.rejects(
    () => h.store.create(input({ channel: 'web', customerContact: null }), rules()),
    /agent_bookings_web_contact/,
  );
  assert.equal(
    (await h.store.create(input({ channel: 'web', customerContact: '+79000000000' }), rules())).ok,
    true,
  );
});

test('Postgres: удаление записи с ожидающим переносом — перенос отклоняется, ответ без ошибки', async (t) => {
  const h = await openPostgres(t);
  if (!h?.q) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const q = h.q;
  // Прошедшая подтверждённая запись и ожидающий её перенос (такое состояние создаёт «ждёт владельца»).
  const old = 'bk' + '0'.repeat(24);
  const pending = 'bk' + '1'.repeat(24);
  await q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key, service_name,
       starts_at, ends_at, customer_name, status, confirmed_by, calendar_synced)
     VALUES ($1, 'u-w', 'sol-w', 'conv-1', 'telegram', 'cut', 'Стрижка', now() - interval '3 hours',
       now() - interval '2 hours', 'Анна', 'confirmed', 'auto', true)`,
    [old],
  );
  await q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key, service_name,
       starts_at, ends_at, customer_name, status, rescheduled_from, pending_change, decision_until)
     VALUES ($1, 'u-w', 'sol-w', 'conv-1', 'telegram', 'cut', 'Стрижка', now() + interval '1 day',
       now() + interval '1 day 1 hour', 'Анна', 'awaiting_owner', $2, 'reschedule', now() + interval '1 hour')`,
    [pending, old],
  );
  // Прямой DELETE база отвергает: SET NULL у ожидающего переноса нарушил бы проверку.
  await assert.rejects(
    () => q(`DELETE FROM agent_bookings WHERE id = $1`, [old]),
    /agent_bookings_pending_reschedule/,
  );
  assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', old, Date.now()), {
    ok: true,
    declinedReschedule: true,
  });
  assert.equal(await h.store.get('sol-w', old), null);
  const declined = await h.store.get('sol-w', pending);
  assert.equal(declined?.status, 'declined');
  assert.equal(declined?.pendingChange, null);
  assert.equal(declined?.decisionUntil, null);
  assert.equal(declined?.rescheduledFrom, null);
});

test('Postgres: будущая запись с ожидающим переносом — «сначала отменить», без ошибки 500', async (t) => {
  const h = await openPostgres(t);
  if (!h?.q) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const made = await h.store.create(input(), rules());
  assert.ok(made.ok);
  if (!made.ok) return;
  await h.q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key, service_name,
       starts_at, ends_at, customer_name, status, rescheduled_from, pending_change, decision_until)
     VALUES ($1, 'u-w', 'sol-w', 'conv-1', 'telegram', 'cut', 'Стрижка', now() + interval '3 days',
       now() + interval '3 days 1 hour', 'Анна', 'awaiting_owner', $2, 'reschedule', now() + interval '1 hour')`,
    ['bk' + '2'.repeat(24), made.booking.id],
  );
  assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', made.booking.id, Date.now()), {
    ok: false,
    code: 'cancel_first',
  });
  // Срок хранения не трогает запись, у которой ждёт перенос.
  assert.equal(await h.store.purgeOlderThan(Date.now() + 48 * HOUR, 100), 0);
});
