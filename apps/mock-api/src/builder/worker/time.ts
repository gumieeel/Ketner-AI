/**
 * Время бизнеса по часовому поясу IANA без сторонних библиотек: стенные часы через Intl, обратный
 * перевод — подбором смещения (переход на летнее время учтён).
 */

import { WEEKDAYS, type Weekday } from './settings.js';

export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let value = formatters.get(timeZone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, value);
  }
  return value;
}

/** Стенные часы момента `ms` в поясе `timeZone`. */
export function wallTime(ms: number, timeZone: string): WallTime & { second: number } {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/** Смещение пояса в момент `ms`, мс (стенные часы минус UTC). */
export function zoneOffset(ms: number, timeZone: string): number {
  const wall = wallTime(ms, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Часовой пояс по времени со смещением (`…+05:00`): первый из предложенных, где смещение в этот
 * момент такое же; иначе — пояс с постоянным смещением. Не разобрали — null.
 */
export function zoneFor(
  datetime: string,
  candidates: Array<string | null | undefined>,
): string | null {
  const ms = Date.parse(datetime);
  const match = /([+-])(\d{2}):?(\d{2})$/.exec(datetime);
  if (!match || Number.isNaN(ms)) return null;
  const minutes = (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
  const same = (zone: string) => zoneOffset(ms, zone) === minutes * 60_000;
  const known = candidates.find((zone) => zone && same(zone));
  if (known) return known;
  // У Etc/GMT знак обратный: Etc/GMT-5 — это UTC+5. Получасовые смещения ищем среди всех поясов.
  return minutes % 60 === 0
    ? `Etc/GMT${minutes > 0 ? '-' : '+'}${Math.abs(minutes / 60)}`
    : (Intl.supportedValuesOf('timeZone').find(same) ?? null);
}

/**
 * Момент для стенных часов в поясе. Несуществующее время (час перевода стрелок вперёд) — null;
 * время, которое бывает дважды (перевод назад), — первое из двух.
 */
export function fromWallTime(wall: WallTime, timeZone: string): number | null {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const candidates = new Set<number>();
  for (const probe of [guess - 36 * 3_600_000, guess, guess + 36 * 3_600_000]) {
    candidates.add(guess - zoneOffset(probe, timeZone));
  }
  const matching = [...candidates]
    .filter((ms) => {
      const back = wallTime(ms, timeZone);
      return (
        back.year === wall.year &&
        back.month === wall.month &&
        back.day === wall.day &&
        back.hour === wall.hour &&
        back.minute === wall.minute
      );
    })
    .sort((a, b) => a - b);
  return matching[0] ?? null;
}

/** День «ГГГГ-ММ-ДД» → части; неверная дата — null. */
export function parseDay(value: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function formatDay(day: { year: number; month: number; day: number }): string {
  return `${String(day.year).padStart(4, '0')}-${String(day.month).padStart(2, '0')}-${String(day.day).padStart(2, '0')}`;
}

/** Следующий календарный день. */
export function addDays(
  day: { year: number; month: number; day: number },
  count: number,
): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(day.year, day.month - 1, day.day + count));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

/** День недели календарной даты (от пояса не зависит). */
export function weekdayOf(day: { year: number; month: number; day: number }): Weekday {
  const index = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
  return WEEKDAYS[(index + 6) % 7];
}

/** Дней между датами (b − a). */
export function daysBetween(
  a: { year: number; month: number; day: number },
  b: { year: number; month: number; day: number },
): number {
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000,
  );
}

/** Начало суток бизнеса, в которые попадает момент `ms`. */
export function businessDayStart(ms: number, timeZone: string): number {
  const wall = wallTime(ms, timeZone);
  for (let minutes = 0; minutes <= 180; minutes += 30) {
    const start = fromWallTime(
      {
        year: wall.year,
        month: wall.month,
        day: wall.day,
        hour: Math.floor(minutes / 60),
        minute: minutes % 60,
      },
      timeZone,
    );
    if (start !== null) return start;
  }
  return ms - ((wall.hour * 60 + wall.minute) * 60 + wall.second) * 1000;
}
