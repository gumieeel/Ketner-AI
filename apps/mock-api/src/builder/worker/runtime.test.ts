import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LoopTool, ToolOutcome } from '../../agent-core/types.js';
import { MemoryDeliveryJournal } from '../../google/delivery-journal.js';
import { createIntegrationConnectionStore } from '../../n8n/connection-store.js';
import { GOOGLE_CALENDAR_SCOPE } from '../../n8n/google-oauth.js';
import { createFakeBookingCalendar } from '../../testing/fake-booking-calendar.js';
import type { Solution } from '../types.js';
import { defaultWorkerSettings, type WorkerSettings } from './settings.js';
import { parseLocalStamp } from './slots.js';
import { MemoryBookingStore } from './store.js';
import { BOOKING_SYNC } from './sync.js';
import { WorkerRuntime, type WorkerNotice } from './runtime.js';

const HOUR = 3_600_000;
const MSK = 'Europe/Moscow';
const USER = 'owner-1';
const SOLUTION = 'sol-1';
// Понедельник 14 декабря 2026, 08:00 по Москве.
const START = Date.parse('2026-12-14T05:00:00Z');
const at = (stamp: string) => parseLocalStamp(stamp, MSK)!;

function workerSettings(patch: Partial<WorkerSettings> = {}): WorkerSettings {
  return {
    ...defaultWorkerSettings(MSK),
    enabled: true,
    services: [{ key: 'cut', name: 'Стрижка', minutes: 60 }],
    minLeadHours: 1,
    ...patch,
  };
}

interface Options {
  settings?: WorkerSettings | null;
  google?: 'connected' | 'none' | 'no_scope';
  platform?: boolean;
  pilot?: boolean;
  tokens?: 'refreshed' | 'reconnect_required';
}

async function harness(options: Options = {}) {
  let now = START;
  const clock = () => now;
  const journal = new MemoryDeliveryJournal(clock, BOOKING_SYNC);
  const bookings = new MemoryBookingStore(
    clock,
    (id, op) => journal.executions.get(`booking:${id}:${op}`)?.status ?? null,
  );
  const calendar = createFakeBookingCalendar();
  const connections = createIntegrationConnectionStore({
    secret: 'worker-test-secret-0123456789abcdef',
  });
  if ((options.google ?? 'connected') !== 'none') {
    await connections.create({
      userId: USER,
      provider: 'google',
      accountRef: 'sub-1',
      accountLabel: 'owner@example.com',
      scopes: `openid email${options.google === 'no_scope' ? '' : ` ${GOOGLE_CALENDAR_SCOPE}`}`,
      tokens: { accessToken: 'access', refreshToken: 'refresh' },
      n8nCredentialId: 'cred-1',
    });
  }
  let settings: WorkerSettings | null =
    options.settings === undefined ? workerSettings() : options.settings;
  if (settings?.enabled && !settings.calendar) {
    const id = 'cal0@group.calendar.google.com';
    calendar.calendars.set(id, { summary: 'Записи Ketner', timeZone: MSK });
    calendar.events.set(id, new Map());
    settings = { ...settings, calendar: { id } };
  }
  let solution: Solution = {
    id: SOLUTION,
    ownerId: USER,
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: 'lisa',
      greeting: '',
      quickReplies: [],
      dailyCapCredits: 1000,
      corrections: [],
      ...(settings ? { worker: settings } : {}),
    },
    status: 'active',
    name: 'Лиса',
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: new Date(START).toISOString(),
    updatedAt: new Date(START).toISOString(),
    version: 1,
  };
  const solutions = {
    getSolution: async (ownerId: string, id: string) =>
      ownerId === solution.ownerId && id === solution.id ? structuredClone(solution) : null,
    updateSolution: async (next: Solution, expected: number) => {
      if (expected !== solution.version) return null;
      solution = { ...structuredClone(next), version: expected + 1 };
      return structuredClone(solution);
    },
  };
  let tokens: 'refreshed' | 'reconnect_required' = options.tokens ?? 'refreshed';
  const notices: WorkerNotice[] = [];
  const logs: string[] = [];
  const runtime = new WorkerRuntime({
    bookings: () => bookings,
    journal: () => journal,
    solutions: () => solutions,
    connections,
    google: () => ({
      ensureFresh: async () => tokens,
      refresh: async () => tokens,
    }),
    platformEnabled: () => options.platform ?? true,
    enabledFor: () => options.pilot ?? true,
    notify: async (_user, notice) => {
      notices.push(notice);
    },
    fetchImpl: calendar.fetchImpl,
    now: clock,
    log: (message) => logs.push(message),
  });
  const calendarId = () => solution.bot?.worker?.calendar?.id ?? '';
  return {
    runtime,
    bookings,
    journal,
    calendar,
    connections,
    notices,
    logs,
    solution: () => solution,
    calendarId,
    events: () => [...(calendar.events.get(calendarId())?.values() ?? [])],
    setTokens(value: 'refreshed' | 'reconnect_required') {
      tokens = value;
    },
    advance(ms: number) {
      now += ms;
    },
    now: clock,
    /** Инструменты одного разговора. */
    chat(
      visitorId: string,
      conversationId = `conv-${visitorId}`,
      ip: string | null = '203.0.113.7',
    ) {
      const turn = runtime.turn({
        userId: USER,
        solutionId: SOLUTION,
        bot: solution.bot,
        language: 'ru',
        conversationId,
        visitorId,
        ip,
      });
      return turn;
    },
  };
}

async function call(tools: LoopTool[], name: string, input: unknown): Promise<ToolOutcome> {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `нет инструмента ${name}`);
  const parsed = tool.parse(input);
  if (!parsed.ok)
    return { content: `Error invalid_input: ${parsed.error}`, meta: { result: 'invalid_input' } };
  return tool.execute(parsed.value, { step: 1, signal: new AbortController().signal });
}

const names = (tools: LoopTool[] | undefined) => (tools ?? []).map((tool) => tool.name);

// ─── Когда инструменты есть ───────────────────────────────────────────────────────────────────

test('turn: инструменты только когда включено, пилот, платформа, Google с Календарём и календарь', async () => {
  const on = await harness();
  assert.deepEqual(names(on.chat('tg:1')?.tools), [
    'free_slots',
    'book',
    'my_bookings',
    'reschedule',
    'cancel',
  ]);
  const turn = on.chat('tg:1')!;
  assert.ok(turn.instructions.includes('2026-12-14T08:00'), 'сегодняшняя дата у бизнеса в промпте');
  assert.deepEqual(turn.actions, [
    'calendar.read_availability',
    'booking.create',
    'booking.change',
  ]);

  for (const options of [
    { settings: null },
    { settings: workerSettings({ enabled: false }) },
    { pilot: false },
    { platform: false },
    { google: 'none' as const },
    { google: 'no_scope' as const },
  ]) {
    const h = await harness(options);
    assert.equal(h.chat('tg:1'), null, JSON.stringify(options));
  }

  const ownerConfirms = await harness({
    settings: workerSettings({
      confirm: { create: 'owner', change: 'owner', changeBeforeHours: 24, autoPerDay: 20 },
    }),
  });
  assert.deepEqual(names(ownerConfirms.chat('tg:1')?.tools), ['free_slots', 'my_bookings']);
});

test('free_slots: время из рабочих часов минус записи Ketner и события владельца', async () => {
  const h = await harness({
    settings: workerSettings({
      hours: { ...defaultWorkerSettings().hours, tue: [{ from: '10:00', to: '13:00' }] },
    }),
  });
  h.calendar.ownerEvent(h.calendarId(), at('2026-12-15T11:00'), at('2026-12-15T12:00'));
  const tools = h.chat('tg:1')!.tools;
  const booked = await call(tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'Анна',
  });
  assert.equal(booked.meta?.result, 'confirmed');
  h.advance(61_000); // кэш занятости 60 с
  const slots = await call(h.chat('tg:2')!.tools, 'free_slots', {
    service: 'cut',
    date_from: '2026-12-15',
    date_to: '2026-12-15',
  });
  assert.match(slots.content, /2026-12-15T12:00/);
  assert.doesNotMatch(slots.content, /T10:00|T10:30|T11:00|T11:30/);
  assert.doesNotMatch(slots.content, /Анна/, 'чужие имена модель не видит');
  const wide = await call(tools, 'free_slots', {
    service: 'cut',
    date_from: '2026-12-15',
    date_to: '2026-12-25',
  });
  assert.equal(wide.meta?.result, 'bad_range');
});

// ─── book: контакт и лимиты ───────────────────────────────────────────────────────────────────

test('book: на сайте без контакта — отказ без строки; в Telegram без контакта можно', async () => {
  const h = await harness();
  const web = await call(h.chat('v_web0000000001')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'Анна',
  });
  assert.equal(web.meta?.result, 'contact_required');
  assert.equal(h.bookings.rows.size, 0);
  const badContact = await call(h.chat('v_web0000000001')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'Анна',
    contact: 'позвоните мне',
  });
  assert.equal(badContact.meta?.result, 'bad_contact');
  const withPhone = await call(h.chat('v_web0000000002')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'Анна',
    contact: '8 (916) 123-45-67',
  });
  assert.equal(withPhone.meta?.result, 'confirmed');
  assert.equal([...h.bookings.rows.values()][0].customerContact, '+79161234567');
  const tg = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T11:00',
    name: 'Борис',
  });
  assert.equal(tg.meta?.result, 'confirmed');
  const wa = await call(h.chat('wa:79990001122')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T12:00',
    name: 'Вера',
  });
  assert.equal(wa.meta?.result, 'confirmed');
  assert.equal(h.bookings.rows.get(String(wa.meta?.bookingId))?.customerContact, '+79990001122');

  const phone = await harness({ settings: workerSettings({ requirePhone: true }) });
  const noPhone = await call(phone.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'Анна',
    contact: 'a@example.com',
  });
  assert.equal(noPhone.meta?.result, 'phone_required');
});

test('book: время проверяет код — не по сетке, вне часов, занято (с альтернативами)', async () => {
  const h = await harness();
  const tools = h.chat('tg:1')!.tools;
  assert.equal(
    (await call(tools, 'book', { service: 'cut', start: '2026-12-15T10:10', name: 'А' })).meta
      ?.result,
    'off_grid',
  );
  assert.equal(
    (await call(tools, 'book', { service: 'cut', start: '2026-12-19T10:00', name: 'А' })).meta
      ?.result,
    'outside_hours',
  );
  assert.equal(
    (await call(tools, 'book', { service: 'cut', start: 'завтра в 10', name: 'А' })).meta?.result,
    'bad_start',
  );
  h.calendar.ownerEvent(h.calendarId(), at('2026-12-16T10:00'), at('2026-12-16T11:00'));
  const taken = await call(h.chat('tg:2')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-16T10:00',
    name: 'Б',
  });
  assert.equal(taken.meta?.result, 'slot_taken');
  assert.match(taken.content, /2026-12-16T11:00/, 'предложены свободные в тот же день');
  assert.equal(h.bookings.rows.size, 0);
});

test('book: лимит IP при параллельных вызовах из разных разговоров — ровно 3', async () => {
  const h = await harness({ settings: workerSettings({ perCustomerActive: 1 }) });
  const ip = '198.51.100.50';
  const times = ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00'];
  const results = await Promise.all(
    times.map((time, i) =>
      call(h.chat(`v_web00000000p${i}`, `conv-p${i}`, ip)!.tools, 'book', {
        service: 'cut',
        start: `2026-12-15T${time}`,
        name: `Клиент ${i}`,
        contact: `p${i}@example.com`,
      }),
    ),
  );
  const outcomes = results.map((result) => result.meta?.result);
  assert.equal(outcomes.filter((result) => result === 'confirmed').length, 3, outcomes.join(','));
  assert.equal(outcomes.filter((result) => result === 'too_many_bookings').length, 3);
  assert.equal(h.bookings.rows.size, 3);
});

test('book: несостоявшаяся запись место в лимите IP не занимает', async () => {
  const h = await harness({ settings: workerSettings({ perCustomerActive: 1 }) });
  const ip = '198.51.100.60';
  // Время занято владельцем: три отказа slot_taken с одного IP из разных разговоров.
  h.calendar.ownerEvent(h.calendarId(), at('2026-12-15T10:00'), at('2026-12-15T11:00'));
  for (let i = 0; i < 3; i += 1) {
    const taken = await call(h.chat(`v_web00000000t${i}`, `conv-t${i}`, ip)!.tools, 'book', {
      service: 'cut',
      start: '2026-12-15T10:00',
      name: 'А',
      contact: `t${i}@example.com`,
    });
    assert.equal(taken.meta?.result, 'slot_taken');
  }
  // И отказ по сетке.
  const offGrid = await call(h.chat('v_web00000000t8', 'conv-t8', ip)!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:10',
    name: 'А',
    contact: 't8@example.com',
  });
  assert.equal(offGrid.meta?.result, 'off_grid');
  for (let i = 0; i < 3; i += 1) {
    const ok = await call(h.chat(`v_web00000000s${i}`, `conv-s${i}`, ip)!.tools, 'book', {
      service: 'cut',
      start: `2026-12-15T1${i + 1}:00`,
      name: 'Б',
      contact: `s${i}@example.com`,
    });
    assert.equal(ok.meta?.result, 'confirmed');
  }
});

test('book: лимит IP — 3 записи в час с одного адреса, 4-я передаётся человеку; IP нигде не хранится', async () => {
  const h = await harness({ settings: workerSettings({ perCustomerActive: 1 }) });
  const ip = '198.51.100.23';
  const times = ['10:00', '11:00', '12:00', '13:00'];
  for (let i = 0; i < 3; i += 1) {
    const result = await call(h.chat(`v_web000000000${i}`, `conv-${i}`, ip)!.tools, 'book', {
      service: 'cut',
      start: `2026-12-15T${times[i]}`,
      name: `Клиент ${i}`,
      contact: `c${i}@example.com`,
    });
    assert.equal(result.meta?.result, 'confirmed');
  }
  const fourth = await call(h.chat('v_web0000000009', 'conv-9', ip)!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T13:00',
    name: 'Клиент 4',
    contact: 'c4@example.com',
  });
  assert.equal(fourth.meta?.result, 'too_many_bookings');
  assert.equal(fourth.escalate?.reason, 'customer_asks_human');
  assert.equal(h.bookings.rows.size, 3);
  // Другой адрес — можно.
  const other = await call(h.chat('v_web0000000008', 'conv-8', '198.51.100.99')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T13:00',
    name: 'Клиент 5',
    contact: 'c5@example.com',
  });
  assert.equal(other.meta?.result, 'confirmed');
  // Через час — снова можно.
  h.advance(HOUR + 1000);
  const later = await call(h.chat('v_web0000000007', 'conv-7', ip)!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T14:00',
    name: 'Клиент 6',
    contact: 'c6@example.com',
  });
  assert.equal(later.meta?.result, 'confirmed');
  await h.runtime.sync.drain();
  const stored = JSON.stringify([
    ...h.bookings.rows.values(),
    ...h.journal.executions.values(),
    ...h.journal.effects.values(),
    h.logs,
  ]);
  assert.ok(
    !stored.includes(ip) && !stored.includes('198.51.100.99'),
    'IP не попал ни в строку, ни в журнал, ни в лог',
  );
});

test('book: не больше 3 вызовов за разговор в час', async () => {
  const h = await harness();
  const tools = h.chat('tg:1')!.tools;
  for (let i = 0; i < 3; i += 1) {
    const result = await call(tools, 'book', {
      service: 'cut',
      start: '2026-12-15T10:10',
      name: 'А',
    });
    assert.equal(result.meta?.result, 'off_grid');
  }
  const fourth = await call(tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'А',
  });
  assert.equal(fourth.meta?.result, 'too_many_attempts');
  assert.ok(fourth.escalate);
});

test('book: дневной предел автозаписей — передача человеку и одно уведомление в день', async () => {
  const h = await harness({
    settings: workerSettings({
      confirm: { create: 'auto', change: 'auto_before', changeBeforeHours: 24, autoPerDay: 1 },
    }),
  });
  assert.equal(
    (
      await call(h.chat('tg:1')!.tools, 'book', {
        service: 'cut',
        start: '2026-12-15T10:00',
        name: 'А',
      })
    ).meta?.result,
    'confirmed',
  );
  for (const visitor of ['tg:2', 'tg:3']) {
    const capped = await call(h.chat(visitor)!.tools, 'book', {
      service: 'cut',
      start: '2026-12-15T12:00',
      name: 'Б',
    });
    assert.equal(capped.meta?.result, 'daily_cap');
    assert.ok(capped.escalate);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.notices, ['daily_cap']);
  assert.equal(h.bookings.rows.size, 1);
});

test('book: не больше perCustomerActive будущих записей у клиента', async () => {
  const h = await harness({ settings: workerSettings({ perCustomerActive: 1 }) });
  assert.equal(
    (
      await call(h.chat('tg:1', 'a')!.tools, 'book', {
        service: 'cut',
        start: '2026-12-15T10:00',
        name: 'А',
      })
    ).meta?.result,
    'confirmed',
  );
  const second = await call(h.chat('tg:1', 'b')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-16T10:00',
    name: 'А',
  });
  assert.equal(second.meta?.result, 'customer_limit');
});

// ─── Перенос и отмена клиентом ────────────────────────────────────────────────────────────────

test('reschedule и cancel: только свои записи; ближе 24 часов — через человека', async () => {
  const h = await harness();
  const mine = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-16T10:00',
    name: 'А',
  });
  const soon = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-14T18:00',
    name: 'А',
  });
  const theirs = await call(h.chat('tg:2')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-17T10:00',
    name: 'Б',
  });
  await h.runtime.sync.drain();

  const list = await call(h.chat('tg:1')!.tools, 'my_bookings', {});
  assert.match(list.content, new RegExp(String(mine.meta?.bookingId)));
  assert.doesNotMatch(list.content, new RegExp(String(theirs.meta?.bookingId)));

  const stranger = await call(h.chat('tg:1')!.tools, 'cancel', { booking: theirs.meta?.bookingId });
  assert.equal(stranger.meta?.result, 'not_found');
  const close = await call(h.chat('tg:1')!.tools, 'reschedule', {
    booking: soon.meta?.bookingId,
    start: '2026-12-16T12:00',
  });
  assert.equal(close.meta?.result, 'reschedule_needs_owner');
  assert.ok(close.escalate);
  const closeCancel = await call(h.chat('tg:1')!.tools, 'cancel', {
    booking: soon.meta?.bookingId,
  });
  assert.equal(closeCancel.meta?.result, 'cancel_needs_owner');

  // Граница: ровно за 24 часа — ещё через человека, за 24 ч 30 мин — сам.
  const edge = await call(h.chat('tg:3')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'В',
  });
  h.advance(at('2026-12-14T10:00') - h.now());
  assert.equal(
    (await call(h.chat('tg:3')!.tools, 'cancel', { booking: edge.meta?.bookingId })).meta?.result,
    'cancel_needs_owner',
  );
  h.advance(-30 * 60_000);
  assert.equal(
    (await call(h.chat('tg:3')!.tools, 'cancel', { booking: edge.meta?.bookingId })).meta?.result,
    'cancelled',
  );

  const moved = await call(h.chat('tg:1')!.tools, 'reschedule', {
    booking: mine.meta?.bookingId,
    start: '2026-12-16T12:00',
  });
  assert.equal(moved.meta?.result, 'rescheduled');
  await h.runtime.sync.drain();
  const events = h.events();
  assert.equal(
    events.find((event) => event.id === mine.meta?.bookingId)?.status,
    'cancelled',
    'старое событие отменено',
  );
  assert.equal(
    events.find((event) => event.id === moved.meta?.bookingId)?.status,
    'confirmed',
    'новое событие с новым id',
  );
  assert.equal(h.bookings.rows.get(String(mine.meta?.bookingId))?.status, 'rescheduled');
});

test('change=owner: инструментов переноса и отмены нет', async () => {
  const h = await harness({
    settings: workerSettings({
      confirm: { create: 'auto', change: 'owner', changeBeforeHours: 24, autoPerDay: 20 },
    }),
  });
  assert.deepEqual(names(h.chat('tg:1')?.tools), ['free_slots', 'book', 'my_bookings']);
});

// ─── Копия в Google ───────────────────────────────────────────────────────────────────────────

test('синхронизация: событие с id записи; повтор (409) — тоже успех', async () => {
  const h = await harness();
  const booked = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'Анна',
    contact: '+79161234567',
  });
  await h.runtime.sync.drain();
  const id = String(booked.meta?.bookingId);
  const event = h.events().find((item) => item.id === id);
  assert.equal(event?.status, 'confirmed');
  assert.match(event!.summary, /Стрижка/);
  assert.equal(h.bookings.rows.get(id)?.calendarSynced, true);
  const execution = h.journal.executions.get(`booking:${id}:create`);
  assert.equal(execution?.status, 'succeeded');
  assert.equal(execution?.authorizedBy, 'risk_low');

  // Событие уже есть (вставка прошла, ответ не дошёл до прежнего процесса): 409 — успех.
  const second = await call(h.chat('tg:2')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T12:00',
    name: 'Б',
  });
  const secondId = String(second.meta?.bookingId);
  await h.runtime.sync.drain();
  h.calendar.events.get(h.calendarId())!.get(secondId)!.status = 'confirmed';
  h.journal.executions.delete(`booking:${secondId}:create`);
  for (const [key, effect] of h.journal.effects)
    if (effect.executionId === `booking:${secondId}:create`) h.journal.effects.delete(key);
  h.bookings.rows.set(secondId, { ...h.bookings.rows.get(secondId)!, calendarSynced: false });
  await h.runtime.sweep();
  assert.equal(h.journal.executions.get(`booking:${secondId}:create`)?.status, 'succeeded');
  assert.equal(h.bookings.rows.get(secondId)?.calendarSynced, true);
});

test('синхронизация: обрыв после запроса — исход неизвестен, сверка по id', async () => {
  const h = await harness();
  h.calendar.failures.push({ match: 'POST /calendars/cal0', mode: 'after' });
  const booked = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'А',
  });
  await h.runtime.sync.drain();
  const id = String(booked.meta?.bookingId);
  const effect = [...h.journal.effects.values()].find(
    (item) => item.executionId === `booking:${id}:create`,
  );
  assert.equal(effect?.status, 'unknown');
  assert.equal(h.bookings.rows.get(id)?.calendarSynced, false);
  await h.runtime.sweep();
  assert.equal(h.journal.executions.get(`booking:${id}:create`)?.status, 'succeeded');
  assert.equal(h.bookings.rows.get(id)?.calendarSynced, true);
  assert.equal(h.events().filter((item) => item.id === id).length, 1, 'событие одно');
});

test('синхронизация: обрыв до Google и отмена клиентом — вставки нет, отмена после неё', async () => {
  const h = await harness();
  h.calendar.failures.push({ match: 'POST /calendars/cal0', mode: 'throw' });
  const booked = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-16T10:00',
    name: 'А',
  });
  await h.runtime.sync.drain();
  const id = String(booked.meta?.bookingId);
  const cancelled = await call(h.chat('tg:1')!.tools, 'cancel', { booking: id });
  assert.equal(cancelled.meta?.result, 'cancelled');
  await h.runtime.sync.drain();
  assert.equal(
    h.journal.executions.has(`booking:${id}:cancel`),
    false,
    'отмена ждёт исхода вставки',
  );
  // Сверка: события нет → повтор вставки → запись уже отменена → superseded → отмена.
  await h.runtime.sweep();
  await h.runtime.sync.drain();
  await h.runtime.sweep();
  await h.runtime.sync.drain();
  assert.equal(
    h.events().filter((item) => item.id === id && item.status === 'confirmed').length,
    0,
  );
  assert.equal(h.journal.executions.get(`booking:${id}:cancel`)?.status, 'succeeded');
  assert.equal(
    h.journal.executions.get(`booking:${id}:cancel`)?.authorizedBy,
    'standing_permission:booking.change',
  );
  assert.equal(h.bookings.rows.get(id)?.calendarSynced, true);
});

test('синхронизация: Google отозвал доступ — сбой без повторов и одно уведомление', async () => {
  const h = await harness({ tokens: 'reconnect_required' });
  for (const [visitor, time] of [
    ['tg:1', '10:00'],
    ['tg:2', '12:00'],
  ]) {
    const result = await call(h.chat(visitor)!.tools, 'book', {
      service: 'cut',
      start: `2026-12-15T${time}`,
      name: 'А',
    });
    assert.equal(
      result.meta?.result,
      'confirmed',
      'клиента записывают и без Google: время держит Ketner',
    );
  }
  await h.runtime.sync.drain();
  assert.deepEqual(h.notices, ['reconnect_required']);
  const effects = [...h.journal.effects.values()];
  assert.equal(effects.length, 2);
  assert.ok(
    effects.every((effect) => effect.status === 'failed' && effect.resultMeta.retry === false),
  );
  assert.ok(h.logs.some((line) => line.includes('занятость в Google не прочитана')));
});

test('синхронизация: 429 — повтор по паузе', async () => {
  const h = await harness();
  h.calendar.failures.push({
    match: 'POST /calendars/cal0',
    status: 429,
    reason: 'rateLimitExceeded',
  });
  const booked = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'А',
  });
  await h.runtime.sync.drain();
  const id = String(booked.meta?.bookingId);
  await h.runtime.sweep();
  assert.equal(
    h.journal.executions.get(`booking:${id}:create`)?.status,
    'running',
    'пауза ещё не прошла',
  );
  h.advance(61_000);
  await h.runtime.sweep();
  assert.equal(h.journal.executions.get(`booking:${id}:create`)?.status, 'succeeded');
});

// ─── Владелец ─────────────────────────────────────────────────────────────────────────────────

const body = (settings: WorkerSettings) => {
  const { calendar: _calendar, ...rest } = settings;
  return rest;
};

test('владелец: включение — что мешает; затем «Записи Ketner» создаются один раз', async () => {
  const none = await harness({ settings: null, google: 'none', platform: false });
  const view = await none.runtime.view(USER, SOLUTION);
  assert.equal(view?.settings.enabled, false);
  assert.equal(view?.settings.confirm.change, 'auto_before');
  const refused = await none.runtime.save(
    USER,
    SOLUTION,
    body(workerSettings({ services: [] })),
    'ru',
  );
  assert.ok(!refused.ok);
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.problems, ['not_platform', 'google_not_connected', 'no_services']);
  const invalid = await none.runtime.save(
    USER,
    SOLUTION,
    { ...body(workerSettings()), slotStepMinutes: 7 },
    'ru',
  );
  assert.ok(!invalid.ok);
  assert.equal(invalid.code, 'validation_failed');
  // Выключенным сохранить можно и без Google.
  assert.ok(
    (await none.runtime.save(USER, SOLUTION, body(workerSettings({ enabled: false })), 'ru')).ok,
  );

  const h = await harness({ settings: null });
  const saved = await h.runtime.save(USER, SOLUTION, body(workerSettings()), 'ru');
  assert.ok(saved.ok);
  const calendarId = h.solution().bot?.worker?.calendar?.id;
  assert.ok(calendarId);
  assert.equal(h.calendar.calendars.get(calendarId)?.summary, 'Записи Ketner');
  assert.equal(h.calendar.calendars.get(calendarId)?.timeZone, MSK);
  // Повторное сохранение (и попытка прислать свой календарь) — тот же календарь.
  const again = await h.runtime.save(
    USER,
    SOLUTION,
    { ...body(workerSettings({ bufferMinutes: 10 })) },
    'ru',
  );
  assert.ok(again.ok);
  assert.equal(h.solution().bot?.worker?.calendar?.id, calendarId);
  assert.equal(h.calendar.calendars.size, 1);
  const injected = await h.runtime.save(
    USER,
    SOLUTION,
    { ...body(workerSettings()), calendar: { id: 'x@group.calendar.google.com' } },
    'ru',
  );
  assert.ok(!injected.ok);
  // Календарь удалили в Google — при включении создаётся новый.
  h.calendar.calendars.delete(calendarId);
  assert.ok((await h.runtime.save(USER, SOLUTION, body(workerSettings()), 'ru')).ok);
  assert.notEqual(h.solution().bot?.worker?.calendar?.id, calendarId);
});

test('владелец: удаление — понятные отказы 409, не 500; отмена владельцем; перенос в ожидании отклоняется', async () => {
  const h = await harness();
  const booked = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-16T10:00',
    name: 'А',
  });
  const id = String(booked.meta?.bookingId);
  await h.runtime.sync.drain();

  const upcoming = await h.runtime.remove(USER, SOLUTION, id, 'ru');
  assert.ok(!upcoming.ok);
  assert.equal(upcoming.status, 409);
  assert.equal(upcoming.code, 'cancel_first');
  assert.match(upcoming.message, /Сначала отмените/);

  // Отмена владельцем; пока она не записана в Google — удалить нельзя.
  h.calendar.failures.push({
    match: `PATCH /calendars/cal0`,
    status: 429,
    reason: 'rateLimitExceeded',
  });
  const cancelled = await h.runtime.cancel(USER, SOLUTION, id, 'ru');
  assert.ok(cancelled.ok);
  await h.runtime.sync.drain();
  const pending = await h.runtime.remove(USER, SOLUTION, id, 'ru');
  assert.ok(!pending.ok);
  assert.equal(pending.code, 'calendar_pending');
  assert.match(pending.message, /через минуту/);
  h.advance(61_000);
  await h.runtime.sweep();
  assert.equal(h.events().find((event) => event.id === id)?.status, 'cancelled');
  const removed = await h.runtime.remove(USER, SOLUTION, id, 'ru');
  assert.deepEqual(removed, { ok: true, declinedReschedule: false, message: 'Запись удалена.' });
  assert.equal((await h.runtime.remove(USER, SOLUTION, id, 'ru')).ok, false);
  assert.equal(
    ((await h.runtime.remove(USER, SOLUTION, id, 'ru')) as { status: number }).status,
    404,
  );

  // Прошедшая запись с ожидающим переносом (строки «ждёт владельца» — шаг 4; здесь — прямо в хранилище).
  const past = await call(h.chat('tg:2')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'Б',
  });
  const pastId = String(past.meta?.bookingId);
  await h.runtime.sync.drain();
  const pendingId = 'bk' + '7'.repeat(24);
  const old = h.bookings.rows.get(pastId)!;
  h.bookings.rows.set(pendingId, {
    ...old,
    id: pendingId,
    status: 'awaiting_owner',
    rescheduledFrom: pastId,
    pendingChange: 'reschedule',
    decisionUntil: new Date(h.now() + 4 * 24 * HOUR).toISOString(),
    startsAt: new Date(at('2026-12-18T10:00')).toISOString(),
    endsAt: new Date(at('2026-12-18T11:00')).toISOString(),
  });
  h.advance(at('2026-12-15T12:00') - h.now());
  const withPending = await h.runtime.remove(USER, SOLUTION, pastId, 'ru');
  assert.ok(withPending.ok);
  assert.equal(withPending.declinedReschedule, true);
  assert.match(withPending.message, /Ожидавший её перенос отклонён/);
  assert.equal(h.bookings.rows.get(pendingId)?.status, 'declined');

  // Чужое решение и чужая запись — 404.
  assert.equal(
    ((await h.runtime.remove('someone-else', SOLUTION, pastId, 'ru')) as { status: number }).status,
    404,
  );
  assert.equal(
    ((await h.runtime.cancel('someone-else', SOLUTION, pendingId, 'ru')) as { status: number })
      .status,
    404,
  );
});

test('обход: раз в сутки удаляются записи старше 180 дней', async () => {
  const h = await harness();
  const booked = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-15T10:00',
    name: 'А',
  });
  await h.runtime.sync.drain();
  await h.runtime.sweep();
  h.advance(182 * 24 * HOUR);
  await h.runtime.sweep();
  assert.equal(h.bookings.rows.has(String(booked.meta?.bookingId)), false);
  assert.ok(h.logs.some((line) => line.includes('срок хранения: удалено записей 1')));
});

test('владелец: копия в Google не удалась — «failed» в списке, «Записать в календарь» дописывает', async () => {
  const h = await harness({ tokens: 'reconnect_required' });
  const booked = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-16T10:00',
    name: 'А',
  });
  const id = String(booked.meta?.bookingId);
  await h.runtime.sync.drain();
  const before = await h.runtime.list(USER, SOLUTION);
  assert.equal(before?.calendar[id], 'failed');

  // Подключение помечено «переподключить» — повтор не начинается, понятный отказ.
  const connection = h.connections.activeOf(USER, 'google')!;
  await h.connections.update(connection.id, { status: 'reconnect_required' });
  const refused = await h.runtime.resync(USER, SOLUTION, id, 'ru');
  assert.ok(!refused.ok);
  assert.equal(refused.code, 'google_reconnect');
  assert.equal(refused.status, 409);

  // Владелец переподключил Google — дописывается.
  await h.connections.update(connection.id, { status: 'connected' });
  h.setTokens('refreshed');
  const retried = await h.runtime.resync(USER, SOLUTION, id, 'ru');
  assert.ok(retried.ok);
  assert.equal(retried.result, 'retrying');
  assert.equal(retried.calendar, 'synced');
  assert.equal(h.events().find((event) => event.id === id)?.status, 'confirmed');
  assert.equal((await h.runtime.list(USER, SOLUTION))?.calendar[id], 'synced');
  const again = await h.runtime.resync(USER, SOLUTION, id, 'ru');
  assert.ok(again.ok);
  assert.equal(again.result, 'synced');
  assert.equal(
    ((await h.runtime.resync('someone-else', SOLUTION, id, 'ru')) as { status: number }).status,
    404,
  );
});

test('владелец: копия ждёт повтора — «pending»; «Записать в календарь» повторяет сразу', async () => {
  const h = await harness();
  h.calendar.failures.push({
    match: 'POST /calendars/cal0',
    status: 429,
    reason: 'rateLimitExceeded',
  });
  const booked = await call(h.chat('tg:1')!.tools, 'book', {
    service: 'cut',
    start: '2026-12-16T10:00',
    name: 'А',
  });
  const id = String(booked.meta?.bookingId);
  await h.runtime.sync.drain();
  assert.equal((await h.runtime.list(USER, SOLUTION))?.calendar[id], 'pending');
  const retried = await h.runtime.resync(USER, SOLUTION, id, 'ru');
  assert.ok(retried.ok);
  assert.equal(
    retried.result,
    'retrying',
    'не окончательный сбой — повтор сразу, без ожидания паузы',
  );
  assert.equal((await h.runtime.list(USER, SOLUTION))?.calendar[id], 'synced');
});
