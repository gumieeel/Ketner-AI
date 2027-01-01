import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// Шаблоны n8n, вариант A (docs/N8N_TEMPLATES.md, раздел 8): запись 0018 — дословно текст, одобренный
// владельцем (docs/n8n/0018_n8n_templates.proposal.sql, начиная с раздела «1.»). Тест применяет список
// миграций и проверяет схему, очередь очистки n8n и откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/n8n/${name}`, import.meta.url), 'utf8');
const proposal = doc('0018_n8n_templates.proposal.sql');
const rollback = doc('0018_n8n_templates.rollback.sql');

const MARKER = '-- 1. Подключение аккаунта провайдера';

test('0018: текст после заголовка дословно совпадает с одобренным; дальше — только 0019–0026', () => {
  const index = MIGRATIONS.findIndex((item) => item.id === '0018_n8n_templates');
  const last = MIGRATIONS[index]!;
  assert.deepEqual(
    MIGRATIONS.slice(index + 1).map((item) => item.id),
    [
      '0019_template_approval',
      '0020_whatsapp_channels',
      '0021_amocrm_provider',
      '0022_agent_worker',
      '0023_conversation_takeover',
      '0024_bot_reply_drafts',
      '0025_payments',
      '0026_telegram_business',
      '0027_sales_followups',
      '0028_email_triage',
      '0029_scenarios',
      '0030_business_facts',
      '0031_bitrix24',
      '0032_online_booking',
      '0033_deals',
      '0034_ledger',
      '0035_outgoing_documents',
      '0036_business_files',
      '0037_stock',
      '0038_staff_tasks',
      '0039_customers',
    ],
  );
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(last.sql.slice(last.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
});

test('0018 в Postgres: подключения, шаблоны у агентов, очередь очистки n8n; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  const rejects = async (label: string, text: string) => {
    await assert.rejects(
      () => q(text),
      /violates|duplicate key|is not allowed|still referenced/,
      label,
    );
  };

  for (const [id, user] of [
    ['sol-a', 'u-a'],
    ['sol-b', 'u-a'],
    ['sol-x', 'u-x'],
  ] as const) {
    await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
             VALUES ('${id}', '${user}', 'customer_bot', 'active', 'Агент', 1, 1, 'customer_bot')`);
  }

  // --- Подключения ---
  const connection = (values: string) =>
    `INSERT INTO integration_connections (id, user_id, provider, account_ref, account_label, scopes, n8n_credential_id, token_enc, status)
     VALUES ${values}`;
  await q(
    connection(
      `('conn_notion_aaaaaaaa', 'u-a', 'notion', 'ws-1', 'Магазин', 'read,insert', 'cred1', 'v1.aaa.bbb.ccc', 'connected')`,
    ),
  );
  // Строка без копии токена схемой разрешена (token_enc NULL у подключённого).
  await q(
    connection(
      `('conn_slack_aaaaaaaaa', 'u-a', 'slack', 'T123', 'Команда', 'chat:write', 'cred2', NULL, 'connected')`,
    ),
  );
  await q(
    connection(
      `('conn_notion_xxxxxxxx', 'u-x', 'notion', 'ws-x', NULL, 'read,insert', 'cred3', 'v1.a.b.c', 'connected')`,
    ),
  );

  await rejects(
    'открытый токен',
    connection(
      `('conn_plain_aaaaaaaaa', 'u-a', 'trello', 'm-1', NULL, 'read,write', 'cred9', 'secret_plain_token', 'connected')`,
    ),
  );
  await rejects(
    'подключено без учётных данных в n8n',
    connection(
      `('conn_nocred_aaaaaaaa', 'u-a', 'trello', 'm-1', NULL, 'read,write', NULL, 'v1.a.b.c', 'connected')`,
    ),
  );
  await rejects(
    'отключено, а копия токена осталась',
    connection(
      `('conn_left_aaaaaaaaaa', 'u-a', 'trello', 'm-1', NULL, 'read,write', NULL, 'v1.a.b.c', 'disconnected')`,
    ),
  );
  await rejects(
    'отключено, а учётные данные в n8n остались',
    connection(
      `('conn_left_bbbbbbbbbb', 'u-a', 'trello', 'm-1', NULL, 'read,write', 'cred8', NULL, 'disconnected')`,
    ),
  );
  await rejects(
    'провайдер вне списка',
    connection(
      `('conn_hub_aaaaaaaaaaa', 'u-a', 'hubspot', 'h-1', NULL, 'crm', 'cred7', NULL, 'connected')`,
    ),
  );
  await rejects(
    'тот же аккаунт Notion подключён дважды',
    connection(
      `('conn_notion_bbbbbbbb', 'u-a', 'notion', 'ws-1', NULL, 'read,insert', 'cred6', 'v1.a.b.c', 'connected')`,
    ),
  );
  await rejects(
    'одни учётные данные n8n у двух подключений',
    connection(
      `('conn_trello_aaaaaaaa', 'u-a', 'trello', 'm-1', NULL, 'read,write', 'cred1', NULL, 'connected')`,
    ),
  );
  await rejects(
    'код сбоя с текстом',
    `UPDATE integration_connections SET last_error_code = 'Unauthorized: token xyz' WHERE id = 'conn_notion_aaaaaaaa'`,
  );
  // Тот же аккаунт после отключения можно подключить снова: отключённая строка не держит его.
  await q(
    `INSERT INTO integration_connections (id, user_id, provider, account_ref, scopes, status)
     VALUES ('conn_trello_old_aaaa', 'u-a', 'trello', 'm-2', 'read,write', 'disconnected')`,
  );
  await q(
    connection(
      `('conn_trello_new_aaaa', 'u-a', 'trello', 'm-2', NULL, 'read,write', 'cred5', NULL, 'connected')`,
    ),
  );

  // --- Шаблоны у агентов ---
  const deployment = (values: string) =>
    `INSERT INTO automation_deployments (id, user_id, solution_id, template_id, template_version, connection_id, fields, n8n_workflow_id, webhook_secret_enc, status)
     VALUES ${values}`;
  await q(
    deployment(
      `('dep_notion_aaaaaaaaa', 'u-a', 'sol-a', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '{"databaseId":"db-1"}', NULL, NULL, 'pending')`,
    ),
  );
  await q(
    `UPDATE automation_deployments SET status = 'active', n8n_workflow_id = 'wf1', webhook_secret_enc = 'v1.s.e.c'
     WHERE id = 'dep_notion_aaaaaaaaa'`,
  );
  await q(
    deployment(
      `('dep_slack_aaaaaaaaaa', 'u-a', 'sol-b', 'lead_to_slack', 1, 'conn_slack_aaaaaaaaa', '{"channelId":"C1"}', 'wf2', 'v1.s.e.c', 'active')`,
    ),
  );

  await rejects(
    'работает без копии в n8n',
    deployment(
      `('dep_bad_aaaaaaaaaaaa', 'u-a', 'sol-b', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '{}', NULL, NULL, 'active')`,
    ),
  );
  await rejects(
    'секрет вебхука в открытом виде',
    deployment(
      `('dep_bad_bbbbbbbbbbbb', 'u-a', 'sol-b', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '{}', 'wf9', 'plain-secret', 'active')`,
    ),
  );
  await rejects(
    'в полях шаблона — токен',
    deployment(
      `('dep_bad_cccccccccccc', 'u-a', 'sol-b', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '{"apiToken":"abcd1234"}', NULL, NULL, 'pending')`,
    ),
  );
  await rejects(
    'в полях шаблона — ключ Slack',
    deployment(
      `('dep_bad_dddddddddddd', 'u-a', 'sol-b', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '{"note":"xoxb-1234567890-abcdef"}', NULL, NULL, 'pending')`,
    ),
  );
  await rejects(
    'поля шаблона — не объект',
    deployment(
      `('dep_bad_eeeeeeeeeeee', 'u-a', 'sol-b', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '["db-1"]', NULL, NULL, 'pending')`,
    ),
  );
  await rejects(
    'чужое подключение',
    deployment(
      `('dep_bad_ffffffffffff', 'u-a', 'sol-b', 'lead_to_notion', 1, 'conn_notion_xxxxxxxx', '{}', NULL, NULL, 'pending')`,
    ),
  );
  await rejects(
    'чужое решение',
    deployment(
      `('dep_bad_gggggggggggg', 'u-a', 'sol-x', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '{}', NULL, NULL, 'pending')`,
    ),
  );
  await rejects(
    'тот же шаблон у агента дважды',
    deployment(
      `('dep_bad_hhhhhhhhhhhh', 'u-a', 'sol-a', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '{}', NULL, NULL, 'pending')`,
    ),
  );
  await rejects(
    'одна копия процесса n8n у двух шаблонов',
    deployment(
      `('dep_bad_iiiiiiiiiiii', 'u-a', 'sol-b', 'lead_to_notion', 1, 'conn_notion_aaaaaaaa', '{}', 'wf1', 'v1.s.e.c', 'active')`,
    ),
  );
  await rejects(
    'подключение с шаблонами не удалить',
    `DELETE FROM integration_connections WHERE id = 'conn_notion_aaaaaaaa'`,
  );

  // Снятый шаблон: копии в n8n нет, тот же шаблон можно включить снова.
  await q(
    `UPDATE automation_deployments SET status = 'removed', n8n_workflow_id = NULL, webhook_secret_enc = NULL
     WHERE id = 'dep_notion_aaaaaaaaa'`,
  );
  await q(
    deployment(
      `('dep_notion_bbbbbbbbb', 'u-a', 'sol-a', 'lead_to_notion', 2, 'conn_notion_aaaaaaaa', '{}', 'wf3', 'v1.s.e.c', 'active')`,
    ),
  );
  const purge = () =>
    q<{ object_kind: string; n8n_id: string; reason: string }>(
      'SELECT object_kind, n8n_id, reason FROM n8n_purge_queue ORDER BY object_kind, n8n_id',
    );
  assert.equal((await purge()).length, 0, 'обычное снятие (код удалил в n8n) очередь не трогает');

  // Удаление агента: его шаблоны удаляются каскадом, живая копия процесса — в очередь очистки.
  await q(`DELETE FROM solutions WHERE id = 'sol-a'`);
  assert.equal(
    (await q(`SELECT id FROM automation_deployments WHERE solution_id = 'sol-a'`)).length,
    0,
  );
  assert.deepEqual(
    (await purge()).map((row) => ({ ...row })),
    [{ object_kind: 'workflow', n8n_id: 'wf3', reason: 'solution_deleted' }],
  );

  // Стирание аккаунта: сначала шаблоны, потом подключения; живые объекты n8n — в очередь, без user_id.
  await q(`DELETE FROM automation_deployments WHERE user_id = 'u-a'`);
  await q(`DELETE FROM integration_connections WHERE user_id = 'u-a'`);
  assert.deepEqual(
    (await purge()).map((row) => `${row.object_kind}:${row.n8n_id}`),
    ['credential:cred1', 'credential:cred2', 'credential:cred5', 'workflow:wf2', 'workflow:wf3'],
  );
  const columns = await q<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'n8n_purge_queue'`,
  );
  assert.ok(!columns.some((row) => row.column_name === 'user_id'), 'в очереди нет user_id');
  // Повтор того же объекта в очереди не дублируется (ON CONFLICT DO NOTHING в триггере).
  await rejects(
    'дубль в очереди очистки',
    `INSERT INTO n8n_purge_queue (object_kind, n8n_id, reason) VALUES ('workflow', 'wf2', 'account_erased')`,
  );
  // Чужой аккаунт не задет.
  assert.equal((await q(`SELECT id FROM integration_connections WHERE user_id = 'u-x'`)).length, 1);

  // Откат.
  await sql.runner.query(rollback);
  const left = await q<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema()
       AND table_name IN ('integration_connections', 'automation_deployments', 'n8n_purge_queue')`,
  );
  assert.equal(left.length, 0, 'таблиц после отката нет');
  const fn = await q(
    `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname IN ('automation_deployments_purge', 'integration_connections_purge')
       AND n.nspname = current_schema()`,
  );
  assert.equal(fn.length, 0, 'функций после отката нет');
  // Журнал и решения на месте.
  assert.equal((await q(`SELECT id FROM solutions WHERE id = 'sol-b'`)).length, 1);
});
