/**
 * Очистка шаблонов n8n при удалении аккаунта (docs/N8N_TEMPLATES.md, 3.4): копии процессов в n8n
 * вместе с их запусками с ошибкой (`deleteN8nObject` удаляет запуски явно, до процесса) и строки
 * `automation_deployments` (первыми — ON DELETE RESTRICT), отзыв
 * доступа у Notion, удаление учётных данных в n8n (недоступен — в очередь очистки) и строк
 * `integration_connections`, незавершённые подключения (`notion_oauth`).
 */

import type { AccountErasure } from '../platform/account-erasure.js';
import type { IntegrationConnectionStore } from './connection-store.js';
import type { AutomationDeploymentStore } from './deployment-store.js';
import type { NotionConnections } from './notion-connections.js';
import type { NotionStateStore } from './notion-state-store.js';

export const N8N_ERASURE_STEP = 'n8n';

export function registerN8nErasure(
  registry: AccountErasure,
  deps: {
    store: IntegrationConnectionStore;
    connections: NotionConnections;
    deployments?: AutomationDeploymentStore;
    states?: NotionStateStore;
  },
): void {
  registry.register({
    name: N8N_ERASURE_STEP,

    preview(userId) {
      const rows = deps.store.listOf(userId);
      const flows = deps.deployments?.listOf(userId) ?? [];
      return [
        { what: 'строки automation_deployments', count: flows.length },
        {
          what: 'процессы в n8n (с их запусками с ошибкой)',
          count: flows.filter((flow) => flow.n8nWorkflowId).length,
        },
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
        notes.push(`объектов n8n в очереди очистки: ${result.queued} (n8n был недоступен)`);
      }
      return {
        items: [
          { what: 'строки automation_deployments', count: result.deployments },
          { what: 'процессы в n8n (с их запусками с ошибкой)', count: result.workflowsDeleted },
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
