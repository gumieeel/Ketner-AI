/**
 * Сетка записи (docs/AGENT_WORKER_V1.md, 5.1 и 5.2, пункт 1): слоты из рабочих часов бизнеса по его
 * часовому поясу минус занятое время. Чистые функции: занятость передаёт вызывающий.
 */

import { clockMinutes, type WorkerSettings } from './settings.js';
import {
  addDays,
  daysBetween,
  formatDay,
  fromWallTime,
  parseDay,
  wallTime,
  weekdayOf,
} from './time.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Самый длинный запрос свободного времени, дней. */
export const MAX_RANGE_DAYS = 7;
/** Слотов в ответе модели — не больше. */
export const MAX_SLOTS = 12;

export interface Busy {
  start: number;
  /** Конец занятого времени, уже с перерывом после записи. */
  end: number;
}

type GridSettings = Pick<
  WorkerSettings,
  'timeZone' | 'hours' | 'slotStepMinutes' | 'bufferMinutes' | 'minLeadHours' | 'horizonDays'
>;

export type StartProblem = 'off_grid' | 'outside_hours' | 'too_soon' | 'too_far';

/** Слоты дня: начала по сетке внутри рабочих интервалов, куда помещается услуга. */
function dayStarts(
  settings: GridSettings,
  day: { year: number; month: number; day: number },
  minutes: number,
): number[] {
  const starts: number[] = [];
  for (const interval of settings.hours[weekdayOf(day)]) {
    const from = clockMinutes(interval.from);
    const to = clockMinutes(interval.to);
    for (let at = from; at + minutes <= to; at += settings.slotStepMinutes) {
      const ms = fromWallTime(
        { ...day, hour: Math.floor(at / 60), minute: at % 60 },
        settings.timeZone,
      );
      // Переход на летнее время: такого времени в этот день нет — слот пропускается.
      if (ms === null) continue;
      // Перевод стрелок внутри слота меняет его длину по часам: конец считается по стенным часам.
      const endWall = at + minutes;
      const end =
        endWall === 24 * 60
          ? fromWallTime({ ...addDays(day, 1), hour: 0, minute: 0 }, settings.timeZone)
          : fromWallTime(
              { ...day, hour: Math.floor(endWall / 60), minute: endWall % 60 },
              settings.timeZone,
            );
      if (end === null || end <= ms) continue;
      starts.push(ms);
    }
  }
  return starts.sort((a, b) => a - b);
}

function withinLeadAndHorizon(
  settings: GridSettings,
  start: number,
  now: number,
): StartProblem | null {
  if (start < now + settings.minLeadHours * HOUR) return 'too_soon';
  if (start > now + settings.horizonDays * DAY) return 'too_far';
  return null;
}

/** Пересекается ли запись [start, start + minutes) с занятым (с перерывом после новой записи). */
export function overlapsBusy(
  start: number,
  minutes: number,
  bufferMinutes: number,
  busy: readonly Busy[],
): boolean {
  const end = start + minutes * MINUTE + bufferMinutes * MINUTE;
  return busy.some((item) => start < item.end && item.start < end);
}

/**
 * Свободные слоты услуги длительностью `minutes` в днях `fromDay`…`toDay` (включительно, по
 * часовому поясу бизнеса). Не больше `limit` первых.
 */
export function freeSlots(input: {
  settings: GridSettings;
  minutes: number;
  fromDay: string;
  toDay: string;
  busy: readonly Busy[];
  now: number;
  limit?: number;
}): { ok: true; slots: number[]; more: boolean } | { ok: false; code: 'bad_range' } {
  const from = parseDay(input.fromDay);
  const to = parseDay(input.toDay);
  if (!from || !to) return { ok: false, code: 'bad_range' };
  const span = daysBetween(from, to);
  if (span < 0 || span >= MAX_RANGE_DAYS) return { ok: false, code: 'bad_range' };
  const limit = input.limit ?? MAX_SLOTS;
  const slots: number[] = [];
  let more = false;
  for (let offset = 0; offset <= span && !more; offset += 1) {
    for (const start of dayStarts(input.settings, addDays(from, offset), input.minutes)) {
      if (withinLeadAndHorizon(input.settings, start, input.now)) continue;
      if (overlapsBusy(start, input.minutes, input.settings.bufferMinutes, input.busy)) continue;
      if (slots.length === limit) {
        more = true;
        break;
      }
      slots.push(start);
    }
  }
  return { ok: true, slots, more };
}

/** Проверка выбранного начала (5.2, пункт 1): по сетке, в рабочих часах, не рано и не далеко. */
export function checkStart(
  settings: GridSettings,
  minutes: number,
  start: number,
  now: number,
): StartProblem | null {
  const wall = wallTime(start, settings.timeZone);
  const day = { year: wall.year, month: wall.month, day: wall.day };
  const starts = dayStarts(settings, day, minutes);
  if (!starts.includes(start)) {
    const atMinute = wall.hour * 60 + wall.minute;
    const inside = settings.hours[weekdayOf(day)].some(
      (interval) =>
        atMinute >= clockMinutes(interval.from) && atMinute + minutes <= clockMinutes(interval.to),
    );
    return inside ? 'off_grid' : 'outside_hours';
  }
  return withinLeadAndHorizon(settings, start, now);
}

/** Конец записи: начало плюс длительность по стенным часам (как в сетке). */
export function endOf(
  settings: Pick<WorkerSettings, 'timeZone'>,
  start: number,
  minutes: number,
): number {
  const wall = wallTime(start, settings.timeZone);
  const at = wall.hour * 60 + wall.minute + minutes;
  const day = addDays(
    { year: wall.year, month: wall.month, day: wall.day },
    Math.floor(at / (24 * 60)),
  );
  const rest = at % (24 * 60);
  return (
    fromWallTime({ ...day, hour: Math.floor(rest / 60), minute: rest % 60 }, settings.timeZone) ??
    start + minutes * MINUTE
  );
}

/** «пт 13 дек, 15:30» / «Fri 13 Dec, 15:30» по часовому поясу бизнеса. */
export function formatSlot(ms: number, timeZone: string, language: 'ru' | 'en'): string {
  const locale = language === 'en' ? 'en-GB' : 'ru-RU';
  const date = new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(new Date(ms));
  const time = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
  return `${date.replace(/\.$/, '')}, ${time}`;
}

/** Местное время слота для модели: «2026-12-18T15:30» (без смещения: модель передаёт его обратно). */
export function localStamp(ms: number, timeZone: string): string {
  const wall = wallTime(ms, timeZone);
  return `${formatDay(wall)}T${String(wall.hour).padStart(2, '0')}:${String(wall.minute).padStart(2, '0')}`;
}

/** «2026-12-18T15:30» по часовому поясу бизнеса → момент; неверное или несуществующее — null. */
export function parseLocalStamp(value: string, timeZone: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const day = parseDay(match[1]);
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (!day || hour > 23 || minute > 59) return null;
  return fromWallTime({ ...day, hour, minute }, timeZone);
}
