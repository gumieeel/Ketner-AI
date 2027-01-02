/**
 * OAuth amoCRM для шаблона «Заявка → amoCRM» (docs/N8N_AMOCRM.md, 2–3). По документации amoCRM на
 * 10.12.2026 (oauth/step-by-step):
 *
 * - вход: `https://www.amocrm.ru/oauth?client_id&state&mode=popup`;
 * - возврат на адрес интеграции с `code`, `referer` (адрес аккаунта), `state`, `platform`
 *   (1 — amocrm.ru, 2 — amocrm.com / kommo.com);
 * - обмен и обновление: `POST https://<аккаунт>/oauth2/access_token` (JSON: client_id,
 *   client_secret, grant_type, code или refresh_token, redirect_uri). Access-токен живёт 24 часа,
 *   refresh-токен — одноразовый, 3 месяца;
 * - метода отзыва нет.
 *
 * Адрес аккаунта приходит в запросе от браузера, а на него уходят код и секрет интеграции. Поэтому
 * до любого запроса он проверяется строго (`amocrmHost`): только поддомен amoCRM или Kommo, и зона
 * совпадает с `platform`. Переадресации не выполняются (`redirect: 'manual'`).
 *
 * Ошибки — только коды. Токены, код, секрет и текст ответов amoCRM в ошибки и логи не попадают.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { siteUrl } from '../seo/pages.js';

const AUTHORIZE_URL = 'https://www.amocrm.ru/oauth';
export const AMOCRM_STATE_TTL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 15_000;
/** Срок токена, если amoCRM его не назвал: на 10 минут меньше суток. */
const DEFAULT_TOKEN_LIFE_MS = (24 * 60 - 10) * 60_000;

export interface AmocrmOAuthSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** `AMOCRM_CLIENT_ID`, `AMOCRM_CLIENT_SECRET`; адрес возврата по умолчанию — сайт Ketner. */
export function amocrmOAuthSettings(
  env: NodeJS.ProcessEnv = process.env,
): AmocrmOAuthSettings | null {
  const clientId = env.AMOCRM_CLIENT_ID?.trim();
  const clientSecret = env.AMOCRM_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const redirectUri =
    env.AMOCRM_REDIRECT_URI?.trim() ||
    `${siteUrl().replace(/\/+$/, '')}/api/integrations/amocrm/callback`;
  return { clientId, clientSecret, redirectUri };
}

// --- адрес аккаунта ---------------------------------------------------------------------------

const HOST = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.(amocrm\.ru|amocrm\.com|kommo\.com)$/;

/**
 * Адрес аккаунта из `referer` — только `<поддомен>.amocrm.ru` (platform 1) или
 * `<поддомен>.amocrm.com` / `<поддомен>.kommo.com` (platform 2). Иначе `null`: запрос не делается.
 */
export function amocrmHost(referer: unknown, platform: unknown): string | null {
  if (typeof referer !== 'string' || referer.length > 120) return null;
  const host = referer
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/$/, '');
  const match = HOST.exec(host);
  if (!match) return null;
  const zone = match[2];
  const expected = String(platform ?? '');
  if (expected === '1' && zone !== 'amocrm.ru') return null;
  if (expected === '2' && zone === 'amocrm.ru') return null;
  if (expected !== '1' && expected !== '2') return null;
  return host;
}

/** Тот же вид адреса — перед запросом с токеном клиента. */
export function isAmocrmHost(host: unknown): host is string {
  return typeof host === 'string' && HOST.test(host);
}

/** Поддомен аккаунта из проверенного адреса. */
export function subdomainOf(host: string): string {
  return host.slice(0, host.indexOf('.'));
}

// --- state ------------------------------------------------------------------------------------

export interface AmocrmState {
  userId: string;
  nonce: string;
  returnTo: string;
  expiresAt: number;
}

function sign(body: string, secret: string): string {
  return createHmac('sha256', `ketner:amocrm-state:${secret}`).update(body).digest('base64url');
}

export function createAmocrmState(
  userId: string,
  returnTo: string,
  secret = config.betterAuthSecret,
  now = Date.now(),
): { state: string; nonce: string; expiresAt: number } {
  const nonce = randomBytes(18).toString('base64url');
  const expiresAt = now + AMOCRM_STATE_TTL_MS;
  const body = Buffer.from(
    JSON.stringify({ u: userId, n: nonce, e: expiresAt, r: returnTo }),
    'utf8',
  ).toString('base64url');
  return { state: `${body}.${sign(body, secret)}`, nonce, expiresAt };
}

export function readAmocrmState(
  state: string,
  secret = config.betterAuthSecret,
  now = Date.now(),
): AmocrmState | null {
  if (state.length > 2000) return null;
  const [body, signature, extra] = state.split('.');
  if (!body || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(body, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      u?: unknown;
      n?: unknown;
      e?: unknown;
      r?: unknown;
    };
    if (
      typeof payload.u !== 'string' ||
      typeof payload.n !== 'string' ||
      typeof payload.r !== 'string' ||
      typeof payload.e !== 'number' ||
      payload.e < now
    ) {
      return null;
    }
    return { userId: payload.u, nonce: payload.n, returnTo: payload.r, expiresAt: payload.e };
  } catch {
    return null;
  }
}

export function amocrmAuthorizeUrl(settings: AmocrmOAuthSettings, state: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', settings.clientId);
  url.searchParams.set('state', state);
  url.searchParams.set('mode', 'popup');
  return url.toString();
}

// --- токены -----------------------------------------------------------------------------------

export type AmocrmOAuthErrorCode =
  'unavailable' | 'invalid_grant' | 'invalid_client' | 'exchange_failed' | 'bad_response';

export class AmocrmOAuthError extends Error {
  constructor(readonly code: AmocrmOAuthErrorCode) {
    super(`amoCRM OAuth: ${code}`);
    this.name = 'AmocrmOAuthError';
  }
}

export interface AmocrmTokens {
  accessToken: string;
  refreshToken: string;
  /** Срок access-токена, мс с эпохи. */
  expiresAt: number;
}

export interface AmocrmGrant extends AmocrmTokens {
  host: string;
  accountId: string;
  accountName: string | null;
}

const TOKEN = /^[\x21-\x7e]{8,4000}$/;

async function tokenCall(
  host: string,
  body: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchImpl(`https://${host}/oauth2/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new AmocrmOAuthError('unavailable');
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    if (response.status >= 500) throw new AmocrmOAuthError('unavailable');
    if (response.status === 400) throw new AmocrmOAuthError('invalid_grant');
    if (response.status === 401) throw new AmocrmOAuthError('invalid_client');
    throw new AmocrmOAuthError('exchange_failed');
  }
  if (!data) throw new AmocrmOAuthError('bad_response');
  return data;
}

function readTokens(data: Record<string, unknown>, now: number): AmocrmTokens {
  const { access_token: access, refresh_token: refresh, expires_in: expiresIn } = data;
  if (typeof access !== 'string' || !TOKEN.test(access)) {
    throw new AmocrmOAuthError('bad_response');
  }
  if (typeof refresh !== 'string' || !TOKEN.test(refresh)) {
    throw new AmocrmOAuthError('bad_response');
  }
  const life =
    typeof expiresIn === 'number' && expiresIn > 60 && expiresIn <= 7 * 86_400
      ? expiresIn * 1000
      : DEFAULT_TOKEN_LIFE_MS;
  return { accessToken: access, refreshToken: refresh, expiresAt: now + life };
}

/** Аккаунт amoCRM: id и название; поддомен должен совпасть с адресом, куда ушёл код. */
export async function fetchAmocrmAccount(
  host: string,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; name: string | null }> {
  let response: Response;
  try {
    response = await fetchImpl(`https://${host}/api/v4/account`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new AmocrmOAuthError('unavailable');
  }
  if (response.status >= 500) throw new AmocrmOAuthError('unavailable');
  if (!response.ok) throw new AmocrmOAuthError('exchange_failed');
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const id = data?.id;
  if (
    (typeof id !== 'number' && typeof id !== 'string') ||
    !/^[0-9]{1,20}$/.test(String(id)) ||
    data?.subdomain !== subdomainOf(host)
  ) {
    throw new AmocrmOAuthError('bad_response');
  }
  const name = data.name;
  return {
    id: String(id),
    name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : null,
  };
}

/** Обмен кода на токены и аккаунт. `host` — уже проверенный `amocrmHost`. */
export async function exchangeAmocrmCode(
  settings: AmocrmOAuthSettings,
  host: string,
  code: string,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<AmocrmGrant> {
  const data = await tokenCall(
    host,
    {
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: settings.redirectUri,
    },
    fetchImpl,
  );
  const tokens = readTokens(data, now);
  const account = await fetchAmocrmAccount(host, tokens.accessToken, fetchImpl);
  return { ...tokens, host, accountId: account.id, accountName: account.name };
}

/**
 * Новая пара токенов. Прежний refresh-токен после этого недействителен: вызывающий сохраняет новую
 * пару до любого другого шага. `invalid_grant` — доступ отозван или refresh-токен истёк.
 */
export async function refreshAmocrmTokens(
  settings: AmocrmOAuthSettings,
  host: string,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<AmocrmTokens> {
  return readTokens(
    await tokenCall(
      host,
      {
        client_id: settings.clientId,
        client_secret: settings.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        redirect_uri: settings.redirectUri,
      },
      fetchImpl,
    ),
    now,
  );
}
