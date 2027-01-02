/**
 * Подключение Google для шаблонов n8n (docs/N8N_GOOGLE_TEMPLATES.md, 1): Google ↔ Ketner ↔ n8n.
 *
 * - Подключение: токены от Google → учётные данные `googleOAuth2Api` в n8n (только access-токен,
 *   без секрета клиента и refresh-токена; запросы — только на www.googleapis.com и
 *   gmail.googleapis.com) → строка в Ketner (пара токенов зашифрована). Не записалось — учётные
 *   данные в n8n удаляются, доступ отзывается. Повторное согласие тем же аккаунтом Google обновляет
 *   то же подключение (и выданные разрешения); другой аккаунт — отказ, новый доступ отзывается.
 * - Токен: Google не ротирует refresh-токен. Срок access-токена Ketner помнит в памяти процесса;
 *   перед запуском, если срок неизвестен или осталось меньше 5 минут, Ketner сам получает новый
 *   токен и записывает его в n8n (`PATCH /credentials/{id}`). `invalid_grant` — доступ отозван:
 *   подключение `reconnect_required`.
 * - Отключение и удаление аккаунта: шаблоны снимаются (копии удаляются вместе с запусками с
 *   ошибкой), учётные данные удаляются в n8n (недоступен — в очередь очистки), refresh-токен
 *   отзывается у Google, токены стираются.
 */

import { opsMonitor } from '../ops/runtime.js';
import { N8nApiError, type AutomationEngine } from './adapter.js';
import {
  newConnectionId,
  type IntegrationConnection,
  type IntegrationConnectionStore,
} from './connection-store.js';
import type { Deployments } from './deployments.js';
import {
  GoogleOAuthError,
  refreshGoogleAccessToken,
  revokeGoogleToken,
  type GoogleGrant,
  type GoogleOAuthSettings,
} from '../google/oauth.js';
import { credentialNameOf, type RefreshResult } from './notion-connections.js';
import { deleteOrQueue, type N8nPurgeQueue } from './purge.js';
import { GOOGLE_CALENDAR_SCOPE, GOOGLE_GMAIL_SEND_SCOPE } from './google-oauth.js';

/** Узел HTTP Request ходит только сюда (allowedDomains учётных данных). */
export const GOOGLE_ALLOWED_DOMAINS = 'www.googleapis.com,gmail.googleapis.com';
/** Обновить токен, если до конца срока меньше. */
export const GOOGLE_TOKEN_MARGIN_MS = 5 * 60_000;
/** Срок нового токена, если Google его не назвал (обмен кода): на 10 минут меньше часа. */
const DEFAULT_TOKEN_LIFE_MS = 50 * 60_000;

export type GoogleConnectionErrorCode =
  'not_configured' | 'n8n_unavailable' | 'other_account' | 'storage_failed';

export class GoogleConnectionError extends Error {
  constructor(readonly code: GoogleConnectionErrorCode) {
    super(`Google templates connection: ${code}`);
    this.name = 'GoogleConnectionError';
  }
}

/** Учётные данные n8n: без `clientSecret` и refresh-токена (стенд, N8N_GOOGLE_TEMPLATES, 6). */
export function googleCredentialData(
  clientId: string,
  scopes: string,
  accessToken: string,
): Record<string, unknown> {
  return {
    clientId,
    // Только разрешения на действия (без openid и адреса почты).
    scope: scopes
      .split(/\s+/)
      .filter((scope) => scope === GOOGLE_CALENDAR_SCOPE || scope === GOOGLE_GMAIL_SEND_SCOPE)
      .join(' '),
    allowedHttpRequestDomains: 'domains',
    allowedDomains: GOOGLE_ALLOWED_DOMAINS,
    oauthTokenData: { access_token: accessToken, token_type: 'Bearer' },
  };
}

export interface GoogleConnectionsDeps {
  store: IntegrationConnectionStore;
  n8n: () => AutomationEngine | null;
  settings: () => GoogleOAuthSettings | null;
  purge: () => N8nPurgeQueue;
  deployments?: () => Pick<Deployments, 'removeForConnection' | 'eraseAccount'> | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

export interface GoogleConnections {
  connect(userId: string, grant: GoogleGrant): Promise<IntegrationConnection>;
  /** Перед запуском и запросом к Google: токен годен ещё 5 минут, иначе — новый (и в n8n). */
  ensureFresh(connectionId: string): Promise<RefreshResult>;
  /** Новый токен сейчас (ответ 401 или ответ без статуса). */
  refresh(connectionId: string): Promise<RefreshResult>;
  disconnect(userId: string, connectionId: string): Promise<IntegrationConnection | undefined>;
  eraseAccount(userId: string): Promise<{
    connections: number;
    revoked: number;
    n8nDeleted: number;
    queued: number;
    notes: string[];
  }>;
}

export function createGoogleConnections(deps: GoogleConnectionsDeps): GoogleConnections {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  /** Срок последнего access-токена подключения (мс с эпохи); после перезапуска неизвестен. */
  const expiries = new Map<string, number>();
  const refreshing = new Map<string, Promise<RefreshResult>>();

  /** Отзыв refresh-токена снимает и выданный доступ. Best effort. */
  const revoke = (token: string) => revokeGoogleToken(token, fetchImpl);

  /** Переход в `reconnect_required` — оповещение Ketner (docs/OPS_ALERTS.md), только при переходе. */
  const revokedSignal = (connection: { status: string; userId: string }, code: string) => {
    if (connection.status === 'connected')
      void opsMonitor.googleRevoked(connection.userId, 'templates', code);
  };

  const doRefresh = async (connectionId: string): Promise<RefreshResult> => {
    const connection = deps.store.get(connectionId);
    const settings = deps.settings();
    const n8n = deps.n8n();
    if (!connection || connection.status === 'disconnected' || !settings || !n8n) {
      return 'unavailable';
    }
    const tokens = deps.store.tokensOf(connectionId);
    if (!tokens?.refreshToken) {
      const lastErrorCode = tokens ? 'no_refresh_token' : 'token_unreadable';
      await deps.store.update(connectionId, { status: 'reconnect_required', lastErrorCode });
      revokedSignal(connection, lastErrorCode);
      return 'reconnect_required';
    }
    let fresh: { accessToken: string; expiresInSec: number };
    try {
      fresh = await refreshGoogleAccessToken(settings, tokens.refreshToken, fetchImpl);
    } catch (error) {
      const code = error instanceof GoogleOAuthError ? error.code : 'unavailable';
      if (code === 'invalid_grant') {
        expiries.delete(connectionId);
        await deps.store.update(connectionId, {
          status: 'reconnect_required',
          lastErrorCode: 'revoked',
        });
        revokedSignal(connection, 'revoked');
        log(`[n8n] Google: доступ подключения ${connectionId} отозван — нужно подключить снова`);
        return 'reconnect_required';
      }
      log(`[n8n] Google: обновление токена подключения ${connectionId} не удалось: ${code}`);
      return 'unavailable';
    }
    // Сначала n8n: без него запуски шли бы со старым токеном. Не вышло — срок не запоминаем, и
    // следующий запуск попробует снова.
    try {
      await n8n.updateCredential(
        connection.n8nCredentialId!,
        googleCredentialData(settings.clientId, connection.scopes, fresh.accessToken),
      );
    } catch (error) {
      const code = error instanceof N8nApiError ? error.code : 'error';
      log(`[n8n] Google: новый токен подключения ${connectionId} не записан в n8n: ${code}`);
      await deps.store.update(connectionId, { lastErrorCode: 'n8n_update_failed' }).catch(() => {});
      return 'unavailable';
    }
    // Access-токен — и для прямых запросов Ketner (календарь, сверка). Сбой записи не страшен:
    // refresh-токен прежний, следующий раз токен обновится снова.
    await deps.store
      .replaceTokens(connectionId, {
        accessToken: fresh.accessToken,
        refreshToken: tokens.refreshToken,
      })
      .catch(() => undefined);
    expiries.set(connectionId, now() + fresh.expiresInSec * 1000);
    return 'refreshed';
  };

  const refresh = (connectionId: string): Promise<RefreshResult> => {
    const running = refreshing.get(connectionId);
    if (running) return running;
    const next = doRefresh(connectionId).finally(() => refreshing.delete(connectionId));
    refreshing.set(connectionId, next);
    return next;
  };

  return {
    async connect(userId, grant) {
      const existing = deps.store.activeOf(userId, 'google');
      const n8n = deps.n8n();
      const settings = deps.settings();
      if (!n8n || !settings) {
        if (!existing) await revoke(grant.refreshToken);
        throw new GoogleConnectionError('not_configured');
      }
      if (existing && existing.accountRef !== grant.identity.sub) {
        // Другой аккаунт Google: выданный доступ не нужен.
        await revoke(grant.refreshToken);
        throw new GoogleConnectionError('other_account');
      }
      const scopes = grant.scopes.join(' ');
      const data = googleCredentialData(settings.clientId, scopes, grant.accessToken);
      const tokens = { accessToken: grant.accessToken, refreshToken: grant.refreshToken };
      if (existing) {
        // Тот же аккаунт: отзыв при сбое снял бы и работающее подключение — не отзываем.
        let credentialId = existing.n8nCredentialId!;
        try {
          await n8n.updateCredential(credentialId, data);
        } catch (error) {
          if (!(error instanceof N8nApiError) || error.code !== 'not_found') {
            throw new GoogleConnectionError('n8n_unavailable');
          }
          try {
            credentialId = await n8n.createCredential({
              name: credentialNameOf(existing.id),
              type: 'googleOAuth2Api',
              data,
            });
          } catch {
            throw new GoogleConnectionError('n8n_unavailable');
          }
        }
        const updated = await deps.store.replaceTokens(existing.id, tokens, {
          accountLabel: grant.identity.email,
          n8nCredentialId: credentialId,
          scopes,
        });
        if (!updated) throw new GoogleConnectionError('storage_failed');
        expiries.set(existing.id, now() + DEFAULT_TOKEN_LIFE_MS);
        return updated;
      }
      const id = newConnectionId();
      let credentialId: string;
      try {
        credentialId = await n8n.createCredential({
          name: credentialNameOf(id),
          type: 'googleOAuth2Api',
          data,
        });
      } catch {
        await revoke(grant.refreshToken);
        throw new GoogleConnectionError('n8n_unavailable');
      }
      try {
        const created = await deps.store.create({
          id,
          userId,
          provider: 'google',
          accountRef: grant.identity.sub,
          accountLabel: grant.identity.email,
          scopes,
          tokens,
          n8nCredentialId: credentialId,
        });
        expiries.set(id, now() + DEFAULT_TOKEN_LIFE_MS);
        return created;
      } catch {
        await deleteOrQueue(
          n8n,
          deps.purge(),
          'credential',
          credentialId,
          'connection_deleted',
          log,
        );
        await revoke(grant.refreshToken);
        throw new GoogleConnectionError('storage_failed');
      }
    },

    async ensureFresh(connectionId) {
      const expiry = expiries.get(connectionId);
      if (expiry !== undefined && expiry - now() > GOOGLE_TOKEN_MARGIN_MS) return 'refreshed';
      return refresh(connectionId);
    },

    refresh,

    async disconnect(userId, connectionId) {
      const connection = deps.store.get(connectionId);
      if (
        !connection ||
        connection.userId !== userId ||
        connection.provider !== 'google' ||
        connection.status === 'disconnected'
      ) {
        return undefined;
      }
      const tokens = deps.store.tokensOf(connectionId);
      try {
        await deps.deployments?.()?.removeForConnection(connectionId);
      } catch (error) {
        log(
          `[n8n] Google: шаблоны подключения ${connectionId} не сняты до отключения: ${String(error)}`,
        );
      }
      if (connection.n8nCredentialId) {
        await deleteOrQueue(
          deps.n8n(),
          deps.purge(),
          'credential',
          connection.n8nCredentialId,
          'connection_deleted',
          log,
        );
      }
      if (tokens && !(await revoke(tokens.refreshToken || tokens.accessToken))) {
        log(`[n8n] Google: отзыв доступа подключения ${connectionId} не подтверждён`);
      }
      expiries.delete(connectionId);
      return deps.store.markDisconnected(connectionId);
    },

    async eraseAccount(userId) {
      const notes: string[] = [];
      let revoked = 0;
      let n8nDeleted = 0;
      let queued = 0;
      let connections = 0;
      // Строки шаблонов — до строк подключений (ON DELETE RESTRICT в 0018).
      const flows = (await deps.deployments?.()?.eraseAccount(userId)) ?? { queued: 0 };
      queued += flows.queued;
      for (const connection of deps.store.listOf(userId)) {
        if (connection.provider !== 'google') continue;
        const tokens = deps.store.tokensOf(connection.id);
        if (tokens) {
          if (await revoke(tokens.refreshToken || tokens.accessToken)) revoked += 1;
          else
            notes.push(
              'Google не подтвердил отзыв — доступ можно снять в настройках аккаунта Google',
            );
        } else if (deps.store.hasStoredToken(connection.id)) {
          notes.push('токен Google не расшифрован (сменился ключ) — отзыв пропущен');
        }
        if (connection.n8nCredentialId) {
          const done = await deleteOrQueue(
            deps.n8n(),
            deps.purge(),
            'credential',
            connection.n8nCredentialId,
            'account_erased',
            log,
          );
          if (done) {
            n8nDeleted += 1;
            await deps.store.markDisconnected(connection.id);
          } else {
            queued += 1;
          }
        }
        expiries.delete(connection.id);
        if (await deps.store.remove(connection.id)) connections += 1;
      }
      return { connections, revoked, n8nDeleted, queued, notes: [...new Set(notes)] };
    },
  };
}
