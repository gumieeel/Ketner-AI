import assert from 'node:assert/strict';
import test from 'node:test';

import { runMigrations } from '../../db/migrate.js';
import { MIGRATIONS } from '../../db/migration-list.js';
import { PostgresDeliveryJournal } from '../../google/delivery-journal.js';
import { createIntegrationConnectionStore } from '../../n8n/connection-store.js';
import { GOOGLE_CALENDAR_SCOPE } from '../../n8n/google-oauth.js';
import { createFakeBookingCalendar } from '../../testing/fake-booking-calendar.js';
import { openTestSql } from '../../testing/sql.js';
import { BOOKING_REMIND, BookingReminders, reminderPlan } from './reminders.js';
import { defaultWorkerSettings } from './settings.js';
import { PostgresBookingStore } from './store.js';
import { BOOKING_SYNC, BookingSync } from './sync.js';

const HOUR = 3_600_000;

/**
 * Журнал записей в базе: исполнения `booking` проходят ограничения 0022 (вид, триггер, ссылка,
 * `authorized_by`), отмена — после вставки, обход не берёт уже начатое.
 */
test('Postgres: копия записи в Google через журнал исполнений booking', async (t) => {
  const sql = await openTestSql();
  if (!sql) return t.skip('нет PGlite и TEST_DATABASE_URL');
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
     VALUES ('sol-w', 'u-w', 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot')`,
    [],
  );
  await sql.runner.query(
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id) VALUES ('conv-1', 'sol-w', 'u-w', 'tg:1')`,
    [],
  );

  const calendar = createFakeBookingCalendar();
  const calendarId = 'cal0@group.calendar.google.com';
  calendar.calendars.set(calendarId, { summary: 'Записи Ketner', timeZone: 'Europe/Moscow' });
  calendar.events.set(calendarId, new Map());
  const connections = createIntegrationConnectionStore({
    secret: 'worker-test-secret-0123456789abcdef',
  });
  await connections.create({
    userId: 'u-w',
    provider: 'google',
    accountRef: 'sub-1',
    accountLabel: null,
    scopes: `openid email ${GOOGLE_CALENDAR_SCOPE}`,
    tokens: { accessToken: 'access', refreshToken: 'refresh' },
    n8nCredentialId: 'cred-1',
  });
  const bookings = new PostgresBookingStore(sql.runner, (run) => sql.db.transaction(run));
  const journal = new PostgresDeliveryJournal(sql.runner, BOOKING_SYNC);
  const sync = new BookingSync({
    bookings: () => bookings,
    journal: () => journal,
    connections,
    google: () => ({ ensureFresh: async () => 'refreshed', refresh: async () => 'refreshed' }),
    settingsOf: async () => ({
      ...defaultWorkerSettings(),
      enabled: true,
      calendar: { id: calendarId },
    }),
    fetchImpl: calendar.fetchImpl,
    log: () => {},
  });

  const start = Math.ceil(Date.now() / HOUR) * HOUR + 48 * HOUR;
  const created = await bookings.create(
    {
      userId: 'u-w',
      solutionId: 'sol-w',
      conversationId: 'conv-1',
      visitorId: 'tg:1',
      channel: 'telegram',
      serviceKey: 'cut',
      serviceName: 'Стрижка',
      startsAt: start,
      endsAt: start + HOUR,
      customerName: 'Анна',
      customerContact: null,
    },
    {
      bufferMinutes: 0,
      perCustomerActive: 2,
      autoPerDay: 20,
      dayStart: Date.now() - HOUR,
      now: Date.now(),
      owner: { always: false, until: null },
    },
  );
  assert.ok(created.ok);
  const id = created.booking.id;
  assert.deepEqual(
    (await bookings.unsynced(10)).map((row) => row.id),
    [id],
  );
  sync.kick(created.booking);
  await sync.drain();
  assert.equal(calendar.events.get(calendarId)?.get(id)?.status, 'confirmed');
  assert.equal((await bookings.get('sol-w', id))?.calendarSynced, true);
  assert.deepEqual(await bookings.unsynced(10), []);

  const cancelled = await bookings.cancel((await bookings.get('sol-w', id))!);
  assert.ok(cancelled);
  assert.deepEqual(
    (await bookings.unsynced(10)).map((row) => row.id),
    [id],
  );
  sync.kick(cancelled);
  await sync.drain();
  assert.equal(calendar.events.get(calendarId)?.get(id)?.status, 'cancelled');

  const executions = await sql.runner.query<{
    id: string;
    kind: string;
    trigger_kind: string;
    trigger_ref: string;
    status: string;
    authorized_by: string;
  }>(
    `SELECT e.id, e.kind, e.trigger_kind, e.trigger_ref, e.status, f.authorized_by
       FROM executions e JOIN execution_effects f ON f.execution_id = e.id
      ORDER BY e.id`,
    [],
  );
  assert.deepEqual(
    [...executions],
    [
      {
        id: `booking:${id}:cancel`,
        kind: 'booking',
        trigger_kind: 'booking_event',
        trigger_ref: `booking:${id}`,
        status: 'succeeded',
        authorized_by: 'standing_permission:booking.change',
      },
      {
        id: `booking:${id}:create`,
        kind: 'booking',
        trigger_kind: 'booking_event',
        trigger_ref: `booking:${id}`,
        status: 'succeeded',
        authorized_by: 'risk_low',
      },
    ],
  );
  assert.deepEqual(await bookings.unsynced(10), []);
  // «Ждёт владельца»: в Google ничего до решения; после «Подтвердить» — `owner_approval:<id>`
  // (проверка базы execution_effects_authorized_by_check).
  const asked = await bookings.create(
    {
      userId: 'u-w',
      solutionId: 'sol-w',
      conversationId: 'conv-1',
      visitorId: 'tg:1',
      channel: 'telegram',
      serviceKey: 'cut',
      serviceName: 'Стрижка',
      startsAt: start + 2 * HOUR,
      endsAt: start + 3 * HOUR,
      customerName: 'Анна',
      customerContact: null,
    },
    {
      bufferMinutes: 0,
      perCustomerActive: 2,
      autoPerDay: 20,
      dayStart: Date.now() - HOUR,
      now: Date.now(),
      owner: { always: true, until: Date.now() + HOUR },
    },
  );
  assert.ok(asked.ok);
  const askedId = asked.booking.id;
  assert.deepEqual(await bookings.unsynced(10), [], 'ждущая владельца — не в Google');
  const decided = await bookings.decide('u-w', null, askedId, true, Date.now());
  assert.ok(decided.ok);
  sync.kick(decided.decided.booking, `owner_approval:${askedId}`);
  await sync.drain();
  assert.equal(calendar.events.get(calendarId)?.get(askedId)?.status, 'confirmed');
  const approved = await sql.runner.query<{ authorized_by: string }>(
    `SELECT f.authorized_by FROM execution_effects f WHERE f.execution_id = $1`,
    [`booking:${askedId}:create`],
  );
  assert.deepEqual(
    approved.map((row) => row.authorized_by),
    [`owner_approval:${askedId}`],
  );

  // Перенос, подтверждённый владельцем, а процесс «упал» до запуска (kick не вызван): обход
  // начинает и новое событие, и отмену прежнего с owner_approval:<новый id> — решение в новой строке.
  const asking = await bookings.get('sol-w', askedId);
  assert.ok(asking);
  const moving = await bookings.requestReschedule(
    asking,
    start + 4 * HOUR,
    start + 5 * HOUR,
    { bufferMinutes: 0, now: Date.now() },
    Date.now() + HOUR,
  );
  assert.ok(moving.ok);
  const movedId = moving.booking.id;
  const movedDecision = await bookings.decide('u-w', 'sol-w', movedId, true, Date.now());
  assert.ok(movedDecision.ok);
  assert.deepEqual(
    (await bookings.unsynced(10)).map((row) => [row.id, row.movedTo]).sort(),
    [
      [askedId, { id: movedId, confirmedBy: 'owner' }],
      [movedId, null],
    ].sort(),
  );
  await sync.sweep();
  await sync.drain();
  const swept = await sql.runner.query<{ execution_id: string; authorized_by: string }>(
    `SELECT f.execution_id, f.authorized_by FROM execution_effects f
      WHERE f.execution_id = ANY($1::text[]) ORDER BY f.execution_id`,
    [[`booking:${movedId}:create`, `booking:${askedId}:cancel`]],
  );
  assert.deepEqual(
    swept.map((row) => [row.execution_id, row.authorized_by]).sort(),
    [
      [`booking:${askedId}:cancel`, `owner_approval:${movedId}`],
      [`booking:${movedId}:create`, `owner_approval:${movedId}`],
    ].sort(),
  );
  assert.equal(calendar.events.get(calendarId)?.get(askedId)?.status, 'cancelled');
  assert.equal(calendar.events.get(calendarId)?.get(movedId)?.status, 'confirmed');

  // Строка снова синхронна — удалить владельцу можно (прошедшей она станет позже; здесь — будущая отменённая).
  assert.deepEqual(await bookings.deleteByOwner('u-w', 'sol-w', id, Date.now()), { ok: true });
});

/**
 * Напоминания в базе (раздел 8): исполнение `booking:<id>:remind` проходит ограничения 0022
 * (`standing_permission:booking.reminder`), два обхода одновременно — одно сообщение, журналы копии
 * в Google и напоминаний не берут шаги друг друга.
 */
test('Postgres: напоминание — одно сообщение при двух обходах, журнал booking.reminder', async (t) => {
  const sql = await openTestSql();
  if (!sql) return t.skip('нет PGlite и TEST_DATABASE_URL');
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
     VALUES ('sol-w', 'u-w', 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot')`,
    [],
  );
  await sql.runner.query(
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
     VALUES ('conv-1', 'sol-w', 'u-w', 'tg:1'), ('conv-2', 'sol-w', 'u-w', 'tg:2')`,
    [],
  );
  const bookings = new PostgresBookingStore(sql.runner, (run) => sql.db.transaction(run));
  const on = { enabled: true, hour: 18, timeZone: 'UTC' };
  const start = Math.ceil(Date.now() / HOUR) * HOUR + 72 * HOUR;
  const plan = reminderPlan(start, on, Date.now());
  assert.equal(plan.status, 'scheduled');
  if (plan.status !== 'scheduled') return;
  const book = async (conversationId: string, visitorId: string, at: number) => {
    const made = await bookings.create(
      {
        userId: 'u-w',
        solutionId: 'sol-w',
        conversationId,
        visitorId,
        channel: 'telegram',
        serviceKey: 'cut',
        serviceName: 'Стрижка',
        startsAt: at,
        endsAt: at + HOUR,
        customerName: 'Анна',
        customerContact: null,
      },
      {
        bufferMinutes: 0,
        perCustomerActive: 2,
        autoPerDay: 20,
        dayStart: Date.now() - HOUR,
        now: Date.now(),
        owner: { always: false, until: null },
        reminders: on,
      },
    );
    assert.ok(made.ok);
    return made.booking.id;
  };
  const id = await book('conv-1', 'tg:1', start);
  const sent: string[] = [];
  const reminders = () =>
    new BookingReminders({
      bookings: () => bookings,
      journal: () => new PostgresDeliveryJournal(sql.runner, BOOKING_REMIND),
      contextOf: async () => ({
        settings: {
          ...defaultWorkerSettings('UTC'),
          enabled: true,
          reminders: { enabled: true, hour: 18 },
        },
        language: 'ru',
      }),
      enabledFor: () => true,
      send: async (booking) => {
        sent.push(booking.id);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return 'sent';
      },
      now: () => plan.at,
      log: () => {},
    });
  await Promise.all([reminders().sweep(), reminders().sweep()]);
  await reminders().sweep();
  assert.deepEqual(sent, [id]);
  assert.equal((await bookings.get('sol-w', id))?.reminderStatus, 'sent');
  const rows = await sql.runner.query<Record<string, unknown>>(
    `SELECT x.kind, x.trigger_kind, x.trigger_ref, x.status, x.idempotency_key, f.action, f.authorized_by,
            f.status AS step, f.result_meta
       FROM executions x JOIN execution_effects f ON f.execution_id = x.id AND f.user_id = x.user_id
      WHERE x.id = $1`,
    [`booking:${id}:remind`],
  );
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      {
        kind: 'booking',
        trigger_kind: 'booking_event',
        trigger_ref: `booking:${id}`,
        status: 'succeeded',
        idempotency_key: `booking:${id}:remind`,
        action: 'booking.reminder',
        authorized_by: 'standing_permission:booking.reminder',
        step: 'committed',
        result_meta: { code: 'sent' },
      },
    ],
  );

  // Журналы не берут шаги друг друга: «отправляется» у напоминания видит только журнал напоминаний.
  const other = await book('conv-2', 'tg:2', start + 2 * HOUR);
  const remindJournal = new PostgresDeliveryJournal(sql.runner, BOOKING_REMIND);
  const { effect } = await remindJournal.start({
    userId: 'u-w',
    solutionId: 'sol-w',
    leadId: other,
    subject: `${other}:remind`,
    action: 'booking.reminder',
    authorizedBy: 'standing_permission:booking.reminder',
  });
  assert.ok(await remindJournal.dispatch(effect!));
  const later = Date.now() + HOUR;
  assert.deepEqual(
    (await remindJournal.due(later, 10)).map((item) => item.leadId),
    [`${other}:remind`],
  );
  assert.deepEqual(await new PostgresDeliveryJournal(sql.runner, BOOKING_SYNC).due(later, 10), []);
});
