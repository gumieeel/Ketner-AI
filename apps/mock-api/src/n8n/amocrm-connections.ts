/**
 * Подключение amoCRM для шаблона «Заявка → amoCRM» (docs/N8N_AMOCRM.md, 2–3, 7): amoCRM ↔ Ketner ↔ n8n.
 *
 * - Подключение: токены от amoCRM → учётные данные `httpHeaderAuth` в n8n (`Authorization: Bearer`,
 *   только access-токен, запросы — только на адрес этого аккаунта) → строка в Ketner (пара
 *   токенов, срок и адрес аккаунта зашифрованы). Не записалось в Ketner — учётные данные в n8n
 *   удаляются. Тот же аккаунт снова — то же подключение; другой — отказ.
 * - Токены: access-токен живёт 24 часа — перед запуском и запросом Ketner обновляет его, если
 *   осталось меньше 5 минут. Refresh-токен одноразовый: новая пара сохраняется в Ketner **до**
 *   записи в n8n, два обновления одного подключения одновременно не идут. Пару старше 30 дней
 *   обновляет суточный обход — иначе через 3 месяца без заявок refresh-токен истёк бы.
 * - Отозвать токен запросом у amoCRM нельзя (такого метода нет): отключение снимает шаблоны,
 *   удаляет учётные данные в n8n и стирает токены; доступ в amoCRM владелец снимает сам
 *   (Настройки → Интеграции).
 */

import { N8nApiError, type AutomationEngine } from './adapter.js';
import {
  newConnectionId,
  type IntegrationConnection,
  type IntegrationConnectionStore,
} from './connection-store.js';
import type { Deployments } from './deployments.js';
import {
  AmocrmOAuthError,
  refreshAmocrmTokens,
  type AmocrmGrant,
  type AmocrmOAuthSettings,
} from './amocrm-oauth.js';
import { credentialNameOf, type RefreshResult } from './notion-connections.js';
import { deleteOrQueue, type N8nPurgeQueue } from './purge.js';

/** Обновить токен, если до конца срока меньше. */
export const AMOCRM_TOKEN_MARGIN_MS = 5 * 60_000;
/** Пару старше — обновить суточным обходом (refresh-токен живёт 3 месяца). */
export const AMOCRM_PAIR_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** Разрешения подключения в Ketner (доступ интеграции задаётся в amoCRM). */
export const AMOCRM_SCOPES = 'crm';

export type AmocrmConnectionErrorCode =
  'not_configured' | 'n8n_unavailable' | 'other_account' | 'storage_failed';

export class AmocrmConnectionError extends Error {
  constructor(readonly code: AmocrmConnectionErrorCode) {
    super(`amoCRM connection: ${code}`);
    this.name = 'AmocrmConnectionError';
  }
}

/** Учётные данные n8n: заголовок с access-токеном, запросы — только на адрес аккаунта. */
export function amocrmCredentialData(host: string, accessToken: string): Record<string, unknown> {
  return {
    name: 'Authorization',
    value: `Bearer ${accessToken}`,
    allowedHttpRequestDomains: 'domains',
    allowedDomains: host,
  };
}

export interface AmocrmConnectionsDeps {
  store: IntegrationConnectionStore;
  n8n: () => AutomationEngine | null;
  settings: () => AmocrmOAuthSettings | null;
  purge: () => N8nPurgeQueue;
  deployments?: () => Pick<Deployments, 'removeForConnection' | 'eraseAccount'> | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

export interface AmocrmConnections {
  connect(userId: string, grant: AmocrmGrant): Promise<IntegrationConnection>;
  /** Перед запуском и запросом к amoCRM: токен годен ещё 5 минут, иначе — новая пара. */
  ensureFresh(connectionId: string): Promise<RefreshResult>;
  /** Новая пара сейчас (ответ 401). */
  refresh(connectionId: string): Promise<RefreshResult>;
  /** Access-токен и адрес аккаунта для прямых запросов Ketner (воронки, сверка). */
  access(connectionId: string): { accessToken: string; host: string } | null;
  /**
   * Действующий токен аккаунта для прямых запросов. n8n здесь не нужен: новая пара уже сохранена в
   * Ketner, даже если n8n её не принял. `renew` — прежний токен amoCRM отклонила.
   */
  direct(
    userId: string,
    renew?: boolean,
  ): Promise<{ accessToken: string; host: string } | 'disconnected' | 'reconnect' | 'unavailable'>;
  /** Суточный обход: обновить пары старше 30 дней. Возвращает, сколько обновлено. */
  refreshStale(): Promise<number>;
  disconnect(userId: string, connectionId: string): Promise<IntegrationConnection | undefined>;
  eraseAccount(userId: string): Promise<{
    connections: number;
    n8nDeleted: number;
    queued: number;
    notes: string[];
  }>;
}

export function createAmocrmConnections(deps: AmocrmConnectionsDeps): AmocrmConnections {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const refreshing = new Map<string, Promise<RefreshResult>>();

  const broken = async (connectionId: string, code: string): Promise<RefreshResult> => {
    await deps.store
      .update(connectionId, { status: 'reconnect_required', lastErrorCode: code })
      .catch(() => undefined);
    return 'reconnect_required';
  };

  const doRefresh = async (connectionId: string): Promise<RefreshResult> => {
    const connection = deps.store.get(connectionId);
    const settings = deps.settings();
    const n8n = deps.n8n();
    if (
      !connection ||
      connection.provider !== 'amocrm' ||
      connection.status === 'disconnected' ||
      !settings
    ) {
      return 'unavailable';
    }
    const tokens = deps.store.tokensOf(connectionId);
    if (!tokens?.refreshToken || !tokens.host) {
      return broken(connectionId, tokens ? 'no_refresh_token' : 'token_unreadable');
    }
    let fresh;
    try {
      fresh = await refreshAmocrmTokens(
        settings,
        tokens.host,
        tokens.refreshToken,
        fetchImpl,
        now(),
      );
    } catch (error) {
      const code = error instanceof AmocrmOAuthError ? error.code : 'unavailable';
      if (code === 'invalid_grant' || code === 'invalid_client') {
        log(`[n8n] amoCRM: доступ подключения ${connectionId} отозван — нужно подключить снова`);
        return broken(connectionId, 'revoked');
      }
      log(`[n8n] amoCRM: обновление токена подключения ${connectionId} не удалось: ${code}`);
      return 'unavailable';
    }
    // Прежний refresh-токен уже недействителен: новая пара — в Ketner до всего остального.
    try {
      const saved = await deps.store.replaceTokens(connectionId, {
        ...fresh,
        host: tokens.host,
        issuedAt: now(),
      });
      if (!saved) throw new Error('not saved');
    } catch {
      log(
        `[n8n] amoCRM: новая пара токенов подключения ${connectionId} не сохранена — подключение придётся сделать снова`,
      );
      return broken(connectionId, 'storage_failed');
    }
    // n8n не настроен: шаблонов нет, а сценарии ходят в amoCRM сами.
    if (!n8n) return 'refreshed';
    try {
      await n8n.updateCredential(
        connection.n8nCredentialId!,
        amocrmCredentialData(tokens.host, fresh.accessToken),
      );
    } catch (error) {
      const code = error instanceof N8nApiError ? error.code : 'error';
      log(`[n8n] amoCRM: новый токен подключения ${connectionId} не записан в n8n: ${code}`);
      await deps.store.update(connectionId, { lastErrorCode: 'n8n_update_failed' }).catch(() => {});
      return 'unavailable';
    }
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
      const existing = deps.store.activeOf(userId, 'amocrm');
      const n8n = deps.n8n();
      if (!n8n || !deps.settings()) throw new AmocrmConnectionError('not_configured');
      if (existing && existing.accountRef !== grant.accountId) {
        throw new AmocrmConnectionError('other_account');
      }
      const data = amocrmCredentialData(grant.host, grant.accessToken);
      const tokens = {
        accessToken: grant.accessToken,
        refreshToken: grant.refreshToken,
        expiresAt: grant.expiresAt,
        host: grant.host,
        issuedAt: now(),
      };
      const label = grant.accountName ?? grant.host;
      if (existing) {
        let credentialId = existing.n8nCredentialId!;
        try {
          await n8n.updateCredential(credentialId, data);
        } catch (error) {
          if (!(error instanceof N8nApiError) || error.code !== 'not_found') {
            throw new AmocrmConnectionError('n8n_unavailable');
          }
          try {
            credentialId = await n8n.createCredential({
              name: credentialNameOf(existing.id),
              type: 'httpHeaderAuth',
              data,
            });
          } catch {
            throw new AmocrmConnectionError('n8n_unavailable');
          }
        }
        const updated = await deps.store.replaceTokens(existing.id, tokens, {
          accountLabel: label,
          n8nCredentialId: credentialId,
        });
        if (!updated) throw new AmocrmConnectionError('storage_failed');
        return updated;
      }
      const id = newConnectionId();
      let credentialId: string;
      try {
        credentialId = await n8n.createCredential({
          name: credentialNameOf(id),
          type: 'httpHeaderAuth',
          data,
        });
      } catch {
        throw new AmocrmConnectionError('n8n_unavailable');
      }
      try {
        return await deps.store.create({
          id,
          userId,
          provider: 'amocrm',
          accountRef: grant.accountId,
          accountLabel: label,
          scopes: AMOCRM_SCOPES,
          tokens,
          n8nCredentialId: credentialId,
        });
      } catch {
        await deleteOrQueue(
          n8n,
          deps.purge(),
          'credential',
          credentialId,
          'connection_deleted',
          log,
        );
        throw new AmocrmConnectionError('storage_failed');
      }
    },

    async ensureFresh(connectionId) {
      const tokens = deps.store.tokensOf(connectionId);
      const connection = deps.store.get(connectionId);
      if (
        tokens?.expiresAt !== undefined &&
        connection?.status === 'connected' &&
        tokens.expiresAt - now() > AMOCRM_TOKEN_MARGIN_MS
      ) {
        return 'refreshed';
      }
      return refresh(connectionId);
    },

    refresh,

    access(connectionId) {
      const tokens = deps.store.tokensOf(connectionId);
      if (!tokens?.host) return null;
      return { accessToken: tokens.accessToken, host: tokens.host };
    },

    async direct(userId, renew = false) {
      const connection = deps.store.activeOf(userId, 'amocrm');
      if (!connection) return 'disconnected';
      if (connection.status !== 'connected') return 'reconnect';
      const fresh = () => {
        const tokens = deps.store.tokensOf(connection.id);
        return tokens?.host && (tokens.expiresAt ?? 0) - now() > AMOCRM_TOKEN_MARGIN_MS
          ? { accessToken: tokens.accessToken, host: tokens.host }
          : null;
      };
      const before = fresh();
      if (before && !renew) return before;
      if ((await refresh(connection.id)) === 'reconnect_required') return 'reconnect';
      const after = fresh();
      return after && after.accessToken !== before?.accessToken ? after : 'unavailable';
    },

    async refreshStale() {
      let refreshed = 0;
      const cutoff = now() - AMOCRM_PAIR_MAX_AGE_MS;
      for (const connection of deps.store.allActive('amocrm')) {
        if (connection.status !== 'connected') continue;
        const issuedAt = deps.store.tokensOf(connection.id)?.issuedAt ?? 0;
        if (issuedAt > cutoff) continue;
        if ((await refresh(connection.id)) === 'refreshed') refreshed += 1;
      }
      return refreshed;
    },

    async disconnect(userId, connectionId) {
      const connection = deps.store.get(connectionId);
      if (
        !connection ||
        connection.userId !== userId ||
        connection.provider !== 'amocrm' ||
        connection.status === 'disconnected'
      ) {
        return undefined;
      }
      try {
        await deps.deployments?.()?.removeForConnection(connectionId);
      } catch (error) {
        log(
          `[n8n] amoCRM: шаблоны подключения ${connectionId} не сняты до отключения: ${String(error)}`,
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
      return deps.store.markDisconnected(connectionId);
    },

    async eraseAccount(userId) {
      const notes: string[] = [];
      let n8nDeleted = 0;
      let queued = 0;
      let connections = 0;
      // Строки шаблонов — до строк подключений (ON DELETE RESTRICT в 0018).
      const flows = (await deps.deployments?.()?.eraseAccount(userId)) ?? { queued: 0 };
      queued += flows.queued;
      for (const connection of deps.store.listOf(userId)) {
        if (connection.provider !== 'amocrm') continue;
        if (connection.status !== 'disconnected') {
          notes.push('доступ в amoCRM снимается в amoCRM: Настройки → Интеграции → Ketner AI');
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
        if (await deps.store.remove(connection.id)) connections += 1;
      }
      return { connections, n8nDeleted, queued, notes: [...new Set(notes)] };
    },
  };
}
