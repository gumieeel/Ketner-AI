import assert from 'node:assert/strict';
import { test } from 'node:test';

import { reminderText } from './notices.js';
import { reminderPlan, reminderStatusOf } from './reminders.js';
import { parseLocalStamp } from './slots.js';
import type { Booking } from './store.js';

const MSK = 'Europe/Moscow';
const BERLIN = 'Europe/Berlin';
const at = (stamp: string, zone = MSK) => parseLocalStamp(stamp, zone)!;
const rule = (patch: Partial<{ enabled: boolean; hour: number; timeZone: string }> = {}) => ({
  enabled: true,
  hour: 18,
  timeZone: MSK,
  ...patch,
});

test('срок напоминания: накануне в заданный час по поясу бизнеса', () => {
  const now = at('2026-12-14T08:00');
  assert.deepEqual(reminderPlan(at('2026-12-15T10:00'), rule(), now), {
    status: 'scheduled',
    at: at('2026-12-14T18:00'),
  });
  // Визит в 00:30 — накануне в 9:00, а не в тот же день.
  assert.deepEqual(reminderPlan(at('2026-12-16T00:30'), rule({ hour: 9 }), now), {
    status: 'scheduled',
    at: at('2026-12-15T09:00'),
  });
  // Через месяц и границу года.
  assert.deepEqual(reminderPlan(at('2027-01-01T12:00'), rule({ hour: 20 }), now), {
    status: 'scheduled',
    at: at('2026-12-31T20:00'),
  });
});

test('срок напоминания: выключено — none; момент прошёл или до визита меньше часа — skipped_late', () => {
  const now = at('2026-12-14T19:00');
  assert.deepEqual(reminderPlan(at('2026-12-15T10:00'), rule({ enabled: false }), now), {
    status: 'none',
  });
  assert.deepEqual(reminderPlan(at('2026-12-15T10:00'), null, now), { status: 'none' });
  assert.deepEqual(reminderPlan(at('2026-12-15T10:00'), rule(), now), { status: 'skipped_late' });
  // До визита меньше часа — уже поздно, даже если правило иначе дало бы срок.
  assert.deepEqual(reminderPlan(at('2026-12-15T10:00'), rule(), at('2026-12-15T09:30')), {
    status: 'skipped_late',
  });
});

test('срок напоминания: в сутки перевода стрелок — по местному времени после перевода', () => {
  // В Берлине 29 марта 2026 в 02:00 стрелки переводят на 03:00; 18:00 этого дня — уже UTC+2.
  const plan = reminderPlan(
    at('2026-03-30T10:00', BERLIN),
    rule({ timeZone: BERLIN }),
    at('2026-03-28T10:00', BERLIN),
  );
  assert.deepEqual(plan, { status: 'scheduled', at: at('2026-03-29T18:00', BERLIN) });
  assert.equal(new Date(at('2026-03-29T18:00', BERLIN)).toISOString(), '2026-03-29T16:00:00.000Z');
});

test('итог отправки → статус напоминания', () => {
  assert.equal(reminderStatusOf('sent'), 'sent');
  assert.equal(reminderStatusOf('outside_window'), 'skipped_window');
  assert.equal(reminderStatusOf('web'), 'skipped_no_channel');
  assert.equal(reminderStatusOf('no_conversation'), 'skipped_no_channel');
  assert.equal(reminderStatusOf('no_channel'), 'skipped_no_channel');
  assert.equal(reminderStatusOf('stopped'), 'skipped_no_channel');
  assert.equal(reminderStatusOf('late'), 'skipped_late');
  assert.equal(reminderStatusOf('not_needed'), 'none');
  assert.equal(reminderStatusOf('blocked'), 'failed');
  assert.equal(reminderStatusOf('forbidden'), 'failed');
  assert.equal(reminderStatusOf('network'), 'failed');
});

test('текст напоминания: шаблон, «завтра» / «сегодня» по дням бизнеса, без имени и контакта', () => {
  const booking = {
    startsAt: new Date(at('2026-12-15T10:00')).toISOString(),
    serviceName: 'Стрижка',
    customerName: 'Анна Иванова',
    customerContact: '+79161234567',
  } as Booking;
  assert.equal(
    reminderText(booking, MSK, 'ru', at('2026-12-14T18:00')),
    'Напоминаем: завтра, вт, 15 дек, 10:00 — Стрижка. Перенести или отменить — напишите здесь.',
  );
  assert.equal(
    reminderText(booking, MSK, 'ru', at('2026-12-15T07:00')),
    'Напоминаем: сегодня, вт, 15 дек, 10:00 — Стрижка. Перенести или отменить — напишите здесь.',
  );
  assert.equal(
    reminderText(booking, MSK, 'en', at('2026-12-14T18:00')),
    'Reminder: tomorrow, Tue 15 Dec, 10:00 — Стрижка. To reschedule or cancel, just reply here.',
  );
  // 23:30 по UTC — уже 15-е в Москве: «сегодня», а не «завтра».
  assert.match(reminderText(booking, MSK, 'ru', Date.parse('2026-12-14T21:30:00Z')), /сегодня/);
});
