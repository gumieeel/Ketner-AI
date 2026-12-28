import assert from 'node:assert/strict';
import test from 'node:test';
import { setTierEnforcedForTests } from '../billing/tier-usage.js';
import { createBitrix24Store } from '../bitrix24/store.js';
import { createIntegrationConnectionStore } from '../n8n/connection-store.js';
import { createAmocrmConnections } from '../n8n/amocrm-connections.js';
import { createNotionConnections } from '../n8n/notion-connections.js';
import { createNotionStateStore } from '../n8n/notion-state-store.js';
import { memoryPurgeQueue } from '../n8n/purge.js';
import {
  AMOCRM_TEMPLATE_ENABLED,
  amocrmTemplateEnabledFor,
  setAmocrmPilotForTests,
} from '../n8n/amocrm-switch.js';
import { setN8nSchemaReadyForTests, setN8nTemplatesForTests } from '../n8n/switch.js';
import { DocStore } from '../store/doc-store.js';
import { FAKE_AMOCRM_SETTINGS, createFakeAmocrm } from '../testing/fake-amocrm.js';
import { FAKE_NOTION_SETTINGS, createFakeN8n, createFakeNotion } from '../testing/fake-notion.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';

/** Подключение amoCRM (шаг C2): пилот, проверка адреса аккаунта, одноразовый state, карточка. */

setTierEnforcedForTests(false);
setN8nTemplatesForTests(true);
setN8nSchemaReadyForTests(true);

interface Card {
  available: boolean;
  connected: boolean;
  status: string | null;
  account: string | null;
}

async function setup(t: test.TestContext, options: { settings?: boolean } = {}) {
  const amocrm = createFakeAmocrm();
  const requests: string[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    requests.push(input instanceof Request ? input.url : input.toString());
    return amocrm.fetchImpl(input, init);
  }) as typeof fetch;
  const n8n = createFakeN8n();
  const store = createIntegrationConnectionStore({ secret: 'route-test-secret-0123456789abcdef' });
  store.setDbDriver({ upsert: async () => {}, remove: async () => {} });
  const states = createNotionStateStore(new DocStore('amocrm_oauth_route_test'));
  const purge = memoryPurgeQueue();
  const settings = () => (options.settings === false ? null : FAKE_AMOCRM_SETTINGS);
  const connections = createAmocrmConnections({
    store,
    n8n: () => n8n.adapter,
    settings,
    purge: () => purge,
    fetchImpl,
    log: () => {},
  });
  const notion = createFakeNotion();
  const notionConnections = createNotionConnections({
    store,
    n8n: () => n8n.adapter,
    settings: () => FAKE_NOTION_SETTINGS,
    purge: () => purge,
    fetchImpl: notion.fetchImpl,
    log: () => {},
  });
  const bitrix24 = createBitrix24Store({ secret: 'route-test-secret-0123456789abcdef' });
  const originalWarn = console.warn;
  console.warn = () => {};
  const server = await startTestServer(
    {},
    {
      n8nConnections: {
        store,
        states: createNotionStateStore(new DocStore('notion_oauth_amocrm_test')),
        connections: notionConnections,
        settings: () => FAKE_NOTION_SETTINGS,
        n8nConfigured: () => true,
        fetchImpl: notion.fetchImpl,
      },
      amocrm: { states, connections, settings, n8nConfigured: () => true, fetchImpl },
      bitrix24: { store: bitrix24, enabledFor: () => true },
    },
  );
  t.after(async () => {
    console.warn = originalWarn;
    setAmocrmPilotForTests(null);
    await server.close();
  });
  return { server, amocrm, requests, store, n8n, bitrix24 };
}

async function signup(server: TestServer, pilot = true): Promise<AuthSession> {
  const session = await readJson<AuthSession>(
    await signupAndVerify(server.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `amo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
        password: 'password123',
        name: 'Владелец',
      }),
    }),
  );
  if (pilot) pilots.push(session.user.id);
  setAmocrmPilotForTests([...pilots]);
  return session;
}
const pilots: string[] = [];

function call(
  server: TestServer,
  session: AuthSession | null,
  method: string,
  path: string,
  body?: unknown,
) {
  return fetch(`${server.baseUrl}/api/integrations/amocrm${path}`, {
    method,
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function startState(server: TestServer, session: AuthSession): Promise<string> {
  const start = await call(server, session, 'POST', '/start', {
    returnTo: 'http://localhost:5173/solutions/s1?tab=leads',
  });
  assert.equal(start.status, 200);
  const { url } = await readJson<{ url: string }>(start);
  return new URL(url).searchParams.get('state')!;
}

function fragment(response: Response): URLSearchParams {
  return new URLSearchParams(new URL(response.headers.get('location')!).hash.slice(1));
}

test('в коде шаблон amoCRM выключен для всех, открыт только пилоту', () => {
  assert.equal(AMOCRM_TEMPLATE_ENABLED, false);
  assert.equal(amocrmTemplateEnabledFor('someone-else'), false);
  assert.equal(amocrmTemplateEnabledFor('c4b78d88-6aee-4183-bd19-33a40e9ffece'), true);
});

test('не пилот или нет AMOCRM_CLIENT_SECRET — 503 на всех адресах', async (t) => {
  const { server } = await setup(t);
  const stranger = await signup(server, false);
  for (const [method, path] of [
    ['GET', ''],
    ['POST', '/start'],
    ['GET', '/pipelines'],
  ] as const) {
    const response = await call(server, stranger, method, path);
    assert.equal(response.status, 503, `${method} ${path}`);
  }

  const off = await setup(t, { settings: false });
  const owner = await signup(off.server);
  assert.equal((await call(off.server, owner, 'GET', '')).status, 503);
});

test('колбэк: чужой адрес аккаунта — отказ во фрагменте, без обращения к нему', async (t) => {
  const { server, requests } = await setup(t);
  const owner = await signup(server);
  const state = await startState(server, owner);
  for (const [referer, platform] of [
    ['evil.com', '1'],
    ['studio.amocrm.ru.evil.com', '1'],
    ['studio.kommo.com', '1'],
  ]) {
    const response = await fetch(
      `${server.baseUrl}/api/integrations/amocrm/callback?code=amo-code&state=${encodeURIComponent(state)}&referer=${referer}&platform=${platform}`,
      { redirect: 'manual' },
    );
    assert.equal(response.status, 302);
    assert.equal(fragment(response).get('amocrm_error'), 'account');
    assert.equal(fragment(response).get('amocrm_code'), null);
  }
  assert.equal(requests.length, 0);
});

test('подключение: колбэк → confirm в той же сессии; state одноразовый; чужой адрес в confirm — без запроса', async (t) => {
  const { server, requests, n8n } = await setup(t);
  const owner = await signup(server);
  const state = await startState(server, owner);
  const callback = await fetch(
    `${server.baseUrl}/api/integrations/amocrm/callback?code=amo-code&state=${encodeURIComponent(state)}&referer=studio.amocrm.ru&platform=1`,
    { redirect: 'manual' },
  );
  const params = fragment(callback);
  assert.equal(params.get('amocrm_account'), 'studio.amocrm.ru');

  const bad = await call(server, owner, 'POST', '/confirm', {
    code: params.get('amocrm_code'),
    state: params.get('amocrm_state'),
    account: 'evil.example.com',
  });
  assert.equal(bad.status, 400);
  assert.equal(requests.length, 0);

  const ok = await call(server, owner, 'POST', '/confirm', {
    code: params.get('amocrm_code'),
    state: params.get('amocrm_state'),
    account: params.get('amocrm_account'),
  });
  assert.equal(ok.status, 200);
  const card = await readJson<Card>(ok);
  assert.equal(card.connected, true);
  assert.equal(card.account, 'Студия');
  assert.ok(!JSON.stringify(card).includes('amo_'));
  assert.equal(n8n.credentials.size, 1);
  assert.ok(requests.every((url) => url.startsWith('https://studio.amocrm.ru/')));

  // Тот же state второй раз не принимается.
  const again = await call(server, owner, 'POST', '/confirm', {
    code: params.get('amocrm_code'),
    state: params.get('amocrm_state'),
    account: params.get('amocrm_account'),
  });
  assert.equal(again.status, 400);

  // Чужая сессия не может обменять код владельца.
  const other = await signup(server);
  const stolen = await startState(server, owner);
  const response = await call(server, other, 'POST', '/confirm', {
    code: 'amo-code',
    state: stolen,
    account: 'studio.amocrm.ru',
  });
  assert.equal(response.status, 400);

  const off = await call(server, owner, 'DELETE', '/connection');
  assert.equal((await readJson<Card>(off)).connected, false);
  assert.equal(n8n.credentials.size, 0);
});

test('хук отключения: всегда 200, без подробностей и без изменений на слово', async (t) => {
  const { server, store } = await setup(t);
  const response = await fetch(
    `${server.baseUrl}/api/integrations/amocrm/uninstalled?account_id=31234567&client_id=x`,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(store.allActive('amocrm').length, 0);
});

test('одна CRM: с подключённым Bitrix24 amoCRM не подключается', async (t) => {
  const { server, bitrix24 } = await setup(t);
  const session = await signup(server);
  await bitrix24.connect(session.user.id, {
    host: 'firma.bitrix24.kz',
    userId: '7',
    code: 'abc123def456ghi7',
  });
  const refused = await call(server, session, 'POST', '/start', {});
  assert.equal(refused.status, 409);
  await bitrix24.disconnect(session.user.id);
  assert.equal((await call(server, session, 'POST', '/start', {})).status, 200);
});
