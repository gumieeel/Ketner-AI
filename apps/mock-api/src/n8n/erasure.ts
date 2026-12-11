/**
 * Очистка шаблонов n8n при удалении аккаунта (docs/N8N_TEMPLATES.md, 3.4): копии процессов в n8n
 * вместе с их запусками с ошибкой (`deleteN8nObject` удаляет запуски явно, до процесса) и строки
 * `automation_deployments` (первыми — ON DELETE RESTRICT), отзыв
 * доступа у Notion, удаление учётных данных в n8n (недоступен — в очередь очистки) и строк
 * `integration_connections`, незавершённые подключения (`notion_oauth`). Подключения Google для
 * шаблонов (docs/N8N_GOOGLE_TEMPLATES.md, 1.4) — тем же шагом: отзыв у Google, учётные данные в n8n,
 * строки, незавершённые подключения (`google_templates_oauth`). Подключения amoCRM
 * (docs/N8N_AMOCRM.md, 7) — учётные данные в n8n, строки, незавершённые подключения
 * (`amocrm_oauth`); отозвать доступ запросом amoCRM не даёт — владелец снимает его в amoCRM.
 */

import type { AccountErasure } from '../platform/account-erasure.js';
import type { IntegrationConnectionStore } from './connection-store.js';
import type { AutomationDeploymentStore } from './deployment-store.js';
import type { NotionConnections } from './notion-connections.js';
import type { NotionStateStore } from './notion-state-store.js';
import type { GoogleConnections } from './google-connections.js';
import type { GoogleTemplatesStateStore } from './google-state-store.js';
import type { AmocrmConnections } from './amocrm-connections.js';

export const N8N_ERASURE_STEP = 'n8n';

/**
 * Всё, что стирается у аккаунта в разделе шаблонов n8n. Поля обязательны: сервер (store/index.ts) и
 * скрипт поддержки (scripts/erase-account.ts) передают каждое — хранилище или явный `null`, — так
 * новый провайдер, забытый в одном из мест, не соберётся.
 */
export interface N8nErasureDeps {
  store: IntegrationConnectionStore;
  connections: NotionConnections;
  deployments: AutomationDeploymentStore | null;
  states: NotionStateStore | null;
  google: GoogleConnections | null;
  googleStates: GoogleTemplatesStateStore | null;
  amocrm: AmocrmConnections | null;
  amocrmStates: NotionStateStore | null;
}

export function registerN8nErasure(registry: AccountErasure, deps: N8nErasureDeps): void {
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
          count: rows.filter(
            (row) => row.provider === 'notion' && deps.store.hasStoredToken(row.id),
          ).length,
        },
        {
          what: 'отзыв доступа Google (шаблоны)',
          count: rows.filter(
            (row) => row.provider === 'google' && deps.store.hasStoredToken(row.id),
          ).length,
        },
        {
          what: 'учётные данные в n8n',
          count: rows.filter((row) => row.n8nCredentialId).length,
        },
        {
          what: 'незавершённые подключения (notion_oauth)',
          count: deps.states?.idsOf(userId).length ?? 0,
        },
        {
          what: 'незавершённые подключения (google_templates_oauth)',
          count: deps.googleStates?.idsOf(userId).length ?? 0,
        },
        {
          what: 'незавершённые подключения (amocrm_oauth)',
          count: deps.amocrmStates?.idsOf(userId).length ?? 0,
        },
      ];
    },

    async erase(userId) {
      const result = await deps.connections.eraseAccount(userId);
      const google = (await deps.google?.eraseAccount(userId)) ?? {
        connections: 0,
        revoked: 0,
        n8nDeleted: 0,
        queued: 0,
        notes: [],
      };
      const amocrm = (await deps.amocrm?.eraseAccount(userId)) ?? {
        connections: 0,
        n8nDeleted: 0,
        queued: 0,
        notes: [],
      };
      let states = 0;
      for (const id of deps.states?.idsOf(userId) ?? []) {
        if (await deps.states!.docs.removeDurable(id)) states += 1;
      }
      let googleStates = 0;
      for (const id of deps.googleStates?.idsOf(userId) ?? []) {
        if (await deps.googleStates!.docs.removeDurable(id)) googleStates += 1;
      }
      let amocrmStates = 0;
      for (const id of deps.amocrmStates?.idsOf(userId) ?? []) {
        if (await deps.amocrmStates!.docs.removeDurable(id)) amocrmStates += 1;
      }
      const notes = [...result.notes, ...google.notes, ...amocrm.notes];
      const queued = result.queued + google.queued + amocrm.queued;
      if (queued) {
        notes.push(`объектов n8n в очереди очистки: ${queued} (n8n был недоступен)`);
      }
      return {
        items: [
          { what: 'строки automation_deployments', count: result.deployments },
          { what: 'процессы в n8n (с их запусками с ошибкой)', count: result.workflowsDeleted },
          {
            what: 'строки integration_connections',
            count: result.connections + google.connections + amocrm.connections,
          },
          { what: 'отзыв доступа Notion', count: result.revoked },
          { what: 'отзыв доступа Google (шаблоны)', count: google.revoked },
          {
            what: 'учётные данные в n8n',
            count: result.n8nDeleted + google.n8nDeleted + amocrm.n8nDeleted,
          },
          { what: 'незавершённые подключения (notion_oauth)', count: states },
          { what: 'незавершённые подключения (google_templates_oauth)', count: googleStates },
          { what: 'незавершённые подключения (amocrm_oauth)', count: amocrmStates },
        ],
        notes,
      };
    },
  });
}
