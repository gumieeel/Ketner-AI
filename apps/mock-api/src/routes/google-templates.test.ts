import assert from 'node:assert/strict';
import test from 'node:test';
import type { Solution } from '../builder/types.js';
import { AccountTiers, type AccountTier } from '../billing/account-tiers.js';
import { setTierEnforcedForTests } from '../billing/tier-usage.js';
import { createGoogleTemplatesStateStore } from '../n8n/google-state-store.js';
import {
  GOOGLE_TEMPLATES_ENABLED,
  googleTemplatesEnabledFor,
  setGoogleTemplatesForTests,
  setGoogleTemplatesPilotForTests,
  setTemplateApprovalReadyForTests,
} from '../n8n/google-switch.js';
import { createNotionStateStore } from '../n8n/notion-state-store.js';
import {
  setN8nSchemaReadyForTests,
  setN8nTemplatesForTests,
  setN8nTemplatesPilotForTests,
} from '../n8n/switch.js';
import { DocStore } from '../store/doc-store.js';
import { FAKE_NOTION_SETTINGS } from '../testing/fake-notion.js';
import { FAKE_TEMPLATES_SETTINGS } from '../testing/fake-google-templates.js';
import { createN8nTemplatesHarness } from '../testing/n8n-templates.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';

/**
 * Подключение Google для шаблонов и «Заявка → Google Календарь» через API кабинета (шаг 7b-2):
 * только пилот; поток как у Notion; одно место в тарифе на аккаунт Google; в ответах нет токенов,
 * id объектов n8n, адресов и секретов вебхуков.
 */

setTierEnforcedForTests(false);
setN8nTemplatesForTests(true);
setN8nSchemaReadyForTests(true);
setGoogleTemplatesForTests(false);

interface Card {
  available: boolean;
  connected: boolean;
  status: string | null;
  email: string | null;
  grants: { calendar: boolean; gmail: boolean };
  tier: null | { active: boolean; servicesUsed: number; servicesLimit: number };
}

async function setup(
  t: test.TestContext,
  options: { settings?: boolean; tiers?: AccountTiers } = {},
) {
  const h = createN8nTemplatesHarness(Date.now());
  h.connections.setDbDriver({ upsert: async () => {}, remove: async () => {} });
  const states = createGoogleTemplatesStateStore(
    new DocStore(`google_templates_route_test_${Math.random()}`),
  );
  const originalWarn = console.warn;
  console.warn = () => {};
  const server = await startTestServer(
    {},
    {
      n8nConnections: {
        store: h.connections,
        states: createNotionStateStore(new DocStore('notion_oauth_google_route_test')),
        connections: h.notionConnections,
        settings: () => FAKE_NOTION_SETTINGS,
        n8nConfigured: () => true,
        fetchImpl: h.fetchImpl,
        templates: { store: h.deployments, service: h.service, delivery: h.delivery },
      },
      googleTemplates: {
        states,
        connections: h.googleConnections,
        settings: () => (options.settings === false ? null : FAKE_TEMPLATES_SETTINGS),
        n8nConfigured: () => true,
        fetchImpl: h.fetchImpl,
      },
      ...(options.tiers ? { accountTiers: options.tiers } : {}),
    },
  );
  t.after(async () => {
    console.warn = originalWarn;
    setGoogleTemplatesPilotForTests(null);
    setN8nTemplatesPilotForTests(null);
    await server.close();
  });
  return { server, h, states };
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
  setGoogleTemplatesPilotForTests([...pilots]);
  return session;
}

function call(
  server: TestServer,
  session: AuthSession | null,
  method: string,
  path: string,
  body?: unknown,
) {
  return fetch(`${server.baseUrl}/api/integrations/google-templates${path}`, {
    method,
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Начать подключение и пройти колбэк: код и state из фрагмента адреса возврата. */
async function startAndCallback(server: TestServer, session: AuthSession, code = 'code-1') {
  const start = await call(server, session, 'POST', '/start', { returnTo: '/solutions' });
  assert.equal(start.status, 200);
  const url = new URL((await readJson<{ url: string }>(start)).url);
  const state = url.searchParams.get('state')!;
  const callback = await call(
    server,
    null,
    'GET',
    `/callback?state=${encodeURIComponent(state)}&code=${code}`,
  );
  assert.equal(callback.status, 302);
  const fragment = new URLSearchParams(new URL(callback.headers.get('location')!).hash.slice(1));
  return { code: fragment.get('gt_code'), state: fragment.get('gt_state') };
}

test('в коде шаблоны Google выключены для всех — открыты только пилоту', () => {
  assert.equal(GOOGLE_TEMPLATES_ENABLED, false);
  setGoogleTemplatesForTests(null);
  assert.equal(googleTemplatesEnabledFor('c4b78d88-6aee-4183-bd19-33a40e9ffece'), true);
  assert.equal(googleTemplatesEnabledFor('someone-else'), false);
  setGoogleTemplatesForTests(false);
});

test('не пилоту и без настроек — 503 на все адреса', async (t) => {
  const options: { settings?: boolean } = {};
  const { server } = await setup(t, options);
  const stranger = await signup(server, 'stranger', false);
  for (const [method, path] of [
    ['GET', ''],
    ['POST', '/start'],
    ['POST', '/confirm'],
    ['GET', '/templates'],
    ['PUT', '/templates/sol-1/lead_to_google_calendar'],
    ['GET', '/deliveries?leadIds=l1'],
    ['POST', '/backfill'],
  ] as const) {
    const response = await call(server, stranger, method, path, method === 'GET' ? undefined : {});
    assert.equal(response.status, 503, `${method} ${path}`);
  }
  const pilot = await signup(server, 'pilot');
  assert.equal((await call(server, pilot, 'GET', '')).status, 200);
  options.settings = false;
  assert.equal((await call(server, pilot, 'GET', '')).status, 503);
});

test('подключение → календарь у агента → заявка в Календаре → отключение; без секретов в ответах', async (t) => {
  const { server, h } = await setup(t);
  const owner = await signup(server, 'anna');
  const userId = owner.user.id;
  h.solutions.set('sol-anna', {
    id: 'sol-anna',
    ownerId: userId,
    name: 'Агент',
  } as unknown as Solution);

  const flow = await startAndCallback(server, owner);
  // state одноразов и привязан к аккаунту.
  const other = await signup(server, 'other');
  assert.equal((await call(server, other, 'POST', '/confirm', flow)).status, 400);
  const flow2 = await startAndCallback(server, owner);
  const confirmed = await call(server, owner, 'POST', '/confirm', flow2);
  assert.equal(confirmed.status, 200);
  const card = await readJson<Card>(confirmed);
  assert.equal(card.connected, true);
  assert.equal(card.email, 'owner@example.com');
  assert.deepEqual(card.grants, { calendar: true, gmail: true });
  assert.equal((await call(server, owner, 'POST', '/confirm', flow2)).status, 400);

  // Шаблон Notion через этот адрес не включается; Google — через адрес Notion тоже.
  assert.equal(
    (await call(server, owner, 'PUT', '/templates/sol-anna/lead_to_notion', {})).status,
    404,
  );
  const enabled = await call(server, owner, 'PUT', '/templates/sol-anna/lead_to_google_calendar', {
    fields: { delayMinutes: 15, durationMinutes: 60 },
    language: 'en',
  });
  assert.equal(enabled.status, 200);
  const text = await enabled.text();
  assert.ok(!text.includes('n8nWorkflowId') && !text.includes('webhook') && !text.includes('ya29'));
  const deployment = JSON.parse(text) as { id: string; fields: Record<string, string> };
  assert.equal(deployment.fields.delayMinutes, '15');
  assert.equal(deployment.fields.durationMinutes, '60');
  assert.equal([...h.google.calendars.values()][0]?.summary, 'Ketner requests');
  const notionPut = await fetch(
    `${server.baseUrl}/api/integrations/notion/templates/sol-anna/lead_to_google_calendar`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: '{}',
    },
  );
  assert.equal(notionPut.status, 404);

  const list = await readJson<{ templates: { id: string }[] }>(
    await call(server, owner, 'GET', '/templates?solutionId=sol-anna'),
  );
  assert.deepEqual(
    list.templates.map((item) => item.id),
    [deployment.id],
  );

  const lead = await h.lead({ solutionId: 'sol-anna', ownerId: userId });
  const deliveries = await readJson<{
    deliveries: Record<string, { state: string }[]>;
    pending: number;
  }>(await call(server, owner, 'GET', `/deliveries?leadIds=${lead.id}`));
  assert.equal(deliveries.deliveries[lead.id]?.[0]?.state, 'sent');
  assert.equal(deliveries.pending, 0);

  const off = await call(server, owner, 'DELETE', '/connection');
  assert.equal((await readJson<Card>(off)).status, 'disconnected');
  assert.equal(h.n8n.credentials.size, 0);
  assert.equal(h.n8n.workflows.size, 0);
  assert.ok(h.google.revoked.includes('1//refresh-1'));
});

test('раздел выключили, а Google подключён: карточка и отключение — можно, остальное — 503', async (t) => {
  const options: { settings?: boolean } = {};
  const { server, h } = await setup(t, options);
  const owner = await signup(server, 'emergency');
  await call(server, owner, 'POST', '/confirm', await startAndCallback(server, owner));
  options.settings = false;
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.available, false);
  assert.equal(card.connected, true);
  assert.equal((await call(server, owner, 'POST', '/start', {})).status, 503);
  const off = await call(server, owner, 'DELETE', '/connection');
  assert.equal((await readJson<Card>(off)).status, 'disconnected');
  assert.equal(h.n8n.credentials.size, 0);
});

test('тариф: один аккаунт Google — одно место вместе с Таблицей; другой аккаунт — второе', async (t) => {
  setTierEnforcedForTests(true);
  t.after(() => setTierEnforcedForTests(false));
  const tiers = new AccountTiers(new DocStore<AccountTier>(`account_tiers_gt_${Math.random()}`));
  const { server, h } = await setup(t, { tiers });
  const owner = await signup(server, 'seats');
  await tiers.set(owner.user.id, 'start', 'admin');
  // Таблица уже на этом аккаунте Google: место занято, но тем же аккаунтом.
  await server.googleConnectionStore.connect({
    userId: owner.user.id,
    googleSub: 'google-sub-1',
    googleEmail: 'owner@example.com',
    scopes: ['openid'],
    refreshToken: '1//sheets',
    spreadsheet: { id: 'sheet-1', url: 'https://docs.google.com/spreadsheets/d/sheet-1' },
  });

  h.google.grant = { ...h.google.grant, sub: 'google-sub-2', refreshToken: '1//refresh-2' };
  const otherAccount = await call(
    server,
    owner,
    'POST',
    '/confirm',
    await startAndCallback(server, owner),
  );
  assert.equal(otherAccount.status, 403);
  assert.equal(
    (await readJson<{ error: { code: string } }>(otherAccount)).error.code,
    'service_limit',
  );
  assert.ok(h.google.revoked.includes('1//refresh-2'), 'доступ другого аккаунта отозван');

  h.google.grant = { ...h.google.grant, sub: 'google-sub-1', refreshToken: '1//refresh-1' };
  const sameAccount = await call(
    server,
    owner,
    'POST',
    '/confirm',
    await startAndCallback(server, owner),
  );
  assert.equal(sameAccount.status, 200);
  assert.equal((await readJson<Card>(sameAccount)).tier?.servicesUsed, 1);
});

test('Gmail: показ письма → включение этим текстом; без 0019 — 503; чужой агент — 404', async (t) => {
  const { server, h } = await setup(t);
  t.after(() => setTemplateApprovalReadyForTests(null));
  const owner = await signup(server, 'vera');
  h.solutions.set('sol-vera', {
    id: 'sol-vera',
    ownerId: owner.user.id,
    name: 'Студия',
  } as unknown as Solution);
  const flow = await startAndCallback(server, owner);
  const opened = await readJson<Card & { gmailAvailable: boolean }>(
    await call(server, owner, 'POST', '/confirm', flow),
  );
  assert.equal(opened.gmailAvailable, true, '0019 в списке миграций');
  setTemplateApprovalReadyForTests(false);
  const card = await readJson<{ gmailAvailable: boolean }>(await call(server, owner, 'GET', ''));
  assert.equal(card.gmailAvailable, false, 'без 0019');

  const fields = { variant: 'detailed', signature: 'Вера, студия' };
  const previewPath = '/templates/sol-vera/lead_to_gmail_confirmation/preview';
  const preview = await readJson<{ subject: string; body: string; text: string }>(
    await call(server, owner, 'POST', previewPath, { fields, language: 'ru' }),
  );
  assert.equal(preview.subject, 'Студия: мы получили вашу заявку');
  assert.ok(preview.body.endsWith('\n\nВера, студия'));
  const put = (body: unknown) =>
    call(server, owner, 'PUT', '/templates/sol-vera/lead_to_gmail_confirmation', body);
  const closed = await put({ fields, language: 'ru', approvedText: preview.text });
  assert.equal(closed.status, 503);
  assert.equal(
    (await readJson<{ error: { code: string } }>(closed)).error.code,
    'gmail_unavailable',
  );

  setTemplateApprovalReadyForTests(true);
  const status = await readJson<{ gmailAvailable: boolean }>(await call(server, owner, 'GET', ''));
  assert.equal(status.gmailAvailable, true);
  const changed = await put({
    fields: { ...fields, variant: 'short' },
    language: 'ru',
    approvedText: preview.text,
  });
  assert.equal(changed.status, 409);
  assert.equal(
    (await readJson<{ error: { code: string } }>(changed)).error.code,
    'preview_changed',
  );
  const enabled = await put({ fields, language: 'ru', approvedText: preview.text });
  assert.equal(enabled.status, 200);
  const deployment = await readJson<{ id: string; status: string; fields: Record<string, string> }>(
    enabled,
  );
  assert.equal(deployment.status, 'active');
  assert.equal(deployment.fields.variant, 'detailed');

  const lead = await h.lead({
    solutionId: 'sol-vera',
    ownerId: owner.user.id,
    contact: 'kate@example.com',
  });
  const deliveries = await readJson<{ deliveries: Record<string, { state: string }[]> }>(
    await call(server, owner, 'GET', `/deliveries?leadIds=${lead.id}`),
  );
  assert.equal(deliveries.deliveries[lead.id]?.[0]?.state, 'sent');

  assert.equal(
    (
      await call(server, owner, 'POST', '/templates/sol-2/lead_to_gmail_confirmation/preview', {
        fields,
      })
    ).status,
    404,
  );
  assert.equal(
    (await call(server, owner, 'POST', '/templates/sol-vera/lead_to_google_calendar/preview', {}))
      .status,
    404,
  );
});
