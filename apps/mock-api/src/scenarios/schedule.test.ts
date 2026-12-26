import assert from 'node:assert/strict';
import test from 'node:test';
import type { Booking } from '../builder/worker/store.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { dayCounts, ownerTimeZone } from './day-counts.js';
import { LATE_MS, ScenarioSchedule, nextFire } from './schedule.js';
import { starterScenario } from './starters.js';
import { ScenarioStore } from './store.js';

/** «Итог дня» и другие сценарии по времени: один раз в срок, по часам владельца. */

const ZONE = 'Asia/Almaty';
const HOUR = 60 * 60_000;
const iso = (at: number) => new Date(at).toISOString();

test('ближайший срок: строго позже, по дням недели, через перевод часов', () => {
  const next = (at: string, days: number[], after: string, zone = ZONE) =>
    iso(nextFire({ at, days }, Date.parse(after), zone));
  const all = [1, 2, 3, 4, 5, 6, 7];
  assert.equal(next('19:00', all, '2026-12-24T13:59:00Z'), '2026-12-24T14:00:00.000Z');
  assert.equal(next('19:00', all, '2026-12-24T14:00:00Z'), '2026-12-25T14:00:00.000Z');
  // 24.12.2026 — четверг; в Алматы 20:00 UTC — уже пятница.
  assert.equal(next('09:00', [5], '2026-12-24T20:00:00Z'), '2026-12-25T04:00:00.000Z');
  assert.equal(next('19:00', [4], '2026-12-24T14:00:00Z'), '2026-12-31T14:00:00.000Z');
  // 28.03.2027 в Берлине часа 02:00–03:00 нет.
  assert.equal(
    next('02:30', all, '2027-03-28T00:00:00Z', 'Europe/Berlin'),
    '2027-03-28T01:30:00.000Z',
  );
});

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
  );
  const state = {
    now: Date.parse('2026-12-24T10:00:00Z'),
    enabled: true,
    allowed: true,
    broken: false,
  };
  const store = new ScenarioStore(sql.runner, () => state.now);
  const kicked: string[] = [];
  const asked: string[][] = [];
  const schedule = new ScenarioSchedule({
    store: () => store,
    runner: () => ({
      kick: async (id) => {
        kicked.push(id);
      },
    }),
    enabledFor: () => state.enabled,
    allowed: async () => state.allowed,
    timeZoneOf: async () => ZONE,
    counts: async (_userId, _agentId, from, to) => {
      if (state.broken) throw new Error('нет связи');
      asked.push([iso(from), iso(to)]);
      return { conversations: 7, leads: 3, bookings: 0, waiting: 2 };
    },
    now: () => state.now,
  });
  const activate = async () => {
    const made = await store.create({
      userId: 'u-a',
      agentId: 'sol-a',
      spec: starterScenario('day_summary'),
      source: 'starter',
      createdBy: 'starter',
    });
    await store.trialPassed('u-a', made.id, 1);
    return (await store.enable('u-a', made.id, made.version, 1))!;
  };
  const at = async (time: string) => {
    state.now = Date.parse(time);
    return schedule.tick();
  };
  const runs = () =>
    sql.runner.query<{ data: Record<string, number>; event_key: string }>(
      'SELECT data, event_key FROM scenario_runs ORDER BY event_key',
    );
  return { sql, store, state, schedule, activate, at, runs, kicked, asked };
}

test('итог дня приходит один раз, с числами за сутки владельца', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { at, runs } = env;
  const scenario = await env.activate();
  assert.equal(await at('2026-12-24T10:00:00Z'), 0, 'только назначен срок');
  assert.equal(await at('2026-12-24T13:59:00Z'), 0);
  assert.equal(await at('2026-12-24T14:00:30Z'), 1);
  assert.equal(await at('2026-12-24T14:01:30Z'), 0, 'второй раз сегодня — нет');
  const [run] = await runs();
  assert.deepEqual(run!.data, {
    'event.conversations': 7,
    'event.leads': 3,
    'event.bookings': 0,
    'event.waiting': 2,
  });
  assert.deepEqual(env.asked, [['2026-12-23T19:00:00.000Z', '2026-12-24T14:00:00.000Z']]);
  assert.equal(env.kicked.length, 1);
  // Срок — не правка: открытая у владельца страница не устаревает.
  assert.equal((await env.store.get('u-a', scenario.id))!.version, scenario.version);

  // Обрыв между запуском и новым сроком: повтор второго запуска не даёт.
  await env.sql.runner.query(`UPDATE scenarios SET next_fire_at = '2026-12-24T14:00:00Z'`);
  assert.equal(await at('2026-12-24T14:02:00Z'), 0);
  assert.equal((await runs()).length, 1);
  assert.equal(await at('2026-12-25T14:00:10Z'), 1);
});

test('пауза, предел действий, закрытые сценарии и долгий простой: пропускаем, а не копим', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { at, runs, state, store } = env;
  const { id } = await env.activate();
  await at('2026-12-24T10:00:00Z');
  await store.pause('u-a', id, 'owner');
  assert.equal(await at('2026-12-24T14:00:30Z'), 0);
  const paused = (await store.get('u-a', id))!;
  await store.enable('u-a', id, paused.version, 1);
  assert.equal(await at('2026-12-24T14:05:00Z'), 0, 'включили после срока — ждём завтра');

  state.allowed = false;
  assert.equal(await at('2026-12-25T14:00:30Z'), 0);
  state.allowed = true;
  assert.equal(await at('2026-12-25T14:01:30Z'), 0);
  state.enabled = false;
  assert.equal(await at('2026-12-26T14:00:30Z'), 0);
  state.enabled = true;
  assert.equal(await at(iso(Date.parse('2026-12-27T14:00:00Z') + LATE_MS + 1)), 0, 'опоздали');
  assert.equal((await runs()).length, 0);

  // Сбой подсчёта: срок остаётся, следующий обход пробует снова.
  state.broken = true;
  assert.equal(await at('2026-12-28T14:00:30Z'), 0);
  state.broken = false;
  assert.equal(await at('2026-12-28T14:01:30Z'), 1);
});

test('числа дня: только этот агент и эти сутки; отменённое и перенос — не новая запись', async () => {
  const from = Date.parse('2026-12-23T19:00:00Z');
  const today = iso(from + HOUR);
  const booking = (extra: Partial<Booking>) =>
    ({ createdAt: today, status: 'confirmed', rescheduledFrom: null, ...extra }) as Booking;
  const count = dayCounts({
    solutions: () => ({
      listConversations: async () => [{ updatedAt: today }, { updatedAt: iso(from - 1) }] as never,
      listLeadsBetween: async (agentId, since, until) => {
        assert.deepEqual([agentId, since, until], ['sol-a', iso(from), iso(from + 19 * HOUR)]);
        return [{}, {}] as never;
      },
    }),
    bookings: () => ({
      listForOwner: async () => [
        booking({}),
        booking({ status: 'awaiting_owner' }),
        booking({ status: 'cancelled' }),
        booking({ rescheduledFrom: 'b1' }),
        booking({ createdAt: iso(from - HOUR) }),
      ],
    }),
    scenarios: () => ({ formLeads: async () => 3, journal: async () => [{}] as never }),
    inbox: async () => ({
      counts: { draft: 1, booking: 0, followup: 0, reply: 2, lead: 0, mail: 0 },
    }),
  });
  assert.deepEqual(await count('u-a', 'sol-a', from, from + 19 * HOUR), {
    conversations: 1,
    leads: 5,
    bookings: 2,
    waiting: 4,
  });
  const zone = (chosen: string | null) =>
    ownerTimeZone({ timeZoneOf: () => chosen, solutions: () => null }, 'u-a', 'sol-a');
  assert.equal(await zone(ZONE), ZONE);
  assert.equal(await zone(null), 'Europe/Moscow');
});
