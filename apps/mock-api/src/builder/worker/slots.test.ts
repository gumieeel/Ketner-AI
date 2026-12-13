import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  defaultWorkerSettings,
  workerSettingsBodySchema,
  type WorkerSettings,
} from './settings.js';
import { checkStart, endOf, freeSlots, localStamp, parseLocalStamp } from './slots.js';
import { businessDayStart, fromWallTime } from './time.js';

const HOUR = 3_600_000;
const MSK = 'Europe/Moscow';

function settings(patch: Partial<WorkerSettings> = {}): WorkerSettings {
  return { ...defaultWorkerSettings(MSK), minLeadHours: 0, ...patch };
}

const stamps = (slots: number[], tz = MSK) => slots.map((ms) => localStamp(ms, tz));

// Понедельник 14 декабря 2026, 08:00 по Москве.
const NOW = Date.parse('2026-12-14T05:00:00Z');

test('слоты: сетка внутри рабочих часов, услуга помещается до конца дня', () => {
  const result = freeSlots({
    settings: settings({ hours: { ...settings().hours, mon: [{ from: '10:00', to: '12:00' }] } }),
    minutes: 60,
    fromDay: '2026-12-14',
    toDay: '2026-12-14',
    busy: [],
    now: NOW,
  });
  assert.ok(result.ok);
  assert.deepEqual(stamps(result.slots), [
    '2026-12-14T10:00',
    '2026-12-14T10:30',
    '2026-12-14T11:00',
  ]);
  assert.equal(result.more, false);
});

test('слоты: занятость с перерывом после записи и перерыв новой записи', () => {
  const s = settings({
    hours: { ...settings().hours, mon: [{ from: '10:00', to: '13:00' }] },
    bufferMinutes: 15,
  });
  const busyStart = fromWallTime({ year: 2026, month: 12, day: 14, hour: 11, minute: 0 }, MSK)!;
  // Чужая запись 11:00–11:30 + перерыв 15 мин → занято до 11:45.
  const busy = [{ start: busyStart, end: busyStart + 45 * 60_000 }];
  const result = freeSlots({
    settings: s,
    minutes: 30,
    fromDay: '2026-12-14',
    toDay: '2026-12-14',
    busy,
    now: NOW,
  });
  assert.ok(result.ok);
  // 10:30 + 30 мин + перерыв 15 → до 11:15, пересекается; 11:30 внутри занятого; 12:00 свободно.
  assert.deepEqual(stamps(result.slots), [
    '2026-12-14T10:00',
    '2026-12-14T12:00',
    '2026-12-14T12:30',
  ]);
});

test('слоты: не раньше minLeadHours, не дальше horizonDays, лимит и more', () => {
  const s = settings({ minLeadHours: 3, horizonDays: 1 });
  const today = freeSlots({
    settings: s,
    minutes: 30,
    fromDay: '2026-12-14',
    toDay: '2026-12-14',
    busy: [],
    now: NOW,
  });
  assert.ok(today.ok);
  assert.equal(localStamp(today.slots[0], MSK), '2026-12-14T11:00');
  const late = freeSlots({
    settings: s,
    minutes: 30,
    fromDay: '2026-12-16',
    toDay: '2026-12-16',
    busy: [],
    now: NOW,
  });
  assert.ok(late.ok);
  assert.deepEqual(late.slots, []);
  const limited = freeSlots({
    settings: settings(),
    minutes: 30,
    fromDay: '2026-12-14',
    toDay: '2026-12-15',
    busy: [],
    now: NOW,
    limit: 4,
  });
  assert.ok(limited.ok);
  assert.equal(limited.slots.length, 4);
  assert.equal(limited.more, true);
});

test('слоты: выходной пуст; диапазон больше недели или наоборот — bad_range', () => {
  const weekend = freeSlots({
    settings: settings(),
    minutes: 30,
    fromDay: '2026-12-19',
    toDay: '2026-12-20',
    busy: [],
    now: NOW,
  });
  assert.ok(weekend.ok);
  assert.deepEqual(weekend.slots, []);
  for (const [fromDay, toDay] of [
    ['2026-12-14', '2026-12-21'],
    ['2026-12-15', '2026-12-14'],
    ['2026-02-30', '2026-03-01'],
    ['завтра', '2026-12-14'],
  ]) {
    assert.deepEqual(
      freeSlots({ settings: settings(), minutes: 30, fromDay, toDay, busy: [], now: NOW }),
      {
        ok: false,
        code: 'bad_range',
      },
    );
  }
});

test('слоты: переход на летнее время в Нью-Йорке — несуществующего часа нет', () => {
  const tz = 'America/New_York';
  const s = settings({
    timeZone: tz,
    hours: {
      mon: [],
      tue: [],
      wed: [],
      thu: [],
      fri: [],
      sat: [],
      sun: [{ from: '01:00', to: '04:00' }],
    },
  });
  const now = Date.parse('2027-03-10T12:00:00Z');
  const result = freeSlots({
    settings: s,
    minutes: 30,
    fromDay: '2027-03-14',
    toDay: '2027-03-14',
    busy: [],
    now,
  });
  assert.ok(result.ok);
  // 02:00–02:59 не бывает; 01:30 + 30 мин кончается в несуществующие 02:00 — тоже нет.
  assert.deepEqual(stamps(result.slots, tz), [
    '2027-03-14T01:00',
    '2027-03-14T03:00',
    '2027-03-14T03:30',
  ]);
  // Между 01:00 и 03:00 по часам — один настоящий час.
  assert.equal(result.slots[1] - result.slots[0], HOUR);
  assert.equal(parseLocalStamp('2027-03-14T02:30', tz), null);
  // Обратный перевод (7 ноября 2027): 01:30 бывает дважды — берётся первое.
  const first = parseLocalStamp('2027-11-07T01:30', tz)!;
  assert.equal(new Date(first).toISOString(), '2027-11-07T05:30:00.000Z');
});

test('checkStart: off_grid, outside_hours, too_soon, too_far и подходящее время', () => {
  const s = settings({ minLeadHours: 3, horizonDays: 7 });
  const at = (stamp: string) => parseLocalStamp(stamp, MSK)!;
  assert.equal(checkStart(s, 60, at('2026-12-15T10:15'), NOW), 'off_grid');
  assert.equal(checkStart(s, 60, at('2026-12-15T18:30'), NOW), 'outside_hours');
  assert.equal(checkStart(s, 60, at('2026-12-19T12:00'), NOW), 'outside_hours');
  assert.equal(checkStart(s, 60, at('2026-12-14T10:00'), NOW), 'too_soon');
  assert.equal(checkStart(s, 60, at('2026-12-23T10:00'), NOW), 'too_far');
  assert.equal(checkStart(s, 60, at('2026-12-15T18:00'), NOW), null);
});

test('время: endOf по стенным часам, разбор местного времени, начало дня бизнеса', () => {
  const tz = 'America/New_York';
  const start = parseLocalStamp('2027-03-14T01:00', tz)!;
  // 01:00 + 120 мин по часам = 03:00 (по-настоящему прошёл один час).
  assert.equal(localStamp(endOf({ timeZone: tz }, start, 120), tz), '2027-03-14T03:00');
  assert.equal(endOf({ timeZone: MSK }, NOW, 90), NOW + 90 * 60_000);
  for (const bad of [
    '2026-12-14 10:00',
    '2026-12-14T24:00',
    '2026-13-01T10:00',
    '2026-12-14T10:60',
    '',
  ]) {
    assert.equal(parseLocalStamp(bad, MSK), null, bad);
  }
  assert.equal(new Date(businessDayStart(NOW, MSK)).toISOString(), '2026-12-13T21:00:00.000Z');
});

test('настройки: схема отвергает пересечения, повтор услуг, неизвестный пояс и лишние поля', () => {
  const { calendar: _calendar, ...body } = { ...settings(), calendar: undefined };
  const base = { ...body, services: [{ key: 'cut', name: 'Стрижка', minutes: 60 }] };
  assert.ok(workerSettingsBodySchema.safeParse(base).success);
  const bad = [
    { ...base, timeZone: 'Mars/Olympus' },
    { ...base, services: [...base.services, { key: 'cut', name: 'Ещё', minutes: 30 }] },
    { ...base, services: [{ key: 'cut', name: 'Стрижка', minutes: 62 }] },
    {
      ...base,
      hours: {
        ...base.hours,
        mon: [
          { from: '10:00', to: '13:00' },
          { from: '12:00', to: '15:00' },
        ],
      },
    },
    { ...base, hours: { ...base.hours, mon: [{ from: '24:00', to: '24:00' }] } },
    { ...base, slotStepMinutes: 20 },
    { ...base, calendar: { id: 'x' } },
  ];
  for (const value of bad)
    assert.equal(
      workerSettingsBodySchema.safeParse(value).success,
      false,
      JSON.stringify(value).slice(0, 80),
    );
  assert.ok(
    workerSettingsBodySchema.safeParse({
      ...base,
      hours: { ...base.hours, sat: [{ from: '18:00', to: '24:00' }] },
    }).success,
  );
});
