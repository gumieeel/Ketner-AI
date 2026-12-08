/**
 * Поддельный Google для шаблонов n8n (шаг 7b-2): обмен кода, обновление и отзыв токена
 * (oauth2.googleapis.com) и Календарь (www.googleapis.com/calendar/v3). Без сети.
 */

import { fakeIdToken, idTokenClaims } from './fake-google.js';
import { GOOGLE_CALENDAR_SCOPE, GOOGLE_GMAIL_SEND_SCOPE } from '../n8n/google-oauth.js';

export const FAKE_TEMPLATES_SETTINGS = {
  clientId: 'templates-client.apps.googleusercontent.com',
  clientSecret: 'templates-secret',
  redirectUri: 'https://ketner.org/api/integrations/google-templates/callback',
};

export const FULL_SCOPE = `openid https://www.googleapis.com/auth/userinfo.email ${GOOGLE_CALENDAR_SCOPE} ${GOOGLE_GMAIL_SEND_SCOPE}`;

export interface FakeGoogleTemplates {
  fetchImpl: typeof fetch;
  /** Что выдаст следующий обмен кода. */
  grant: { scope: string; sub: string; email: string; refreshToken: string };
  /** Действующие refresh-токены; отзыв убирает. */
  validRefresh: Set<string>;
  /** Действующие access-токены. */
  validAccess: Set<string>;
  refreshCount: number;
  revoked: string[];
  /** Календари: id → название и часовой пояс. */
  calendars: Map<string, { summary: string; timeZone: string | null }>;
  /** События: календарь → id заявки → id события. */
  events: Map<string, Map<string, string>>;
  /** Следующий запрос к Календарю отвечает этим статусом и причиной. */
  calendarFailure: { status: number; reason: string } | null;
  requests: string[];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function createFakeGoogleTemplates(): FakeGoogleTemplates {
  let calendars = 0;
  const fake: FakeGoogleTemplates = {
    grant: {
      scope: FULL_SCOPE,
      sub: 'google-sub-1',
      email: 'owner@example.com',
      refreshToken: '1//refresh-1',
    },
    validRefresh: new Set(),
    validAccess: new Set(),
    refreshCount: 0,
    revoked: [],
    calendars: new Map(),
    events: new Map(),
    calendarFailure: null,
    requests: [],
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      fake.requests.push(`${method} ${url.host}${url.pathname}`);
      if (url.host === 'oauth2.googleapis.com' && url.pathname === '/token') {
        const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
        if (body.client_secret !== FAKE_TEMPLATES_SETTINGS.clientSecret) {
          return json(401, { error: 'invalid_client' });
        }
        if (body.grant_type === 'authorization_code') {
          fake.validRefresh.add(fake.grant.refreshToken);
          const access = `ya29.access-${fake.refreshCount}`;
          fake.validAccess.add(access);
          return json(200, {
            access_token: access,
            refresh_token: fake.grant.refreshToken,
            expires_in: 3599,
            scope: fake.grant.scope,
            token_type: 'Bearer',
            id_token: fakeIdToken(
              idTokenClaims({
                aud: FAKE_TEMPLATES_SETTINGS.clientId,
                sub: fake.grant.sub,
                email: fake.grant.email,
              }),
            ),
          });
        }
        if (body.grant_type === 'refresh_token') {
          if (!fake.validRefresh.has(String(body.refresh_token))) {
            return json(400, { error: 'invalid_grant' });
          }
          fake.refreshCount += 1;
          const access = `ya29.access-${fake.refreshCount}`;
          fake.validAccess.add(access);
          return json(200, { access_token: access, expires_in: 3599, token_type: 'Bearer' });
        }
        return json(400, { error: 'unsupported_grant_type' });
      }
      if (url.host === 'oauth2.googleapis.com' && url.pathname === '/revoke') {
        const token = String(new URLSearchParams(String(init?.body ?? '')).get('token'));
        fake.revoked.push(token);
        fake.validRefresh.delete(token);
        return json(200, {});
      }
      if (url.host === 'www.googleapis.com' && url.pathname.startsWith('/calendar/v3/calendars')) {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        if (!fake.validAccess.has(auth.replace(/^Bearer /, ''))) {
          return json(401, { error: { errors: [{ reason: 'authError' }] } });
        }
        if (fake.calendarFailure) {
          const failure = fake.calendarFailure;
          fake.calendarFailure = null;
          return json(failure.status, { error: { errors: [{ reason: failure.reason }] } });
        }
        const parts = url.pathname.split('/').slice(4).map(decodeURIComponent);
        if (method === 'POST' && parts.length === 0) {
          const body = JSON.parse(String(init?.body)) as { summary: string; timeZone?: string };
          calendars += 1;
          const id = `c${calendars}abc@group.calendar.google.com`;
          fake.calendars.set(id, { summary: body.summary, timeZone: body.timeZone ?? null });
          fake.events.set(id, new Map());
          return json(200, { id, summary: body.summary });
        }
        const calendarId = parts[0]!;
        if (!fake.calendars.has(calendarId))
          return json(404, { error: { errors: [{ reason: 'notFound' }] } });
        if (method === 'GET' && parts.length === 1) return json(200, { id: calendarId });
        if (method === 'GET' && parts[1] === 'events') {
          const filter = url.searchParams.get('privateExtendedProperty') ?? '';
          const leadId = filter.replace(/^ketnerLeadId=/, '');
          const eventId = fake.events.get(calendarId)?.get(leadId);
          return json(200, { items: eventId ? [{ id: eventId }] : [] });
        }
      }
      return json(404, { error: 'unknown' });
    }) as typeof fetch,
  };
  return fake;
}

/** Событие, которое n8n поставил бы (для сверки): как ответ Google на `POST …/events`. */
export function placeEvent(fake: FakeGoogleTemplates, calendarId: string, leadId: string): string {
  const id = `evt${leadId.replace(/[^a-z0-9]/g, '')}`;
  fake.events.get(calendarId)?.set(leadId, id);
  return id;
}
