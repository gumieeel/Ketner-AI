/**
 * Прямые запросы Ketner к Google Календарю (не через n8n): создать календарь «Заявки Ketner» при
 * включении шаблона и сверить неясный исход по `ketnerLeadId` (docs/N8N_GOOGLE_TEMPLATES.md, 3).
 * Разрешение `calendar.app.created` даёт доступ только к календарям, созданным этим приложением.
 *
 * Ошибки — только коды; ни токен, ни тело ответа в ошибки и логи не попадают.
 */

const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const TIMEOUT_MS = 15_000;

export type GoogleApiErrorCode =
  | 'unauthorized'
  /** 403 без лимита: разрешение снято в аккаунте Google. */
  | 'insufficient_scope'
  | 'not_found'
  | 'rate_limit'
  | 'unavailable'
  | 'rejected';

export class GoogleApiError extends Error {
  constructor(readonly code: GoogleApiErrorCode) {
    super(`Google API: ${code}`);
    this.name = 'GoogleApiError';
  }
}

/** Причины 403, при которых Google просит подождать, а не подключать заново. */
export const GOOGLE_RATE_REASONS: ReadonlySet<string> = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'dailyLimitExceeded',
]);

/** `error.errors[0].reason` из ответа Google — только буквы. */
export function googleErrorReason(body: unknown): string | null {
  const reason = (body as { error?: { errors?: { reason?: unknown }[] } } | null)?.error
    ?.errors?.[0]?.reason;
  return typeof reason === 'string' && /^[A-Za-z]{1,40}$/.test(reason) ? reason : null;
}

export function googleErrorCode(status: number, reason: string | null): GoogleApiErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 403)
    return reason && GOOGLE_RATE_REASONS.has(reason) ? 'rate_limit' : 'insufficient_scope';
  if (status === 404 || status === 410) return 'not_found';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'unavailable';
  return 'rejected';
}

/** id календаря, который создал Google: `…@group.calendar.google.com`. */
export const CALENDAR_ID = /^[A-Za-z0-9._-]{1,200}@group\.calendar\.google\.com$/;

async function call(
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<unknown> {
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
  if (!response.ok)
    throw new GoogleApiError(googleErrorCode(response.status, googleErrorReason(data)));
  return data;
}

/** Новый календарь для заявок. Возвращает его id. */
export async function createLeadCalendar(
  token: string,
  summary: string,
  timeZone: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const data = (await call(
    token,
    'POST',
    '/calendars',
    { summary, ...(timeZone ? { timeZone } : {}) },
    fetchImpl,
  )) as { id?: unknown } | null;
  if (typeof data?.id !== 'string' || !CALENDAR_ID.test(data.id)) {
    throw new GoogleApiError('rejected');
  }
  return data.id;
}

/** Есть ли календарь (владелец мог удалить его в Google Календаре). */
export async function leadCalendarExists(
  token: string,
  calendarId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    await call(token, 'GET', `/calendars/${encodeURIComponent(calendarId)}`, undefined, fetchImpl);
    return true;
  } catch (error) {
    if (error instanceof GoogleApiError && error.code === 'not_found') return false;
    throw error;
  }
}

/** Событие заявки в календаре (сверка неясного исхода): id события или null. */
export async function findLeadEvent(
  token: string,
  calendarId: string,
  leadId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const query = new URLSearchParams({
    privateExtendedProperty: `ketnerLeadId=${leadId}`,
    maxResults: '1',
    showDeleted: 'false',
  });
  const data = (await call(
    token,
    'GET',
    `/calendars/${encodeURIComponent(calendarId)}/events?${query.toString()}`,
    undefined,
    fetchImpl,
  )) as { items?: { id?: unknown }[] } | null;
  const id = data?.items?.[0]?.id;
  return typeof id === 'string' && id ? id : null;
}

/** Ссылка «Открыть Google Календарь». */
export const GOOGLE_CALENDAR_URL = 'https://calendar.google.com/calendar/r';
