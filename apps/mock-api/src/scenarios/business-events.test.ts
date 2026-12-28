import assert from 'node:assert/strict';
import test from 'node:test';
import { PostgresBookingStore, type Booking } from '../builder/worker/store.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { PostgresMailStore } from '../mail/mail-store.js';
import { openTestSql } from '../testing/sql.js';
import { BusinessEvents } from './business-events.js';
import type { ScenarioEvent } from './format.js';
import { ScenarioStore } from './store.js';

/** Письма клиентов, новые записи и «скоро визит» запускают сценарии — каждое событие один раз. */

const HOUR = 60 * 60_000;
const NOW = Date.parse('2026-12-24T10:00:00Z');
const id = (prefix: string, letter: string) => `${prefix}${letter.repeat(24)}`;
const iso = (at: number) => new Date(at).toISOString();

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const query = sql.runner.query.bind(sql.runner) as typeof sql.runner.query;
  for (const [agent, user] of [
    ['sol-a', 'u-a'],
    ['sol-b', 'u-a'],
    ['sol-x', 'u-x'],
  ]) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
      [agent, user],
    );
  }
  const state = { now: NOW, enabled: true, allowed: true };
  const store = new ScenarioStore(sql.runner, () => state.now);
  const kicked: string[] = [];
  const events = new BusinessEvents({
    store: () => store,
    runner: () => ({
      kick: async (run) => {
        kicked.push(run);
      },
    }),
    enabledFor: () => state.enabled,
    allowed: async () => state.allowed,
    timeZoneOf: async () => 'Asia/Almaty',
    languageOf: async () => 'ru',
  });
  const activate = async (event: ScenarioEvent, field: string, agentId = 'sol-a', user = 'u-a') => {
    const made = await store.create({
      userId: user,
      agentId,
      spec: {
        schemaVersion: 1,
        name: 'Сценарий',
        event,
        steps: [{ key: 'tell', do: 'owner.notify', include: [field] }],
      },
      source: 'described',
      createdBy: 'ai',
    });
    await store.trialPassed(user, made.id, 1);
    await store.enable(user, made.id, made.version, 1);
    return made.id;
  };
  const runs = () =>
    query<{ scenario_id: string; event_key: string; data: Record<string, unknown> }>(
      'SELECT scenario_id, event_key, data FROM scenario_runs ORDER BY event_key, scenario_id',
    );
  const visit = (letter: string, startsAt: number, createdAt = NOW - 72 * HOUR, agent = 'sol-a') =>
    query(
      `INSERT INTO agent_bookings (id, user_id, solution_id, channel, service_key, service_name,
         starts_at, ends_at, customer_name, status, confirmed_by, created_at)
       VALUES ($1, 'u-a', $4, 'telegram', 'cut', 'Стрижка', $2::timestamptz,
               $2::timestamptz + interval '1 hour', 'Дана', 'confirmed', 'auto', $3::timestamptz)`,
      [id('bk', letter), iso(startsAt), iso(createdAt), agent],
    );
  const bookings = new PostgresBookingStore(sql.runner, (run) => sql.db.transaction(run));
  return { sql, bookings, query, store, state, events, kicked, activate, runs, visit };
}

const letter = {
  id: id('em', 'a'),
  userId: 'u-a',
  solutionId: null as string | null,
  fromAddress: 'no-reply@example.com',
  fromName: 'Дарья',
  replyTo: 'daria@example.com' as string | null,
  subject: 'Стрижка',
};

test('письмо клиента: один запуск на сценарий; счета и рассылки не запускают', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { events, runs, state } = env;
  const mine = await env.activate({ type: 'letter.received' }, 'event.summary');
  const second = await env.activate({ type: 'letter.received' }, 'event.summary', 'sol-b');
  await env.activate({ type: 'letter.received' }, 'event.summary', 'sol-x', 'u-x');
  const lead = { category: 'lead' as const, summary: 'Спрашивает цену.' };

  for (const category of ['invoice', 'newsletter', 'spam', 'personal'] as const) {
    await events.letter(letter, { ...lead, category });
  }
  state.enabled = false;
  await events.letter(letter, lead);
  state.enabled = true;
  state.allowed = false;
  await events.letter(letter, lead);
  state.allowed = true;
  assert.equal((await runs()).length, 0);

  // Агент для ящика не выбран — сценарии любого агента этого владельца.
  await events.letter(letter, lead);
  await events.letter(letter, lead);
  const started = await runs();
  assert.deepEqual(started.map((run) => run.scenario_id).sort(), [mine, second].sort());
  assert.deepEqual(started[0]!.data, {
    'event.name': 'Дарья',
    'event.contact': 'daria@example.com',
    'event.subject': 'Стрижка',
    'event.summary': 'Спрашивает цену.',
  });
  assert.equal(env.kicked.length, 2);

  await events.letter({ ...letter, id: id('em', 'b'), solutionId: 'sol-b' }, lead);
  assert.deepEqual(
    (await runs()).filter((run) => run.event_key.endsWith('b')).map((run) => run.scenario_id),
    [second],
  );
});

test('новая запись: только подтверждённая и не перенос', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.activate({ type: 'booking.created' }, 'event.service');
  const booking = {
    id: id('bk', 'a'),
    userId: 'u-a',
    solutionId: 'sol-a',
    conversationId: null,
    customerName: 'Дана',
    customerContact: null,
    serviceName: 'Стрижка',
    startsAt: '2026-12-25T09:00:00Z',
    status: 'confirmed',
    rescheduledFrom: null,
  } as unknown as Booking;
  await env.events.booked({ ...booking, status: 'awaiting_owner' });
  await env.events.booked({ ...booking, status: 'cancelled' });
  await env.events.booked({ ...booking, rescheduledFrom: id('bk', 'b') });
  assert.equal((await env.runs()).length, 0);
  await env.events.booked(booking);
  await env.events.booked(booking);
  const [run, ...rest] = await env.runs();
  assert.equal(rest.length, 0);
  assert.equal(run!.data['event.service'], 'Стрижка');
  assert.match(String(run!.data['event.starts_at']), /25 дек.*14:00/);
  assert.ok(!('event.contact' in run!.data));
});

test('не пришёл: сценарий запускает отметка владельца, один раз', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.activate({ type: 'booking.missed' }, 'event.name');
  await env.visit('a', NOW - 2 * HOUR);
  const missed = await env.bookings.markVisit('u-a', null, id('bk', 'a'), 'no_show', NOW);
  assert.ok(missed);
  await env.events.missed(missed);
  await env.events.missed(missed);
  const [run, ...rest] = await env.runs();
  assert.equal(rest.length, 0);
  assert.equal(run!.event_key, `missed:${id('bk', 'a')}`);
  assert.equal(run!.data['event.name'], 'Дана');
});

test('скоро визит: за столько часов, сколько в сценарии, и один раз', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { events, state, visit, query } = env;
  await env.activate({ type: 'booking.upcoming', hoursBefore: 24 }, 'event.name');
  const start = NOW + 30 * HOUR;
  await visit('a', start);
  // Записались уже после срока; срок прошёл давно; другой агент; отмена ждёт решения.
  await visit('b', start, start - 23 * HOUR);
  await visit('c', NOW + 12 * HOUR);
  await visit('d', start, undefined, 'sol-b');
  await visit('e', start);
  await query(
    `UPDATE agent_bookings SET pending_change = 'cancel', decision_until = $2::timestamptz
      WHERE id = $1`,
    [id('bk', 'e'), iso(start)],
  );
  assert.equal(await events.tick(), 0);
  state.now = start - 24 * HOUR + 60_000;
  state.allowed = false;
  assert.equal(await events.tick(), 0);
  state.allowed = true;
  assert.equal(await events.tick(), 1);
  assert.equal(await events.tick(), 0);
  assert.deepEqual(
    (await env.runs()).map((run) => run.event_key),
    [`visit:${id('bk', 'a')}`],
  );
});

test('письмо или запись стёрли — данные клиента уходят и из сценариев', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { query, events } = env;
  await env.activate({ type: 'letter.received' }, 'event.summary');
  await env.activate({ type: 'booking.upcoming', hoursBefore: 24 }, 'event.name');
  await query(
    `INSERT INTO email_accounts (id, user_id, kind, provider, address, status)
     VALUES ($1, 'u-a', 'imap', 'yandex', 'box@example.com', 'disconnected')`,
    [id('ma', 'a')],
  );
  await query(
    `INSERT INTO email_messages (id, account_id, user_id, message_key, received_at, from_address,
       triage_status, category)
     VALUES ($1, $2, 'u-a', $3, now(), 'daria@example.com', 'done', 'lead')`,
    [letter.id, id('ma', 'a'), 'a'.repeat(64)],
  );
  await env.visit('a', NOW + 24 * HOUR);
  await events.letter(letter, { category: 'lead', summary: 'Спрашивает цену.' });
  await events.letter({ ...letter, id: id('em', 'c') }, { category: 'lead', summary: 'Другое.' });
  assert.equal(await events.tick(), 1);
  const started = await query<{ id: string; scenario_id: string; event_key: string }>(
    'SELECT id, scenario_id, event_key FROM scenario_runs ORDER BY event_key',
  );
  for (const [index, run] of started.entries()) {
    await query(
      `INSERT INTO ai_actions (id, user_id, agent_id, scenario_id, run_id, origin, step_key, action,
         status, details)
       VALUES ($1, 'u-a', 'sol-a', $2, $3, 'scenario', 'tell', 'owner.notify', 'done',
               '{"who":"Дарья"}')`,
      [id('ac', 'abc'[index]!), run.scenario_id, run.id],
    );
  }
  const mail = new PostgresMailStore(env.sql.runner, 'business-events-test-secret-32-chars');
  assert.equal(await mail.eraseLeftover('u-a'), 1);
  const details = async () =>
    (
      await query<{ details: object }>(`SELECT details FROM ai_actions ORDER BY created_at, id`)
    ).filter((row) => Object.keys(row.details).length > 0).length;
  assert.equal(await details(), 2);
  assert.deepEqual(
    (await env.runs()).map((run) => run.event_key),
    [`letter:${id('em', 'c')}`, `visit:${id('bk', 'a')}`],
  );
  await query(`UPDATE agent_bookings SET status = 'cancelled' WHERE id = $1`, [id('bk', 'a')]);
  const deleted = await env.bookings.deleteByOwner('u-a', 'sol-a', id('bk', 'a'), NOW);
  assert.deepEqual(deleted, { ok: true });
  assert.equal(await details(), 1);
  assert.equal((await env.runs()).length, 1);
});
