/**
 * Подключение Notion для шаблонов n8n (docs/N8N_TEMPLATES.md, 3.1; docs/N8N_NOTION_APP.md).
 * Публичное приложение Notion («public connection»), OAuth 2.0 по документации Notion на 04.12.2026:
 *
 * - вход: `GET https://api.notion.com/v1/oauth/authorize?owner=user&client_id&redirect_uri&response_type=code&state`;
 *   PKCE Notion не описывает, поэтому `state` подписан HMAC, привязан к аккаунту и одноразов
 *   (nonce в хранилище, как verifier Google);
 * - обмен кода и обновление: `POST /v1/oauth/token`, Basic (client_id:client_secret). Ответ даёт
 *   access- и refresh-токен; обновление выдаёт **новую пару** — refresh-токен ротируется. Поэтому
 *   единственный держатель refresh-токена — Ketner (решение владельца 04.12.2026): n8n получает
 *   только access-токен, а после обновления Ketner сам перезаписывает его в n8n;
 * - отзыв: `POST /v1/oauth/revoke` с access-токеном.
 *
 * Ошибки — только коды. Ни токены, ни код, ни секрет клиента, ни текст ответа Notion в ошибки и
 * логи не попадают.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { siteUrl } from '../seo/pages.js';

const AUTHORIZE_URL = 'https://api.notion.com/v1/oauth/authorize';
const TOKEN_URL = 'https://api.notion.com/v1/oauth/token';
const REVOKE_URL = 'https://api.notion.com/v1/oauth/revoke';
/** Версия API для адресов OAuth (в спецификации Notion заголовок обязателен). */
export const NOTION_OAUTH_VERSION = '2026-03-11';
export const NOTION_STATE_TTL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 15_000;

export interface NotionOAuthSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`; адрес возврата по умолчанию — сайт Ketner. */
export function notionOAuthSettings(
  env: NodeJS.ProcessEnv = process.env,
): NotionOAuthSettings | null {
  const clientId = env.NOTION_CLIENT_ID?.trim();
  const clientSecret = env.NOTION_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const redirectUri =
    env.NOTION_REDIRECT_URI?.trim() ||
    `${siteUrl().replace(/\/+$/, '')}/api/integrations/notion/callback`;
  return { clientId, clientSecret, redirectUri };
}

// --- state ----------------------------------------------------------------------------------

export interface NotionState {
  userId: string;
  nonce: string;
  returnTo: string;
  expiresAt: number;
}

function sign(body: string, secret: string): string {
  return createHmac('sha256', `ketner:notion-state:${secret}`).update(body).digest('base64url');
}

export function createNotionState(
  userId: string,
  returnTo: string,
  secret = config.betterAuthSecret,
  now = Date.now(),
): { state: string; nonce: string; expiresAt: number } {
  const nonce = randomBytes(18).toString('base64url');
  const expiresAt = now + NOTION_STATE_TTL_MS;
  const body = Buffer.from(
    JSON.stringify({ u: userId, n: nonce, e: expiresAt, r: returnTo }),
    'utf8',
  ).toString('base64url');
  return { state: `${body}.${sign(body, secret)}`, nonce, expiresAt };
}

export function readNotionState(
  state: string,
  secret = config.betterAuthSecret,
  now = Date.now(),
): NotionState | null {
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

export function notionAuthorizeUrl(settings: NotionOAuthSettings, state: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', settings.clientId);
  url.searchParams.set('redirect_uri', settings.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('owner', 'user');
  url.searchParams.set('state', state);
  return url.toString();
}

// --- токены ---------------------------------------------------------------------------------

export type NotionOAuthErrorCode =
  'unavailable' | 'exchange_failed' | 'invalid_grant' | 'invalid_client' | 'bad_response';

export class NotionOAuthError extends Error {
  constructor(readonly code: NotionOAuthErrorCode) {
    super(`Notion OAuth: ${code}`);
    this.name = 'NotionOAuthError';
  }
}

export interface NotionTokens {
  accessToken: string;
  /** Нет — Notion не выдал (старые подключения); тогда обновить нельзя, только подключить снова. */
  refreshToken: string | null;
}

export interface NotionGrant extends NotionTokens {
  workspaceId: string;
  workspaceName: string | null;
  botId: string | null;
}

const TOKEN = /^[\x21-\x7e]{8,2000}$/;
const REF = /^[A-Za-z0-9_-]{1,200}$/;

function basic(settings: NotionOAuthSettings): string {
  return `Basic ${Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString('base64')}`;
}

async function tokenCall(
  settings: NotionOAuthSettings,
  body: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: basic(settings),
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Notion-Version': NOTION_OAUTH_VERSION,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new NotionOAuthError('unavailable');
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    if (response.status >= 500) throw new NotionOAuthError('unavailable');
    if (data?.error === 'invalid_grant') throw new NotionOAuthError('invalid_grant');
    if (response.status === 401 || data?.error === 'invalid_client') {
      throw new NotionOAuthError('invalid_client');
    }
    throw new NotionOAuthError('exchange_failed');
  }
  if (!data) throw new NotionOAuthError('bad_response');
  return data;
}

function readTokens(data: Record<string, unknown>): NotionTokens {
  const accessToken = data.access_token;
  if (typeof accessToken !== 'string' || !TOKEN.test(accessToken)) {
    throw new NotionOAuthError('bad_response');
  }
  const refresh = data.refresh_token;
  return {
    accessToken,
    refreshToken: typeof refresh === 'string' && TOKEN.test(refresh) ? refresh : null,
  };
}

/** Обмен кода на токены и рабочее пространство. */
export async function exchangeNotionCode(
  settings: NotionOAuthSettings,
  code: string,
  fetchImpl: typeof fetch = fetch,
): Promise<NotionGrant> {
  const data = await tokenCall(
    settings,
    { grant_type: 'authorization_code', code, redirect_uri: settings.redirectUri },
    fetchImpl,
  );
  const tokens = readTokens(data);
  const workspaceId = data.workspace_id;
  if (typeof workspaceId !== 'string' || !REF.test(workspaceId)) {
    throw new NotionOAuthError('bad_response');
  }
  const name = data.workspace_name;
  const botId = data.bot_id;
  return {
    ...tokens,
    workspaceId,
    workspaceName: typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : null,
    botId: typeof botId === 'string' && REF.test(botId) ? botId : null,
  };
}

/**
 * Новая пара токенов. Прежний refresh-токен после этого считать недействительным: вызывающий
 * сохраняет новую пару до любого другого шага. `invalid_grant` — доступ отозван: подключить снова.
 */
export async function refreshNotionTokens(
  settings: NotionOAuthSettings,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<NotionTokens> {
  const tokens = readTokens(
    await tokenCall(
      settings,
      { grant_type: 'refresh_token', refresh_token: refreshToken },
      fetchImpl,
    ),
  );
  // Notion обещает новую пару; если refresh-токена в ответе нет — прежний остаётся в силе.
  return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? refreshToken };
}

/** Отзыв доступа. Best effort: не бросает, возвращает, подтвердил ли Notion. */
export async function revokeNotionToken(
  settings: NotionOAuthSettings,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!accessToken) return false;
  try {
    const response = await fetchImpl(REVOKE_URL, {
      method: 'POST',
      headers: {
        Authorization: basic(settings),
        'Content-Type': 'application/json',
        'Notion-Version': NOTION_OAUTH_VERSION,
      },
      body: JSON.stringify({ token: accessToken }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}
