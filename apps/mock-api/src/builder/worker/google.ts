/**
 * Google Календарь агента-работника (docs/AGENT_WORKER_V1.md, 3.1, 5.1, 7): календарь «Записи
 * Ketner», занятость в нём и события записей. Разрешение — уже выданное `calendar.app.created`:
 * Ketner видит только календари, которые создал сам.
 *
 * id события — id записи (`bk` + base32hex): повторная вставка получает 409, а 409 значит «уже
 * создано». Отмена — статус `cancelled` (`events.patch`), удаления в Google нет: такое событие
 * Google хранит, и его можно вернуть.
 *
 * Ошибки — только коды: ни токен, ни тело ответа, ни имя клиента в ошибки и логи не попадают.
 */

import {
  GoogleApiError,
  googleErrorCode,
  googleErrorReason,
} from '../../n8n/google-calendar-api.js';
import type { Booking } from './store.js';
import { BOOKING_ID } from './store.js';
import type { Busy } from './slots.js';
import { fromWallTime, parseDay } from './time.js';

const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const TIMEOUT_MS = 8_000;

export { GoogleApiError };

/** Имя календаря записей. */
export function bookingCalendarName(language: 'ru' | 'en'): string {
  return language === 'en' ? 'Ketner bookings' : 'Записи Ketner';
}

async function request(
  token: string,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<{ status: number; data: unknown }> {
  let response: Response;
  try {
    response = await fetchImpl(`${CALENDAR_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new GoogleApiError('unavailable');
  }
  const data = (await response.json().catch(() => null)) as unknown;
  return { status: response.status, data };
}

function raise(status: number, data: unknown): never {
  throw new GoogleApiError(googleErrorCode(status, googleErrorReason(data)));
}

const calendarPath = (calendarId: string) => `/calendars/${encodeURIComponent(calendarId)}`;

interface GoogleEventTime {
  dateTime?: unknown;
  date?: unknown;
}

/**
 * Занятое время в «Записях Ketner» — события, которые поставил владелец (обед, отпуск). События
 * записей Ketner (id записи) не считаются: занятость по ним даёт сама таблица записей.
 */
export async function ownerBusy(
  token: string,
  calendarId: string,
  timeMin: number,
  timeMax: number,
  timeZone: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Busy[]> {
  const query = new URLSearchParams({
    timeMin: new Date(timeMin).toISOString(),
    timeMax: new Date(timeMax).toISOString(),
    singleEvents: 'true',
    showDeleted: 'false',
    maxResults: '250',
    orderBy: 'startTime',
  });
  const { status, data } = await request(
    token,
    'GET',
    `${calendarPath(calendarId)}/events?${query.toString()}`,
    undefined,
    fetchImpl,
  );
  if (status < 200 || status >= 300) raise(status, data);
  const items = (data as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const busy: Busy[] = [];
  for (const raw of items as Array<Record<string, unknown>>) {
    if (typeof raw.id === 'string' && BOOKING_ID.test(raw.id)) continue;
    if (raw.status === 'cancelled' || raw.transparency === 'transparent') continue;
    const start = eventTime(raw.start as GoogleEventTime | undefined, timeZone);
    const end = eventTime(raw.end as GoogleEventTime | undefined, timeZone);
    if (start === null || end === null || end <= start) continue;
    busy.push({ start, end });
  }
  return busy;
}

/** Время события: `dateTime` — момент; `date` (весь день) — полночь по часовому поясу бизнеса. */
function eventTime(value: GoogleEventTime | undefined, timeZone: string): number | null {
  if (typeof value?.dateTime === 'string') {
    const ms = Date.parse(value.dateTime);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value?.date === 'string') {
    const day = parseDay(value.date);
    if (!day) return null;
    // Полночи может не быть (перевод стрелок в полночь): тогда — первый час дня.
    return (
      fromWallTime({ ...day, hour: 0, minute: 0 }, timeZone) ??
      fromWallTime({ ...day, hour: 1, minute: 0 }, timeZone)
    );
  }
  return null;
}

/** Текст события для владельца: услуга, имя и контакт клиента. Участников нет — Google никому не пишет. */
export function eventSummary(
  booking: Pick<Booking, 'serviceName' | 'customerName' | 'customerContact'>,
): string {
  return [`${booking.serviceName} — ${booking.customerName}`, booking.customerContact]
    .filter(Boolean)
    .join(', ')
    .slice(0, 400);
}

/** Событие записи. `created` — вставлено сейчас, `exists` — уже было (409, повтор после обрыва). */
export async function insertBookingEvent(
  token: string,
  calendarId: string,
  booking: Pick<
    Booking,
    'id' | 'serviceName' | 'customerName' | 'customerContact' | 'startsAt' | 'endsAt'
  >,
  timeZone: string,
  fetchImpl: typeof fetch = fetch,
): Promise<'created' | 'exists'> {
  const { status, data } = await request(
    token,
    'POST',
    `${calendarPath(calendarId)}/events?sendUpdates=none`,
    {
      id: booking.id,
      summary: eventSummary(booking),
      description: 'Ketner',
      start: { dateTime: booking.startsAt, timeZone },
      end: { dateTime: booking.endsAt, timeZone },
      extendedProperties: { private: { ketnerBooking: booking.id } },
    },
    fetchImpl,
  );
  if (status === 409) return 'exists';
  if (status < 200 || status >= 300) raise(status, data);
  return 'created';
}

/**
 * Отмена события записи (`status: cancelled`). `missing` — события нет (его и не создали, или
 * владелец удалил его сам): отменять нечего.
 */
export async function cancelBookingEvent(
  token: string,
  calendarId: string,
  bookingId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<'cancelled' | 'missing'> {
  const { status, data } = await request(
    token,
    'PATCH',
    `${calendarPath(calendarId)}/events/${encodeURIComponent(bookingId)}?sendUpdates=none`,
    { status: 'cancelled' },
    fetchImpl,
  );
  if (status === 404 || status === 410) return 'missing';
  if (status < 200 || status >= 300) raise(status, data);
  return 'cancelled';
}

/** Сверка неясного исхода: статус события с id записи или null. */
export async function bookingEventStatus(
  token: string,
  calendarId: string,
  bookingId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<'confirmed' | 'cancelled' | null> {
  const { status, data } = await request(
    token,
    'GET',
    `${calendarPath(calendarId)}/events/${encodeURIComponent(bookingId)}`,
    undefined,
    fetchImpl,
  );
  if (status === 404 || status === 410) return null;
  if (status < 200 || status >= 300) raise(status, data);
  return (data as { status?: unknown } | null)?.status === 'cancelled' ? 'cancelled' : 'confirmed';
}
