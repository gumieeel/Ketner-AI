/**
 * Поддельный Google Календарь агента-работника (без сети): календари, события с id записи
 * (409 на повтор), отмена `PATCH status=cancelled`, список событий владельца, сбои по запросу.
 */

export interface FakeEvent {
  id: string;
  summary: string;
  start: string;
  end: string;
  status: 'confirmed' | 'cancelled';
  /** Поставил владелец (не Ketner). */
  owner?: boolean;
  allDay?: string;
}

export interface FakeBookingCalendar {
  fetchImpl: typeof fetch;
  calendars: Map<string, { summary: string; timeZone: string | null }>;
  /** Календарь → id события → событие. */
  events: Map<string, Map<string, FakeEvent>>;
  /**
   * Сбои по порядку для запросов, чей путь содержит `match`: статус ответа, `throw` — обрыв,
   * `after` — запрос выполнен, но ответ не дошёл.
   */
  failures: Array<{ match: string; status?: number; reason?: string; mode?: 'throw' | 'after' }>;
  requests: string[];
  /** Событие владельца (обед, отпуск). */
  ownerEvent(calendarId: string, start: number, end: number): void;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function createFakeBookingCalendar(): FakeBookingCalendar {
  let counter = 0;
  const fake: FakeBookingCalendar = {
    calendars: new Map(),
    events: new Map(),
    failures: [],
    requests: [],
    ownerEvent(calendarId, start, end) {
      const list = fake.events.get(calendarId) ?? new Map<string, FakeEvent>();
      const id = `owner${(counter += 1)}`;
      list.set(id, {
        id,
        summary: 'Обед',
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        status: 'confirmed',
        owner: true,
      });
      fake.events.set(calendarId, list);
    },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      const method = init?.method ?? 'GET';
      const path = url.pathname.replace('/calendar/v3', '');
      fake.requests.push(`${method} ${path}`);
      const failureIndex = fake.failures.findIndex((failure) =>
        `${method} ${path}`.includes(failure.match),
      );
      const failure = failureIndex >= 0 ? fake.failures.splice(failureIndex, 1)[0] : null;
      if (failure?.mode === 'throw') throw new TypeError('fetch failed');
      if (failure && failure.mode !== 'after') {
        return json(failure.status ?? 500, {
          error: { errors: [{ reason: failure.reason ?? 'backendError' }] },
        });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      let response: Response;
      const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
      // /calendars | /calendars/{id} | /calendars/{id}/events | /calendars/{id}/events/{eventId}
      if (parts[0] !== 'calendars') {
        response = json(404, {});
      } else if (parts.length === 1 && method === 'POST') {
        const id = `cal${(counter += 1)}@group.calendar.google.com`;
        fake.calendars.set(id, {
          summary: String(body.summary),
          timeZone: (body.timeZone as string) ?? null,
        });
        fake.events.set(id, new Map());
        response = json(200, { id });
      } else if (!fake.calendars.has(parts[1])) {
        response = json(404, { error: { errors: [{ reason: 'notFound' }] } });
      } else if (parts.length === 2) {
        response = json(200, { id: parts[1] });
      } else {
        const list = fake.events.get(parts[1])!;
        if (parts.length === 3 && method === 'GET') {
          const min = Date.parse(url.searchParams.get('timeMin') ?? '');
          const max = Date.parse(url.searchParams.get('timeMax') ?? '');
          const items = [...list.values()]
            .filter((event) => Date.parse(event.start) < max && Date.parse(event.end) > min)
            .map((event) => ({
              id: event.id,
              status: event.status,
              start: event.allDay ? { date: event.allDay } : { dateTime: event.start },
              end: { dateTime: event.end },
            }));
          response = json(200, { items });
        } else if (parts.length === 3 && method === 'POST') {
          const id = String(body.id);
          if (list.has(id)) {
            response = json(409, { error: { errors: [{ reason: 'duplicate' }] } });
          } else {
            const start = body.start as { dateTime: string };
            const end = body.end as { dateTime: string };
            list.set(id, {
              id,
              summary: String(body.summary),
              start: start.dateTime,
              end: end.dateTime,
              status: 'confirmed',
            });
            response = json(200, { id });
          }
        } else if (parts.length === 4) {
          const event = list.get(parts[3]);
          if (!event) response = json(404, { error: { errors: [{ reason: 'notFound' }] } });
          else if (method === 'PATCH') {
            event.status = body.status === 'cancelled' ? 'cancelled' : event.status;
            response = json(200, { id: event.id, status: event.status });
          } else response = json(200, { id: event.id, status: event.status });
        } else {
          response = json(400, {});
        }
      }
      if (failure?.mode === 'after') throw new TypeError('fetch failed');
      return response;
    }) as typeof fetch,
  };
  return fake;
}
