/**
 * Жизненный цикл подключения Notion (docs/N8N_TEMPLATES.md, 3.1–3.4): Notion ↔ Ketner ↔ n8n.
 *
 * - Подключение: токены от Notion → учётные данные `notionApi` в n8n (только access-токен) →
 *   строка в Ketner (пара токенов зашифрована). Не записалось в Ketner — учётные данные в n8n
 *   удаляются, новый доступ отзывается. Повторное согласие с тем же рабочим пространством
 *   обновляет то же подключение; его сбой доступ не отзывает (прежнее подключение работает).
 * - Обновление: refresh-токен Notion ротируется, поэтому новая пара сохраняется в Ketner **до**
 *   записи в n8n, а два обновления одного подключения не идут одновременно.
 * - Отключение: шаблоны агентов на этом подключении снимаются (копии в n8n удаляются), учётные
 *   данные в n8n удаляются (n8n недоступен — в очередь очистки), доступ у
 *   Notion отзывается, строка остаётся без токенов и ссылок на n8n.
 * - Удаление аккаунта: копии шаблонов и строки шаблонов — первыми (ON DELETE RESTRICT), затем то
 *   же, что при отключении, для всех подключений; строки удаляются.
 */

import { N8nApiError, type AutomationEngine } from './adapter.js';
import {
  newConnectionId,
  type IntegrationConnection,
  type IntegrationConnectionStore,
} from './connection-store.js';
import {
  NotionOAuthError,
  refreshNotionTokens,
  revokeNotionToken,
  type NotionGrant,
  type NotionOAuthSettings,
} from './notion-oauth.js';
import { deleteOrQueue, type N8nPurgeQueue } from './purge.js';
import type { Deployments } from './deployments.js';

/** Разрешения подключения Notion в Ketner (возможности приложения — docs/N8N_NOTION_APP.md). */
export const NOTION_SCOPES = 'read_content insert_content';

export type NotionConnectionErrorCode =
  'not_configured' | 'n8n_unavailable' | 'other_workspace' | 'storage_failed';

export class NotionConnectionError extends Error {
  constructor(readonly code: NotionConnectionErrorCode) {
    super(`Notion connection: ${code}`);
    this.name = 'NotionConnectionError';
  }
}

export type RefreshResult = 'refreshed' | 'reconnect_required' | 'unavailable';

export interface NotionConnectionsDeps {
  store: IntegrationConnectionStore;
  n8n: () => AutomationEngine | null;
  settings: () => NotionOAuthSettings | null;
  purge: () => N8nPurgeQueue;
  /** Шаблоны агентов (n8n/deployments.ts): снимаются до отключения и удаления аккаунта. */
  deployments?: () => Pick<Deployments, 'removeForConnection' | 'eraseAccount'> | null;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

export interface NotionConnections {
  connect(userId: string, grant: NotionGrant): Promise<IntegrationConnection>;
  /** Новая пара токенов и запись access-токена в n8n. Вызывается при ответе Notion 401. */
  refresh(connectionId: string): Promise<RefreshResult>;
  disconnect(userId: string, connectionId: string): Promise<IntegrationConnection | undefined>;
  eraseAccount(userId: string): Promise<{
    deployments: number;
    workflowsDeleted: number;
    connections: number;
    revoked: number;
    n8nDeleted: number;
    queued: number;
    notes: string[];
  }>;
}

export function credentialNameOf(connectionId: string): string {
  return `ketner-${connectionId}`;
}

export function createNotionConnections(deps: NotionConnectionsDeps): NotionConnections {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const refreshing = new Map<string, Promise<RefreshResult>>();

  const revoke = async (accessToken: string): Promise<boolean> => {
    const settings = deps.settings();
    return settings ? revokeNotionToken(settings, accessToken, fetchImpl) : false;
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
      await deps.store.update(connectionId, {
        status: 'reconnect_required',
        lastErrorCode: tokens ? 'no_refresh_token' : 'token_unreadable',
      });
      return 'reconnect_required';
    }
    let fresh;
    try {
      fresh = await refreshNotionTokens(settings, tokens.refreshToken, fetchImpl);
    } catch (error) {
      const code = error instanceof NotionOAuthError ? error.code : 'unavailable';
      if (code === 'invalid_grant') {
        await deps.store.update(connectionId, {
          status: 'reconnect_required',
          lastErrorCode: 'revoked',
        });
        log(`[n8n] Notion: доступ подключения ${connectionId} отозван — нужно подключить снова`);
        return 'reconnect_required';
      }
      log(`[n8n] Notion: обновление токена подключения ${connectionId} не удалось: ${code}`);
      return 'unavailable';
    }
    // Прежний refresh-токен уже недействителен: новая пара — в Ketner до всего остального.
    try {
      await deps.store.replaceTokens(connectionId, fresh);
    } catch {
      log(
        `[n8n] Notion: новая пара токенов подключения ${connectionId} не сохранена — подключение придётся сделать снова`,
      );
      await deps.store
        .update(connectionId, {
          status: 'reconnect_required',
          lastErrorCode: 'storage_failed',
        })
        .catch(() => {});
      return 'reconnect_required';
    }
    try {
      await n8n.updateCredential(connection.n8nCredentialId!, { apiKey: fresh.accessToken });
    } catch (error) {
      const code = error instanceof N8nApiError ? error.code : 'error';
      log(`[n8n] Notion: новый токен подключения ${connectionId} не записан в n8n: ${code}`);
      await deps.store.update(connectionId, { lastErrorCode: 'n8n_update_failed' }).catch(() => {});
      return 'unavailable';
    }
    return 'refreshed';
  };

  return {
    async connect(userId, grant) {
      const existing = deps.store.activeOf(userId, 'notion');
      const n8n = deps.n8n();
      if (!n8n) {
        if (!existing) await revoke(grant.accessToken);
        throw new NotionConnectionError('not_configured');
      }
      if (existing && existing.accountRef !== grant.workspaceId) {
        // Другое рабочее пространство: выданный доступ не нужен — отзываем.
        await revoke(grant.accessToken);
        throw new NotionConnectionError('other_workspace');
      }
      const tokens = { accessToken: grant.accessToken, refreshToken: grant.refreshToken };
      if (existing) {
        // Сбой здесь — без отзыва: тот же бот Notion, отзыв снял бы и работающее подключение.
        let credentialId = existing.n8nCredentialId!;
        try {
          await n8n.updateCredential(credentialId, { apiKey: grant.accessToken });
        } catch (error) {
          if (!(error instanceof N8nApiError) || error.code !== 'not_found') {
            throw new NotionConnectionError('n8n_unavailable');
          }
          // Учётные данные пропали в n8n (восстановление из резервной копии) — создаём заново.
          try {
            credentialId = await n8n.createCredential({
              name: credentialNameOf(existing.id),
              type: 'notionApi',
              data: { apiKey: grant.accessToken },
            });
          } catch {
            throw new NotionConnectionError('n8n_unavailable');
          }
        }
        const updated = await deps.store.replaceTokens(existing.id, tokens, {
          accountLabel: grant.workspaceName,
          n8nCredentialId: credentialId,
        });
        if (!updated) throw new NotionConnectionError('storage_failed');
        return updated;
      }
      const id = newConnectionId();
      let credentialId: string;
      try {
        credentialId = await n8n.createCredential({
          name: credentialNameOf(id),
          type: 'notionApi',
          data: { apiKey: grant.accessToken },
        });
      } catch {
        await revoke(grant.accessToken);
        throw new NotionConnectionError('n8n_unavailable');
      }
      try {
        return await deps.store.create({
          id,
          userId,
          provider: 'notion',
          accountRef: grant.workspaceId,
          accountLabel: grant.workspaceName,
          scopes: NOTION_SCOPES,
          tokens,
          n8nCredentialId: credentialId,
        });
      } catch {
        // Строка не записалась — учётные данные в n8n не должны остаться без хозяина.
        await deleteOrQueue(
          n8n,
          deps.purge(),
          'credential',
          credentialId,
          'connection_deleted',
          log,
        );
        await revoke(grant.accessToken);
        throw new NotionConnectionError('storage_failed');
      }
    },

    refresh(connectionId) {
      const running = refreshing.get(connectionId);
      if (running) return running;
      const next = doRefresh(connectionId).finally(() => refreshing.delete(connectionId));
      refreshing.set(connectionId, next);
      return next;
    },

    async disconnect(userId, connectionId) {
      const connection = deps.store.get(connectionId);
      if (
        !connection ||
        connection.userId !== userId ||
        connection.provider !== 'notion' ||
        connection.status === 'disconnected'
      ) {
        return undefined;
      }
      const tokens = deps.store.tokensOf(connectionId);
      // Сначала шаблоны: копии процессов ссылаются на учётные данные подключения.
      try {
        await deps.deployments?.()?.removeForConnection(connectionId);
      } catch (error) {
        log(
          `[n8n] Notion: шаблоны подключения ${connectionId} не сняты до отключения: ${String(error)}`,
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
      if (tokens && !(await revoke(tokens.accessToken))) {
        log(`[n8n] Notion: отзыв доступа подключения ${connectionId} не подтверждён`);
      }
      return deps.store.markDisconnected(connectionId);
    },

    async eraseAccount(userId) {
      const notes: string[] = [];
      let revoked = 0;
      let n8nDeleted = 0;
      let queued = 0;
      let connections = 0;
      // Строки шаблонов — до строк подключений (ON DELETE RESTRICT в 0018).
      const flows = (await deps.deployments?.()?.eraseAccount(userId)) ?? {
        rows: 0,
        n8nDeleted: 0,
        queued: 0,
      };
      queued += flows.queued;
      for (const connection of deps.store.listOf(userId)) {
        // Подключения Google отзывает и удаляет n8n/google-connections.ts.
        if (connection.provider !== 'notion') continue;
        const tokens = deps.store.tokensOf(connection.id);
        if (tokens) {
          if (await revoke(tokens.accessToken)) revoked += 1;
          else notes.push('Notion не подтвердил отзыв — доступ можно снять в настройках Notion');
        } else if (deps.store.hasStoredToken(connection.id)) {
          notes.push('токен Notion не расшифрован (сменился ключ) — отзыв пропущен');
        }
        if (connection.n8nCredentialId) {
          const now = await deleteOrQueue(
            deps.n8n(),
            deps.purge(),
            'credential',
            connection.n8nCredentialId,
            'account_erased',
            log,
          );
          if (now) {
            n8nDeleted += 1;
            // Ссылку — до удаления строки: иначе триггер 0018 поставит удалённое в очередь очистки.
            await deps.store.markDisconnected(connection.id);
          } else {
            queued += 1;
          }
        }
        if (await deps.store.remove(connection.id)) connections += 1;
      }
      return {
        deployments: flows.rows,
        workflowsDeleted: flows.n8nDeleted,
        connections,
        revoked,
        n8nDeleted,
        queued,
        notes: [...new Set(notes)],
      };
    },
  };
}
