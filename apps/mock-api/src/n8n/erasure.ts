/**
 * Очистка подключений шаблонов n8n при удалении аккаунта (docs/N8N_TEMPLATES.md, 3.4): отзыв
 * доступа у Notion, удаление учётных данных в n8n (недоступен — в очередь очистки) и строк
 * `integration_connections`, незавершённые подключения (`notion_oauth`).
 */

import type { AccountErasure } from '../platform/account-erasure.js';
import type { IntegrationConnectionStore } from './connection-store.js';
import type { NotionConnections } from './notion-connections.js';
import type { NotionStateStore } from './notion-state-store.js';

export const N8N_ERASURE_STEP = 'n8n';

export function registerN8nErasure(
  registry: AccountErasure,
  deps: {
    store: IntegrationConnectionStore;
    connections: NotionConnections;
    states?: NotionStateStore;
  },
): void {
  registry.register({
    name: N8N_ERASURE_STEP,

    preview(userId) {
      const rows = deps.store.listOf(userId);
      return [
        { what: 'строки integration_connections', count: rows.length },
        {
          what: 'отзыв доступа Notion',
          count: rows.filter((row) => deps.store.hasStoredToken(row.id)).length,
        },
        {
          what: 'учётные данные в n8n',
          count: rows.filter((row) => row.n8nCredentialId).length,
        },
        {
          what: 'незавершённые подключения (notion_oauth)',
          count: deps.states?.idsOf(userId).length ?? 0,
        },
      ];
    },

    async erase(userId) {
      const result = await deps.connections.eraseAccount(userId);
      let states = 0;
      for (const id of deps.states?.idsOf(userId) ?? []) {
        if (await deps.states!.docs.removeDurable(id)) states += 1;
      }
      const notes = [...result.notes];
      if (result.queued) {
        notes.push(`учётных данных n8n в очереди очистки: ${result.queued} (n8n был недоступен)`);
      }
      return {
        items: [
          { what: 'строки integration_connections', count: result.connections },
          { what: 'отзыв доступа Notion', count: result.revoked },
          { what: 'учётные данные в n8n', count: result.n8nDeleted },
          { what: 'незавершённые подключения (notion_oauth)', count: states },
        ],
        notes,
      };
    },
  });
}
