import assert from 'node:assert/strict';
import test from 'node:test';
import type { Solution } from '../builder/types.js';
import { setTierEnforcedForTests } from '../billing/tier-usage.js';
import { exchangeNotionCode } from '../n8n/notion-oauth.js';
import { createNotionStateStore } from '../n8n/notion-state-store.js';
import {
  setN8nSchemaReadyForTests,
  setN8nTemplatesForTests,
  setN8nTemplatesPilotForTests,
} from '../n8n/switch.js';
import { DocStore } from '../store/doc-store.js';
import { FAKE_DATABASE_ID, FAKE_NOTION_SETTINGS } from '../testing/fake-notion.js';
import { NOTION_FIELDS, createN8nTemplatesHarness } from '../testing/n8n-templates.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';

/**
 * Шаблоны n8n у агентов и доставка заявок через API кабинета (шаг 5b): за тем же закрытием, что
 * подключение Notion; в ответах нет id копий в n8n, адресов и секретов вебхуков.
 */

setTierEnforcedForTests(false);
setN8nTemplatesForTests(false);
setN8nSchemaReadyForTests(true);

interface PublicTemplate {
  id: string;
  solutionId: string;
  templateId: string;
  fields: Record<string, string>;
  status: string;
  lastErrorCode: string | null;
  lastOkAt: string | null;
}

async function setup(t: test.TestContext) {
  const h = createN8nTemplatesHarness(Date.now());
  h.connections.setDbDriver({ upsert: async () => {}, remove: async () => {} });
  const states = createNotionStateStore(new DocStore('notion_oauth_templates_route_test'));
  const originalWarn = console.warn;
  console.warn = () => {};
  const server = await startTestServer(
    {},
    {
      n8nConnections: {
        store: h.connections,
        states,
        connections: h.notionConnections,
        settings: () => FAKE_NOTION_SETTINGS,
        n8nConfigured: () => true,
        fetchImpl: h.notion.fetchImpl,
        templates: { store: h.deployments, service: h.service, delivery: h.delivery },
      },
    },
  );
  t.after(async () => {
    console.warn = originalWarn;
    setN8nTemplatesPilotForTests(null);
    await server.close();
  });
  return { server, h };
}

const pilots: string[] = [];
async function signup(server: TestServer, name: string, pilot = true): Promise<AuthSession> {
  const session = await readJson<AuthSession>(
    await signupAndVerify(server.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
        password: 'password123',
        name,
      }),
    }),
  );
  if (pilot) pilots.push(session.user.id);
  setN8nTemplatesPilotForTests([...pilots]);
  return session;
}

function call(
  server: TestServer,
  session: AuthSession,
  method: string,
  path: string,
  body?: unknown,
) {
  return fetch(`${server.baseUrl}/api/integrations/notion${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Агент владельца и подключение Notion (подключение проверено в n8n-integration.test.ts). */
async function owner(
  server: TestServer,
  h: ReturnType<typeof createN8nTemplatesHarness>,
  name: string,
) {
  const session = await signup(server, name);
  const solutionId = `sol-${name}`;
  h.solutions.set(solutionId, {
    id: solutionId,
    ownerId: session.user.id,
    name: 'Агент',
  } as unknown as Solution);
  return { session, solutionId };
}

async function connect(h: ReturnType<typeof createN8nTemplatesHarness>, userId: string) {
  const grant = await exchangeNotionCode(FAKE_NOTION_SETTINGS, 'code-1', h.notion.fetchImpl);
  return h.notionConnections.connect(userId, grant);
}

test('закрыто не пилоту: шаблоны и доставка — 503', async (t) => {
  const { server } = await setup(t);
  const stranger = await signup(server, 'stranger', false);
  for (const [method, path] of [
    ['GET', '/databases'],
    ['GET', '/templates'],
    ['PUT', '/templates/sol-1/lead_to_notion'],
    ['DELETE', '/templates/dep_x'],
    ['GET', '/deliveries?leadIds=l1'],
    ['POST', '/deliveries/retry'],
    ['POST', '/backfill'],
  ] as const) {
    const response = await call(server, stranger, method, path, method === 'GET' ? undefined : {});
    assert.equal(response.status, 503, `${method} ${path}`);
  }
});

test('база → шаблон у агента → заявка отправлена → снятие; без секретов в ответах', async (t) => {
  const { server, h } = await setup(t);
  const { session, solutionId } = await owner(server, h, 'anna');
  const userId = session.user.id;

  const notConnected = await call(
    server,
    session,
    'PUT',
    `/templates/${solutionId}/lead_to_notion`,
    {
      fields: NOTION_FIELDS,
    },
  );
  assert.equal(notConnected.status, 409);
  assert.equal(
    (await readJson<{ error: { code: string } }>(notConnected)).error.code,
    'notion_not_connected',
  );

  await connect(h, userId);
  const databases = await readJson<{
    databases: Array<{ id: string; title: string; properties: Record<string, string> }>;
  }>(await call(server, session, 'GET', '/databases'));
  assert.deepEqual(
    databases.databases.map((db) => db.id),
    [FAKE_DATABASE_ID],
  );
  assert.equal(databases.databases[0]!.properties['ID заявки'], 'rich_text');

  const enabled = await call(server, session, 'PUT', `/templates/${solutionId}/lead_to_notion`, {
    fields: NOTION_FIELDS,
  });
  assert.equal(enabled.status, 200);
  const template = await readJson<PublicTemplate>(enabled);
  assert.equal(template.status, 'active');
  assert.deepEqual(template.fields, NOTION_FIELDS);
  const stored = h.deployments.get(template.id)!;
  const webhook = h.deployments.webhookOf(template.id)!;

  const list = await readJson<{ templates: PublicTemplate[] }>(
    await call(server, session, 'GET', `/templates?solutionId=${solutionId}`),
  );
  assert.deepEqual(
    list.templates.map((item) => item.id),
    [template.id],
  );

  h.leads.set('lead-r1', {
    id: 'lead-r1',
    solutionId,
    ownerId: userId,
    conversationId: null,
    name: 'Борис',
    contact: '@boris',
    question: 'Есть запись на завтра?',
    status: 'new',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await h.delivery.onLeadCreated(h.leads.get('lead-r1')!);
  const deliveries = await call(server, session, 'GET', '/deliveries?leadIds=lead-r1,unknown');
  const deliveriesText = await deliveries.text();
  const states = JSON.parse(deliveriesText) as {
    deliveries: Record<string, Array<{ state: string; url: string | null; templateId: string }>>;
    pending: number;
  };
  assert.equal(states.deliveries['lead-r1']![0]!.state, 'sent');
  assert.equal(states.deliveries['lead-r1']![0]!.templateId, 'lead_to_notion');
  assert.match(states.deliveries['lead-r1']![0]!.url!, /^https:\/\/www\.notion\.so\//);
  assert.equal(states.pending, 0);

  const retry = await call(server, session, 'POST', '/deliveries/retry', {
    deploymentId: template.id,
    leadId: 'lead-r1',
  });
  assert.deepEqual(await readJson(retry), { result: 'sent' });

  const removed = await call(server, session, 'DELETE', `/templates/${template.id}`);
  const removedText = await removed.text();
  assert.equal(removed.status, 200);
  assert.equal((JSON.parse(removedText) as PublicTemplate).status, 'removed');
  assert.equal(h.n8n.workflows.size, 0);

  // Ни id копии в n8n, ни адреса и секрета вебхука, ни токенов — в ответах.
  for (const text of [
    JSON.stringify(template),
    JSON.stringify(list),
    deliveriesText,
    removedText,
  ]) {
    assert.ok(!text.includes(stored.n8nWorkflowId!), text);
    assert.ok(!text.includes(webhook.secret));
    assert.ok(!text.includes(webhook.path));
    assert.ok(!text.includes('ntn_'));
  }
});

test('поля не по схеме и не по базе — 400 с полем; чужой агент и чужой шаблон — 404', async (t) => {
  const { server, h } = await setup(t);
  const { session, solutionId } = await owner(server, h, 'vera');
  const other = await owner(server, h, 'gleb');
  await connect(h, session.user.id);

  const bad = await call(server, session, 'PUT', `/templates/${solutionId}/lead_to_notion`, {
    fields: { ...NOTION_FIELDS, titleProperty: 'ID заявки', leadIdProperty: 'Имя' },
  });
  assert.equal(bad.status, 400);
  const body = await readJson<{ error: { code: string; details: { field: string } } }>(bad);
  assert.equal(body.error.code, 'fields_invalid');
  assert.equal(body.error.details.field, 'titleProperty');

  const missing = await call(server, session, 'PUT', `/templates/${solutionId}/lead_to_notion`, {
    fields: { ...NOTION_FIELDS, databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
  });
  assert.equal(missing.status, 400);
  assert.equal(
    (await readJson<{ error: { code: string } }>(missing)).error.code,
    'notion_database_not_found',
  );

  const foreign = await call(
    server,
    session,
    'PUT',
    `/templates/${other.solutionId}/lead_to_notion`,
    {
      fields: NOTION_FIELDS,
    },
  );
  assert.equal(foreign.status, 404);

  await connect(h, other.session.user.id);
  const theirs = await readJson<PublicTemplate>(
    await call(server, other.session, 'PUT', `/templates/${other.solutionId}/lead_to_notion`, {
      fields: NOTION_FIELDS,
    }),
  );
  assert.equal((await call(server, session, 'DELETE', `/templates/${theirs.id}`)).status, 404);
  const retry = await call(server, session, 'POST', '/deliveries/retry', {
    deploymentId: theirs.id,
    leadId: 'lead-x',
  });
  assert.equal(retry.status, 404);
  const mine = await readJson<{ templates: PublicTemplate[] }>(
    await call(server, session, 'GET', '/templates'),
  );
  assert.deepEqual(mine.templates, []);
});

test('база удалена: шаблон требует внимания; новая база и «Дописать пропущенные»', async (t) => {
  const { server, h } = await setup(t);
  const { session, solutionId } = await owner(server, h, 'dina');
  await connect(h, session.user.id);
  const template = await readJson<PublicTemplate>(
    await call(server, session, 'PUT', `/templates/${solutionId}/lead_to_notion`, {
      fields: NOTION_FIELDS,
    }),
  );
  h.n8n.outcomes.push({ kind: 'failed', code: 'not_found', status: 404 });
  const lead = {
    id: 'lead-d1',
    solutionId,
    ownerId: session.user.id,
    conversationId: null,
    name: 'Ира',
    contact: 'ira@example.com',
    question: 'Цена?',
    status: 'new' as const,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  h.leads.set(lead.id, lead);
  await h.delivery.onLeadCreated(lead);

  const list = await readJson<{ templates: PublicTemplate[] }>(
    await call(server, session, 'GET', '/templates'),
  );
  assert.equal(list.templates[0]!.status, 'needs_attention');
  assert.equal(list.templates[0]!.lastErrorCode, 'database_missing');
  const states = await readJson<{
    deliveries: Record<string, Array<{ state: string; code: string }>>;
    pending: number;
  }>(await call(server, session, 'GET', `/deliveries?leadIds=${lead.id}`));
  assert.deepEqual(states.deliveries[lead.id], [
    {
      deploymentId: template.id,
      templateId: 'lead_to_notion',
      state: 'waiting',
      code: 'database_missing',
      url: null,
    },
  ]);
  assert.equal(states.pending, 1);

  const fixed = await readJson<PublicTemplate>(
    await call(server, session, 'PUT', `/templates/${solutionId}/lead_to_notion`, {
      fields: NOTION_FIELDS,
    }),
  );
  assert.equal(fixed.id, template.id);
  assert.equal(fixed.status, 'active');
  assert.deepEqual(await readJson(await call(server, session, 'POST', '/backfill')), {
    retried: 1,
  });
  const after = await readJson<{
    deliveries: Record<string, Array<{ state: string }>>;
    pending: number;
  }>(await call(server, session, 'GET', `/deliveries?leadIds=${lead.id}`));
  assert.equal(after.deliveries[lead.id]![0]!.state, 'sent');
  assert.equal(after.pending, 0);
});
