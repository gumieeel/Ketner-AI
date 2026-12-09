/**
 * OAuth Google для шаблонов n8n (docs/N8N_GOOGLE_TEMPLATES.md, 1.1 и 1.4): свой клиент «Ketner
 * Google Templates», не клиент Таблиц.
 *
 * - Подключение просит `openid email calendar.app.created` — без предупреждения «не проверено».
 *   Если у подключения уже был Gmail (повторное подключение), просит и `gmail.send`, иначе шаблон
 *   Gmail потерял бы разрешение.
 * - «Разрешить Gmail» (пилот Gmail) — отдельное согласие на `openid email calendar.app.created
 *   gmail.send`. Разрешения перечислены явно, `include_granted_scopes=false`: согласие в Google общее
 *   для всех клиентов проекта, и с `true` токен получил бы и `drive.file` Таблицы. Новый токен
 *   заменяет прежний в Ketner и в учётных данных n8n.
 * - Проверка выданного: лишнее разрешение — отказ. Без Календаря — отказ; шаг Gmail — ещё и без
 *   Gmail. Отказ при подключении отзывает выданный доступ; отказ шага Gmail — нет: отзыв снял бы и
 *   работающий Календарь, прежнее подключение остаётся как было.
 *
 * `state` подписан HMAC со своей меткой и привязан к пользователю; PKCE verifier — только на
 * сервере (google-state-store.ts). Обмен кода, обновление и отзыв — общие с Таблицами
 * (google/oauth.ts).
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { siteUrl } from '../seo/pages.js';
import {
  GOOGLE_STATE_TTL_MS,
  codeChallengeS256,
  type GoogleOAuthErrorCode,
  type GoogleOAuthSettings,
} from '../google/oauth.js';

export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.app.created';
export const GOOGLE_GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
/** Подключение: только Календарь. */
export const GOOGLE_CONNECT_SCOPES = ['openid', 'email', GOOGLE_CALENDAR_SCOPE] as const;
/** «Разрешить Gmail» и повторное подключение, где Gmail уже был: Календарь и Gmail. */
export const GOOGLE_GMAIL_SCOPES = [...GOOGLE_CONNECT_SCOPES, GOOGLE_GMAIL_SEND_SCOPE] as const;

const ALLOWED_GRANTED = new Set<string>([
  'openid',
  'email',
  'https://www.googleapis.com/auth/userinfo.email',
  GOOGLE_CALENDAR_SCOPE,
  GOOGLE_GMAIL_SEND_SCOPE,
]);

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** Настройки клиента или null: без них подключить Google для шаблонов нельзя. */
export function googleTemplatesOAuthSettings(
  env: NodeJS.ProcessEnv = process.env,
): GoogleOAuthSettings | null {
  const clientId = env.GOOGLE_TEMPLATES_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_TEMPLATES_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return {
    clientId,
    clientSecret,
    redirectUri: `${trimSlash(siteUrl())}/api/integrations/google-templates/callback`,
  };
}

/** Что разрешено в выданном согласии. */
export interface GoogleTemplateGrants {
  calendar: boolean;
  gmail: boolean;
}

export function grantsOf(scopes: string): GoogleTemplateGrants {
  const list = scopes.split(/\s+/);
  return {
    calendar: list.includes(GOOGLE_CALENDAR_SCOPE),
    gmail: list.includes(GOOGLE_GMAIL_SEND_SCOPE),
  };
}

/** Что запрошено: подключение (Календарь, Gmail — если уже был) или шаг «Разрешить Gmail». */
export type GoogleTemplatesPurpose = 'connect' | 'gmail';

/**
 * Разбирает `scope` из ответа Google: лишнее — `excess_scope`; без Календаря — `missing_scope`;
 * шаг Gmail без Gmail — `missing_scope`. При подключении Gmail необязателен: владелец мог снять с
 * него галочку при повторном подключении.
 */
export function checkTemplateScopes(
  raw: unknown,
  purpose: GoogleTemplatesPurpose = 'connect',
): { ok: true; scopes: string[] } | { ok: false; code: GoogleOAuthErrorCode } {
  const scopes = typeof raw === 'string' ? [...new Set(raw.split(/\s+/).filter(Boolean))] : [];
  if (scopes.some((scope) => !ALLOWED_GRANTED.has(scope)))
    return { ok: false, code: 'excess_scope' };
  if (!scopes.includes(GOOGLE_CALENDAR_SCOPE)) return { ok: false, code: 'missing_scope' };
  if (purpose === 'gmail' && !scopes.includes(GOOGLE_GMAIL_SEND_SCOPE)) {
    return { ok: false, code: 'missing_scope' };
  }
  return { ok: true, scopes };
}

// --- state ----------------------------------------------------------------------------------

interface StatePayload {
  u: string;
  n: string;
  e: number;
  r: string;
  /** 1 — шаг «Разрешить Gmail». */
  g?: 1;
}

export interface GoogleTemplatesState {
  userId: string;
  nonce: string;
  returnTo: string;
  expiresAt: number;
  purpose: GoogleTemplatesPurpose;
}

function sign(body: string, secret: string): string {
  return createHmac('sha256', `ketner:google-templates-state:${secret}`)
    .update(body)
    .digest('base64url');
}

export function createGoogleTemplatesState(
  userId: string,
  returnTo: string,
  secret = config.betterAuthSecret,
  now = Date.now(),
  purpose: GoogleTemplatesPurpose = 'connect',
): { state: string; nonce: string; expiresAt: number } {
  const nonce = randomBytes(18).toString('base64url');
  const expiresAt = now + GOOGLE_STATE_TTL_MS;
  const payload: StatePayload = {
    u: userId,
    n: nonce,
    e: expiresAt,
    r: returnTo,
    ...(purpose === 'gmail' ? { g: 1 as const } : {}),
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return { state: `${body}.${sign(body, secret)}`, nonce, expiresAt };
}

export function readGoogleTemplatesState(
  state: string,
  secret = config.betterAuthSecret,
  now = Date.now(),
): GoogleTemplatesState | null {
  if (state.length > 2000) return null;
  const [body, signature, extra] = state.split('.');
  if (!body || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(body, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as Partial<StatePayload>;
    if (
      typeof payload.u !== 'string' ||
      typeof payload.n !== 'string' ||
      typeof payload.r !== 'string' ||
      typeof payload.e !== 'number' ||
      payload.e < now ||
      (payload.g !== undefined && payload.g !== 1)
    ) {
      return null;
    }
    return {
      userId: payload.u,
      nonce: payload.n,
      returnTo: payload.r,
      expiresAt: payload.e,
      purpose: payload.g === 1 ? 'gmail' : 'connect',
    };
  } catch {
    return null;
  }
}

/**
 * Адрес согласия Google. `gmail` — просить и `gmail.send` (шаг «Разрешить Gmail» или повторное
 * подключение, где Gmail уже был). `loginHint` — `sub` подключённого аккаунта: Google предложит тот
 * же аккаунт.
 */
export function googleTemplatesAuthorizeUrl(
  settings: GoogleOAuthSettings,
  state: string,
  verifier: string,
  options: { gmail?: boolean; loginHint?: string } = {},
): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', settings.clientId);
  url.searchParams.set('redirect_uri', settings.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set(
    'scope',
    (options.gmail ? GOOGLE_GMAIL_SCOPES : GOOGLE_CONNECT_SCOPES).join(' '),
  );
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  // Явный список и false: согласие в Google общее для клиентов проекта (Таблица — тот же проект).
  url.searchParams.set('include_granted_scopes', 'false');
  if (options.loginHint) url.searchParams.set('login_hint', options.loginHint);
  url.searchParams.set('code_challenge', codeChallengeS256(verifier));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  return url.toString();
}
