/**
 * Postgres для шаблонов n8n: `integration_connections`, `automation_deployments` и `n8n_purge_queue`
 * (предложение 0018,
 * docs/n8n/0018_n8n_templates.proposal.sql). Подключается из db/sync.ts только когда миграция 0018
 * есть в migration-list.ts (с согласия владельца); до того раздел живёт без базы и закрыт.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type {
  IntegrationConnectionDbDriver,
  IntegrationConnectionStatus,
  IntegrationConnectionStore,
  StoredIntegrationConnection,
} from './connection-store.js';
import type { N8nProvider } from './catalogue.js';
import type {
  AutomationDeploymentDbDriver,
  AutomationDeploymentStatus,
  AutomationDeploymentStore,
  StoredAutomationDeployment,
} from './deployment-store.js';
import type { N8nPurgeItem, N8nPurgeQueue } from './purge.js';

interface ConnectionRow {
  id: string;
  user_id: string;
  provider: N8nProvider;
  account_ref: string;
  account_label: string | null;
  scopes: string;
  n8n_credential_id: string | null;
  token_enc: string | null;
  status: IntegrationConnectionStatus;
  last_error_code: string | null;
  last_error_at: Date | string | null;
  last_ok_at: Date | string | null;
  connected_at: Date | string;
  updated_at: Date | string;
}

const iso = (value: Date | string): string => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null): string | null => (value ? iso(value) : null);

export async function loadIntegrationConnections(
  sql: SqlRunner,
): Promise<StoredIntegrationConnection[]> {
  const rows = await sql.query<ConnectionRow>(
    `SELECT id, user_id, provider, account_ref, account_label, scopes, n8n_credential_id, token_enc,
            status, last_error_code, last_error_at, last_ok_at, connected_at, updated_at
     FROM integration_connections`,
    [],
  );
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    accountRef: row.account_ref,
    accountLabel: row.account_label,
    scopes: row.scopes,
    n8nCredentialId: row.n8n_credential_id,
    tokenEnc: row.token_enc,
    status: row.status,
    lastErrorCode: row.last_error_code,
    lastErrorAt: isoOrNull(row.last_error_at),
    lastOkAt: isoOrNull(row.last_ok_at),
    connectedAt: iso(row.connected_at),
    updatedAt: iso(row.updated_at),
  }));
}

export function integrationConnectionDbDriver(sql: SqlRunner): IntegrationConnectionDbDriver {
  return {
    async upsert(record) {
      await sql.query(
        `INSERT INTO integration_connections (
          id, user_id, provider, account_ref, account_label, scopes, n8n_credential_id, token_enc,
          status, last_error_code, last_error_at, last_ok_at, connected_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        ON CONFLICT (id) DO UPDATE SET
          account_label = EXCLUDED.account_label,
          scopes = EXCLUDED.scopes,
          n8n_credential_id = EXCLUDED.n8n_credential_id,
          token_enc = EXCLUDED.token_enc,
          status = EXCLUDED.status,
          last_error_code = EXCLUDED.last_error_code,
          last_error_at = EXCLUDED.last_error_at,
          last_ok_at = EXCLUDED.last_ok_at,
          updated_at = EXCLUDED.updated_at`,
        [
          record.id,
          record.userId,
          record.provider,
          record.accountRef,
          record.accountLabel,
          record.scopes,
          record.n8nCredentialId,
          record.tokenEnc,
          record.status,
          record.lastErrorCode,
          record.lastErrorAt,
          record.lastOkAt,
          record.connectedAt,
          record.updatedAt,
        ],
      );
    },
    async remove(id) {
      await sql.query('DELETE FROM integration_connections WHERE id = $1', [id]);
    },
  };
}

/** Очередь очистки n8n в Postgres: строки кладут и триггеры 0018, и код (n8n был недоступен). */
export function sqlPurgeQueue(sql: SqlRunner): N8nPurgeQueue {
  return {
    async enqueue(kind, n8nId, reason) {
      await sql.query(
        `INSERT INTO n8n_purge_queue (object_kind, n8n_id, reason) VALUES ($1, $2, $3)
         ON CONFLICT (object_kind, n8n_id) DO NOTHING`,
        [kind, n8nId, reason],
      );
    },
    async list(limit) {
      const rows = await sql.query<{
        object_kind: N8nPurgeItem['kind'];
        n8n_id: string;
        attempts: number;
      }>(
        `SELECT object_kind, n8n_id, attempts FROM n8n_purge_queue
         ORDER BY queued_at, object_kind, n8n_id LIMIT $1`,
        [limit],
      );
      return rows.map((row) => ({
        kind: row.object_kind,
        n8nId: row.n8n_id,
        attempts: row.attempts,
      }));
    },
    async done(kind, n8nId) {
      await sql.query('DELETE FROM n8n_purge_queue WHERE object_kind = $1 AND n8n_id = $2', [
        kind,
        n8nId,
      ]);
    },
    async failed(kind, n8nId, code) {
      await sql.query(
        `UPDATE n8n_purge_queue SET attempts = attempts + 1, last_error_code = $3
         WHERE object_kind = $1 AND n8n_id = $2`,
        [kind, n8nId, code],
      );
    },
    async size() {
      const rows = await sql.query<{ n: string | number }>(
        'SELECT count(*) AS n FROM n8n_purge_queue',
        [],
      );
      return Number(rows[0]?.n ?? 0);
    },
  };
}

interface DeploymentRow {
  id: string;
  user_id: string;
  solution_id: string;
  template_id: string;
  template_version: number;
  connection_id: string;
  fields: Record<string, string> | string;
  n8n_workflow_id: string | null;
  webhook_secret_enc: string | null;
  status: AutomationDeploymentStatus;
  last_error_code: string | null;
  last_error_at: Date | string | null;
  last_ok_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export async function loadAutomationDeployments(
  sql: SqlRunner,
): Promise<StoredAutomationDeployment[]> {
  const rows = await sql.query<DeploymentRow>(
    `SELECT id, user_id, solution_id, template_id, template_version, connection_id, fields,
            n8n_workflow_id, webhook_secret_enc, status, last_error_code, last_error_at,
            last_ok_at, created_at, updated_at
     FROM automation_deployments`,
    [],
  );
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    solutionId: row.solution_id,
    templateId: row.template_id,
    templateVersion: Number(row.template_version),
    connectionId: row.connection_id,
    fields:
      typeof row.fields === 'string'
        ? (JSON.parse(row.fields) as Record<string, string>)
        : { ...row.fields },
    n8nWorkflowId: row.n8n_workflow_id,
    webhookSecretEnc: row.webhook_secret_enc,
    status: row.status,
    lastErrorCode: row.last_error_code,
    lastErrorAt: isoOrNull(row.last_error_at),
    lastOkAt: isoOrNull(row.last_ok_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }));
}

export function automationDeploymentDbDriver(sql: SqlRunner): AutomationDeploymentDbDriver {
  return {
    async upsert(record) {
      await sql.query(
        `INSERT INTO automation_deployments (
          id, user_id, solution_id, template_id, template_version, connection_id, fields,
          n8n_workflow_id, webhook_secret_enc, status, last_error_code, last_error_at, last_ok_at,
          created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8, $9, $10, $11, $12, $13, $14, $15)
        ON CONFLICT (id) DO UPDATE SET
          fields = EXCLUDED.fields,
          n8n_workflow_id = EXCLUDED.n8n_workflow_id,
          webhook_secret_enc = EXCLUDED.webhook_secret_enc,
          status = EXCLUDED.status,
          last_error_code = EXCLUDED.last_error_code,
          last_error_at = EXCLUDED.last_error_at,
          last_ok_at = EXCLUDED.last_ok_at,
          updated_at = EXCLUDED.updated_at`,
        [
          record.id,
          record.userId,
          record.solutionId,
          record.templateId,
          record.templateVersion,
          record.connectionId,
          JSON.stringify(record.fields),
          record.n8nWorkflowId,
          record.webhookSecretEnc,
          record.status,
          record.lastErrorCode,
          record.lastErrorAt,
          record.lastOkAt,
          record.createdAt,
          record.updatedAt,
        ],
      );
    },
    async remove(id) {
      await sql.query('DELETE FROM automation_deployments WHERE id = $1', [id]);
    },
  };
}

/**
 * Загружает подключения и шаблоны агентов и переводит хранилища на запись в базу (нужны таблицы
 * 0018).
 */
export async function attachIntegrationConnectionStore(
  sql: SqlRunner,
  store: IntegrationConnectionStore,
  deployments?: AutomationDeploymentStore,
): Promise<void> {
  store.loadExternal(await loadIntegrationConnections(sql));
  store.setDbDriver(integrationConnectionDbDriver(sql));
  if (deployments) {
    deployments.loadExternal(await loadAutomationDeployments(sql));
    deployments.setDbDriver(automationDeploymentDbDriver(sql));
  }
}
