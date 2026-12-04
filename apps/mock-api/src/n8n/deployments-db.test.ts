import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { BotLead, Solution } from '../builder/types.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { N8N_DELIVERY, PostgresDeliveryJournal } from '../google/delivery-journal.js';
import { AccountErasure, eraseAccount } from '../platform/account-erasure.js';
import { FAKE_NOTION_SETTINGS, createFakeN8n, createFakeNotion } from '../testing/fake-notion.js';
import { NOTION_FIELDS } from '../testing/n8n-templates.js';
import { openTestSql } from '../testing/sql.js';
import { createIntegrationConnectionStore } from './connection-store.js';
import { attachIntegrationConnectionStore, sqlPurgeQueue } from './db.js';
import { N8nDelivery } from './delivery.js';
import { createAutomationDeploymentStore } from './deployment-store.js';
import { createDeployments } from './deployments.js';
import { registerN8nErasure } from './erasure.js';
import { createNotionConnections } from './notion-connections.js';
import { exchangeNotionCode } from './notion-oauth.js';
import { processPurgeQueue } from './purge.js';

// Шаблоны у агентов и их запуски в Postgres поверх предложения 0018 (в migration-list.ts его нет до
// одобрения владельца): строки проходят проверки схемы, секрет вебхука — только зашифрованным,
// запуски — в журнале 0015/0016 со своим действием и не видны доставке в Таблицу, удаление агента и
// аккаунта не оставляет строк и копий.
const proposal = readFileSync(
  new URL('../../../../docs/n8n/0018_n8n_templates.proposal.sql', import.meta.url),
  'utf8',
);
const SECRET = 'db-test-secret-0123456789abcdef0123';
const USER = 'u-d';

test('шаблоны n8n у агентов и их запуски в Postgres (предложение 0018)', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, [...MIGRATIONS, { id: '0018_n8n_templates', sql: proposal }]);
  const q = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  for (const [id, name] of [
    ['sol-d', 'Помощник'],
    ['sol-e', 'Второй'],
  ]) {
    await q(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
       VALUES ($1, $2, 'customer_bot', 'active', $3, 1, 1, 'customer_bot')`,
      [id, USER, name],
    );
  }

  const notion = createFakeNotion();
  const n8n = createFakeN8n();
  const purge = sqlPurgeQueue(sql.runner);
  const leads = new Map<string, BotLead>();
  const getSolution = async (userId: string, id: string) =>
    userId === USER ? ({ id, ownerId: USER, name: 'Помощник' } as unknown as Solution) : null;
  const build = async () => {
    const store = createIntegrationConnectionStore({ secret: SECRET });
    const deployments = createAutomationDeploymentStore({ secret: SECRET });
    await attachIntegrationConnectionStore(sql.runner, store, deployments);
    const connections = createNotionConnections({
      store,
      n8n: () => n8n.adapter,
      settings: () => FAKE_NOTION_SETTINGS,
      purge: () => purge,
      deployments: () => service,
      fetchImpl: notion.fetchImpl,
      log: () => {},
    });
    const service = createDeployments({
      deployments,
      connections: store,
      n8n: () => n8n.adapter,
      purge: () => purge,
      refresh: (id) => connections.refresh(id),
      getSolution,
      fetchImpl: notion.fetchImpl,
      log: () => {},
    });
    const journal = new PostgresDeliveryJournal(sql.runner, N8N_DELIVERY);
    const delivery = new N8nDelivery({
      journal: () => journal,
      leads: () => ({
        getLead: async (_owner: string, id: string) => leads.get(id) ?? null,
        getSolution,
      }),
      deployments,
      connections: store,
      n8n: () => n8n.adapter,
      refresh: (id) => connections.refresh(id),
      enabled: () => true,
      siteUrl: () => 'https://ketner.org',
      fetchImpl: notion.fetchImpl,
      log: () => {},
    });
    return { store, deployments, connections, service, journal, delivery };
  };
  const lead = (id: string): BotLead => {
    const value: BotLead = {
      id,
      solutionId: 'sol-d',
      ownerId: USER,
      conversationId: null,
      name: 'Анна',
      contact: 'anna@example.com',
      question: 'Когда можно прийти?',
      status: 'new',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    leads.set(id, value);
    return value;
  };

  const first = await build();
  assert.equal(first.deployments.durable(), true);
  const connection = await first.connections.connect(
    USER,
    await exchangeNotionCode(FAKE_NOTION_SETTINGS, 'code', notion.fetchImpl),
  );
  const deployment = await first.service.enable(USER, 'sol-d', 'lead_to_notion', NOTION_FIELDS);
  const webhook = first.deployments.webhookOf(deployment.id)!;

  // В базе: копия, зашифрованные адрес и секрет вебхука, поля — jsonb.
  const [row] = await q<{
    status: string;
    n8n_workflow_id: string;
    webhook_secret_enc: string;
    fields: Record<string, string>;
    template_version: number;
  }>(
    `SELECT status, n8n_workflow_id, webhook_secret_enc, fields, template_version
       FROM automation_deployments WHERE id = $1`,
    [deployment.id],
  );
  assert.equal(row!.status, 'active');
  assert.equal(row!.n8n_workflow_id, deployment.n8nWorkflowId);
  assert.match(row!.webhook_secret_enc, /^v1\./);
  assert.ok(!row!.webhook_secret_enc.includes(webhook.secret));
  assert.ok(!row!.webhook_secret_enc.includes(webhook.path));
  assert.deepEqual(row!.fields, NOTION_FIELDS);
  assert.equal(row!.template_version, 1);

  // Перезапуск: шаблон и секрет на месте.
  const second = await build();
  assert.deepEqual(second.deployments.webhookOf(deployment.id), webhook);
  assert.equal(second.deployments.get(deployment.id)?.status, 'active');

  // Запуск: исполнение `n8n:<шаблон>:<заявка>` в журнале, действие record.create_external.
  await second.delivery.onLeadCreated(lead('lead-1'));
  const [execution] = await q<{
    id: string;
    kind: string;
    trigger_kind: string;
    trigger_ref: string;
    idempotency_key: string;
    status: string;
  }>(
    `SELECT id, kind, trigger_kind, trigger_ref, idempotency_key, status FROM executions
      WHERE user_id = $1`,
    [USER],
  );
  assert.deepEqual(
    { ...execution },
    {
      id: `n8n:${deployment.id}:lead-1`,
      kind: 'delivery',
      trigger_kind: 'lead_created',
      trigger_ref: 'lead:lead-1',
      idempotency_key: `n8n:${deployment.id}:lead-1`,
      status: 'succeeded',
    },
  );
  const [effect] = await q<{
    action: string;
    step_key: string;
    status: string;
    result_ref: string;
  }>('SELECT action, step_key, status, result_ref FROM execution_effects WHERE user_id = $1', [
    USER,
  ]);
  assert.equal(effect!.action, 'record.create_external');
  assert.equal(effect!.step_key, 'n8n_run');
  assert.equal(effect!.status, 'committed');
  assert.match(effect!.result_ref, /^[0-9a-f-]{36}$/);
  const latest = await second.journal.latest(USER, `${deployment.id}:lead-1`);
  assert.equal(latest?.resultRef, effect!.result_ref);

  // Сбой (база удалена): шаблон `needs_attention` проходит проверку схемы; Таблица его не видит.
  n8n.outcomes.push({ kind: 'failed', code: 'not_found', status: 404 });
  await second.delivery.onLeadCreated(lead('lead-2'));
  const [attention] = await q<{ status: string; last_error_code: string }>(
    'SELECT status, last_error_code FROM automation_deployments WHERE id = $1',
    [deployment.id],
  );
  assert.deepEqual(
    { ...attention },
    { status: 'needs_attention', last_error_code: 'database_missing' },
  );
  assert.equal((await second.journal.failed(USER, 10)).length, 1);
  const sheets = new PostgresDeliveryJournal(sql.runner);
  assert.deepEqual(await sheets.failed(USER, 10), []);
  assert.equal((await sheets.latestFor(USER, ['lead-1', `${deployment.id}:lead-1`])).size, 0);
  assert.deepEqual(await sheets.due(Date.now() + 86_400_000, 10), []);

  // Удаление агента: строка уходит каскадом, копия — в очередь очистки (триггер 0018).
  const other = await second.service.enable(USER, 'sol-e', 'lead_to_notion', NOTION_FIELDS);
  await q("DELETE FROM solutions WHERE id = 'sol-e'");
  assert.equal(await second.service.forgetSolution(USER, 'sol-e'), 1);
  assert.equal(second.deployments.get(other.id), undefined);
  const queued = await purge.list(10);
  assert.deepEqual(
    queued.map((item) => ({ kind: item.kind, n8nId: item.n8nId })),
    [{ kind: 'workflow', n8nId: other.n8nWorkflowId }],
  );
  const [reason] = await q<{ reason: string }>('SELECT reason FROM n8n_purge_queue');
  assert.equal(reason!.reason, 'solution_deleted');
  assert.deepEqual(await processPurgeQueue(n8n.adapter, purge, { log: () => {} }), {
    deleted: 1,
    failed: 0,
  });

  // Отключение Notion: шаблон снят (строка без копии и секрета), подключение — без токенов.
  await second.connections.disconnect(USER, connection.id);
  const [removed] = await q<{
    status: string;
    n8n_workflow_id: string | null;
    webhook_secret_enc: string | null;
  }>(
    'SELECT status, n8n_workflow_id, webhook_secret_enc FROM automation_deployments WHERE id = $1',
    [deployment.id],
  );
  assert.deepEqual(
    { ...removed },
    { status: 'removed', n8n_workflow_id: null, webhook_secret_enc: null },
  );

  // Удаление аккаунта: строки шаблонов — до подключений (ON DELETE RESTRICT), очередь пуста.
  await second.connections.connect(
    USER,
    await exchangeNotionCode(FAKE_NOTION_SETTINGS, 'code', notion.fetchImpl),
  );
  await second.service.enable(USER, 'sol-d', 'lead_to_notion', NOTION_FIELDS);
  const registry = new AccountErasure();
  registerN8nErasure(registry, {
    store: second.store,
    connections: second.connections,
    deployments: second.deployments,
  });
  const report = await eraseAccount(USER, registry);
  assert.equal(report.complete, true);
  const count = async (table: string) =>
    (
      await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [USER])
    )[0]!.n;
  assert.equal(await count('automation_deployments'), 0);
  assert.equal(await count('integration_connections'), 0);
  assert.equal(await purge.size(), 0);
  assert.equal(n8n.workflows.size, 0);
  assert.equal(n8n.credentials.size, 0);
});
