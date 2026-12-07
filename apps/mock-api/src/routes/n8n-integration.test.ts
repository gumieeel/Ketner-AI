import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountTiers, type AccountTier } from '../billing/account-tiers.js';
import { setTierEnforcedForTests } from '../billing/tier-usage.js';
import { createIntegrationConnectionStore } from '../n8n/connection-store.js';
import { createNotionConnections } from '../n8n/notion-connections.js';
import { createNotionStateStore } from '../n8n/notion-state-store.js';
import { memoryPurgeQueue } from '../n8n/purge.js';
import {
  N8N_TEMPLATES_ENABLED,
  n8nTemplatesEnabledFor,
  setN8nSchemaReadyForTests,
  setN8nTemplatesForTests,
  setN8nTemplatesPilotForTests,
} from '../n8n/switch.js';
import { DocStore } from '../store/doc-store.js';
import { FAKE_NOTION_SETTINGS, createFakeN8n, createFakeNotion } from '../testing/fake-notion.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';

/**
 * Подключение Notion для шаблонов n8n (шаг 5a). Тесты ниже выключают переключатель и проверяют
 * пилот и прочие условия: миграция 0018, настройки Notion и n8n. Что в коде раздел открыт всем —
 * отдельный тест.
 */

setTierEnforcedForTests(false);
setN8nTemplatesForTests(false);
setN8nSchemaReadyForTests(true);

interface Card {
  available: boolean;
  connected: boolean;
  status: string | null;
  workspace: string | null;
  lastErrorCode: string | null;
  connectedAt: string | null;
  tier: null | { active: boolean; servicesUsed: number; servicesLimit: number };
}

async function setup(
  t: test.TestContext,
  options: {
    settings?: boolean;
    n8n?: boolean;
    durable?: boolean;
    otherServices?: number;
    tiers?: AccountTiers;
  } = {},
) {
  const notion = createFakeNotion();
  const n8n = createFakeN8n();
  const store = createIntegrationConnectionStore({ secret: 'route-test-secret-0123456789abcdef' });
  if (options.durable !== false) {
    store.setDbDriver({ upsert: async () => {}, remove: async () => {} });
  }
  const states = createNotionStateStore(new DocStore('notion_oauth_route_test'));
  const purge = memoryPurgeQueue();
  const settings = () => (options.settings === false ? null : FAKE_NOTION_SETTINGS);
  const connections = createNotionConnections({
    store,
    n8n: () => n8n.adapter,
    settings,
    purge: () => purge,
    fetchImpl: notion.fetchImpl,
    log: () => {},
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  const server = await startTestServer(
    {},
    {
      n8nConnections: {
        store,
        states,
        connections,
        settings,
        n8nConfigured: () => options.n8n !== false,
        fetchImpl: notion.fetchImpl,
      },
      ...(options.tiers ? { accountTiers: options.tiers } : {}),
      otherExternalServices: () => options.otherServices ?? 0,
    },
  );
  t.after(async () => {
    console.warn = originalWarn;
    setN8nTemplatesPilotForTests(null);
    await server.close();
  });
  return { server, notion, n8n, store, states, purge };
}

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
const pilots: string[] = [];

function call(
  server: TestServer,
  session: AuthSession | null,
  method: string,
  path: string,
  body?: unknown,
) {
  return fetch(`${server.baseUrl}/api/integrations/notion${path}`, {
    method,
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function startAndCallback(server: TestServer, session: AuthSession, code = 'code-1') {
  const start = await call(server, session, 'POST', '/start', {
    returnTo: 'http://localhost:5173/solutions/s1?tab=leads',
  });
  assert.equal(start.status, 200);
  const { url } = await readJson<{ url: string }>(start);
  const authorize = new URL(url);
  assert.equal(authorize.origin + authorize.pathname, 'https://api.notion.com/v1/oauth/authorize');
  const state = authorize.searchParams.get('state')!;
  const callback = await fetch(
    `${server.baseUrl}/api/integrations/notion/callback?code=${code}&state=${encodeURIComponent(state)}`,
    { redirect: 'manual' },
  );
  assert.equal(callback.status, 302);
  const location = new URL(callback.headers.get('location')!);
  assert.equal(location.origin + location.pathname, 'http://localhost:5173/solutions/s1');
  assert.equal(location.search, '?tab=leads');
  const fragment = new URLSearchParams(location.hash.slice(1));
  assert.equal(fragment.get('notion_code'), code);
  assert.equal(fragment.get('notion_state'), state);
  return { state, code };
}

test('закрыто: не аккаунт пилота, нет 0018, настроек Notion, n8n или базы — 503', async (t) => {
  for (const variant of [
    { name: 'не пилот', pilot: false },
    { name: 'нет 0018', schema: false },
    { name: 'нет настроек Notion', settings: false },
    { name: 'нет n8n', n8n: false },
    { name: 'нет базы', durable: false },
  ] as const) {
    await t.test(variant.name, async (tt) => {
      const { server } = await setup(tt, variant);
      if ('schema' in variant) setN8nSchemaReadyForTests(false);
      tt.after(() => setN8nSchemaReadyForTests(true));
      const owner = await signup(server, 'owner', !('pilot' in variant));
      for (const [method, path] of [
        ['GET', ''],
        ['POST', '/start'],
        ['POST', '/confirm'],
        ['DELETE', '/connection'],
      ] as const) {
        const response = await call(server, owner, method, path, method === 'GET' ? undefined : {});
        assert.equal(response.status, 503, `${variant.name}: ${method} ${path}`);
        const body = await readJson<{ error: { code: string } }>(response);
        assert.equal(body.error.code, 'feature_unavailable');
      }
    });
  }
});

test('в коде раздел открыт всем: аккаунт не из пилота проходит без подмены переключателя', async (t) => {
  const { server } = await setup(t);
  setN8nTemplatesForTests(null);
  t.after(() => setN8nTemplatesForTests(false));
  assert.equal(N8N_TEMPLATES_ENABLED, true);
  const owner = await signup(server, 'owner', false);
  assert.equal((await call(server, owner, 'GET', '')).status, 200);
  assert.equal(n8nTemplatesEnabledFor('someone-else'), true);
});

test('переключатель включён: открыто и не пилоту', async (t) => {
  const { server } = await setup(t);
  setN8nTemplatesForTests(true);
  t.after(() => setN8nTemplatesForTests(false));
  const owner = await signup(server, 'owner', false);
  assert.equal((await call(server, owner, 'GET', '')).status, 200);
});

test('подключение: start → callback → confirm; в ответах нет токенов и id n8n', async (t) => {
  const { server, n8n, store } = await setup(t);
  const owner = await signup(server, 'owner');

  const before = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.deepEqual(before, {
    available: true,
    connected: false,
    status: null,
    workspace: null,
    lastErrorCode: null,
    connectedAt: null,
    tier: null,
  });
  // Без входа аккаунта пилота нет: раздел закрыт до проверки входа (как у Google).
  assert.equal((await call(server, null, 'GET', '')).status, 503);

  const { state, code } = await startAndCallback(server, owner);
  const confirmed = await call(server, owner, 'POST', '/confirm', { code, state });
  assert.equal(confirmed.status, 200);
  const text = await confirmed.text();
  assert.ok(!text.includes('ntn_'), 'токены не уходят на сайт');
  assert.ok(!text.includes('cred'), 'id объектов n8n не уходят на сайт');
  const card = JSON.parse(text) as Card;
  assert.equal(card.connected, true);
  assert.equal(card.status, 'connected');
  assert.equal(card.workspace, 'Студия');

  const connection = store.activeOf(owner.user.id, 'notion')!;
  assert.deepEqual(n8n.credentials.get(connection.n8nCredentialId!)!.data, {
    apiKey: 'ntn_access_00000001',
  });
  const after = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(after.workspace, 'Студия');
});

test('state одноразовый и только для своего аккаунта', async (t) => {
  const { server } = await setup(t);
  const owner = await signup(server, 'owner');
  const other = await signup(server, 'other');
  const { state, code } = await startAndCallback(server, owner);

  const foreign = await call(server, other, 'POST', '/confirm', { code, state });
  assert.equal(foreign.status, 400);
  assert.equal(
    (await readJson<{ error: { code: string } }>(foreign)).error.code,
    'notion_state_invalid',
  );

  assert.equal((await call(server, owner, 'POST', '/confirm', { code, state })).status, 200);
  const again = await call(server, owner, 'POST', '/confirm', { code, state });
  assert.equal(again.status, 400);

  const broken = await call(server, owner, 'POST', '/confirm', { code });
  assert.equal(broken.status, 400);
});

test('колбэк: отказ в Notion и подменённый state', async (t) => {
  const { server } = await setup(t);
  const owner = await signup(server, 'owner');
  const start = await readJson<{ url: string }>(
    await call(server, owner, 'POST', '/start', { returnTo: 'http://localhost:5173/x' }),
  );
  const state = new URL(start.url).searchParams.get('state')!;
  const denied = await fetch(
    `${server.baseUrl}/api/integrations/notion/callback?error=access_denied&state=${encodeURIComponent(state)}`,
    { redirect: 'manual' },
  );
  assert.equal(new URL(denied.headers.get('location')!).hash, '#notion_error=denied');
  const forged = await fetch(
    `${server.baseUrl}/api/integrations/notion/callback?code=c&state=${encodeURIComponent(`${state}x`)}`,
    { redirect: 'manual' },
  );
  // Подменённый state — не аккаунт пилота: раздел закрыт.
  assert.equal(forged.status, 503);
});

test('другое рабочее пространство: 409, прежнее подключение остаётся', async (t) => {
  const { server, notion } = await setup(t);
  const owner = await signup(server, 'owner');
  const first = await startAndCallback(server, owner);
  await call(server, owner, 'POST', '/confirm', first);
  notion.grant.workspaceId = 'ws-2';
  const second = await startAndCallback(server, owner, 'code-2');
  const refused = await call(server, owner, 'POST', '/confirm', second);
  assert.equal(refused.status, 409);
  const body = await readJson<{ error: { code: string; message: string } }>(refused);
  assert.equal(body.error.code, 'notion_other_workspace');
  assert.match(body.error.message, /«Студия»/);
  assert.equal(notion.revoked.length, 1);
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.connected, true);
});

test('n8n недоступен: 502, подключения нет, доступ отозван', async (t) => {
  const { server, notion, n8n } = await setup(t);
  const owner = await signup(server, 'owner');
  n8n.down = 'unavailable';
  const flow = await startAndCallback(server, owner);
  const response = await call(server, owner, 'POST', '/confirm', flow);
  assert.equal(response.status, 502);
  assert.equal(
    (await readJson<{ error: { code: string } }>(response)).error.code,
    'n8n_unavailable',
  );
  assert.deepEqual(notion.revoked, ['ntn_access_00000001']);
  assert.equal((await readJson<Card>(await call(server, owner, 'GET', ''))).connected, false);
});

test('Notion отказал в обмене кода: 400 без текста Notion', async (t) => {
  const { server, notion } = await setup(t);
  const owner = await signup(server, 'owner');
  const flow = await startAndCallback(server, owner);
  notion.failNext = 'invalid_grant';
  const response = await call(server, owner, 'POST', '/confirm', flow);
  assert.equal(response.status, 400);
  assert.equal(
    (await readJson<{ error: { code: string } }>(response)).error.code,
    'notion_invalid_grant',
  );
});

test('отключение: учётные данные удалены, доступ отозван, карточка пустая', async (t) => {
  const { server, notion, n8n } = await setup(t);
  const owner = await signup(server, 'owner');
  await call(server, owner, 'POST', '/confirm', await startAndCallback(server, owner));
  const response = await call(server, owner, 'DELETE', '/connection');
  assert.equal(response.status, 200);
  const card = await readJson<Card>(response);
  assert.equal(card.connected, false);
  assert.equal(card.status, 'disconnected');
  assert.equal(n8n.credentials.size, 0);
  assert.deepEqual(notion.revoked, ['ntn_access_00000001']);
  // Повторное отключение — без ошибок.
  assert.equal((await call(server, owner, 'DELETE', '/connection')).status, 200);
});

test('раздел выключен, Notion ещё подключён: карточка и «Отключить Notion» работают, остальное — 503', async (t) => {
  const { server, notion, n8n, store } = await setup(t);
  const owner = await signup(server, 'switched-off');
  const stranger = await signup(server, 'stranger');
  await call(server, owner, 'POST', '/confirm', await startAndCallback(server, owner));
  const connection = store.activeOf(owner.user.id, 'notion')!;

  setN8nTemplatesPilotForTests([]);
  const card = await call(server, owner, 'GET', '');
  assert.equal(card.status, 200);
  const shown = await readJson<Card>(card);
  assert.equal(shown.available, false, 'карточка знает, что раздел выключен');
  assert.equal(shown.status, 'connected');
  assert.equal(shown.tier, null);

  // Подключить заново, выбрать базу, включить шаблон, дописать — нельзя; чужой аккаунт — 503.
  for (const [method, path] of [
    ['POST', '/start'],
    ['GET', '/databases'],
    ['GET', '/templates'],
    ['PUT', '/templates/s1/lead_to_notion'],
    ['POST', '/backfill'],
  ] as const) {
    const refused = await call(server, owner, method, path, method === 'GET' ? undefined : {});
    assert.equal(refused.status, 503, `${method} ${path}`);
  }
  assert.equal((await call(server, stranger, 'GET', '')).status, 503);
  assert.equal((await call(server, stranger, 'DELETE', '/connection')).status, 503);
  assert.equal(store.activeOf(owner.user.id, 'notion')?.id, connection.id);

  const off = await call(server, owner, 'DELETE', '/connection');
  assert.equal(off.status, 200);
  const after = await readJson<Card>(off);
  assert.equal(after.status, 'disconnected');
  assert.equal(after.available, false);
  assert.equal(n8n.credentials.size, 0, 'учётные данные в n8n удалены');
  assert.deepEqual(notion.revoked, ['ntn_access_00000001']);
  assert.equal(store.tokensOf(connection.id), undefined, 'токен стёрт');

  // Подключения больше нет — карточка снова закрыта.
  assert.equal((await call(server, owner, 'GET', '')).status, 503);
  assert.equal((await call(server, owner, 'DELETE', '/connection')).status, 503);
});

test('срочное выключение (нет NOTION_CLIENT_SECRET): отключить можно, отзыв у Notion не подтверждён', async (t) => {
  const options: { settings?: boolean } = {};
  const { server, notion, n8n, store } = await setup(t, options);
  const owner = await signup(server, 'emergency');
  await call(server, owner, 'POST', '/confirm', await startAndCallback(server, owner));
  const connection = store.activeOf(owner.user.id, 'notion')!;

  options.settings = false;
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.available, false);
  const off = await call(server, owner, 'DELETE', '/connection');
  assert.equal(off.status, 200);
  assert.equal((await readJson<Card>(off)).status, 'disconnected');
  assert.equal(n8n.credentials.size, 0);
  assert.equal(store.tokensOf(connection.id), undefined);
  assert.deepEqual(notion.revoked, [], 'без секрета приложения отзыв невозможен');
});

test('тариф: Notion занимает место внешнего сервиса вместе с Google', async (t) => {
  setTierEnforcedForTests(true);
  t.after(() => setTierEnforcedForTests(false));
  const tiers = new AccountTiers(new DocStore<AccountTier>('account_tiers_notion_test'));
  const { server } = await setup(t, { tiers, otherServices: 1 });
  const owner = await signup(server, 'owner');

  const noTier = await call(server, owner, 'POST', '/start', {});
  assert.equal(noTier.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(noTier)).error.code, 'tier_required');

  // Start — один внешний сервис, и он занят (Google).
  await tiers.set(owner.user.id, 'start', 'admin');
  const full = await call(server, owner, 'POST', '/start', {});
  assert.equal(full.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(full)).error.code, 'service_limit');

  await tiers.set(owner.user.id, 'growth', 'admin');
  const flow = await startAndCallback(server, owner);
  assert.equal((await call(server, owner, 'POST', '/confirm', flow)).status, 200);
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.tier?.servicesUsed, 2);

  // Тариф понизили: повторное согласие того же Notion места не требует.
  await tiers.set(owner.user.id, 'start', 'admin');
  const again = await startAndCallback(server, owner, 'code-2');
  assert.equal((await call(server, owner, 'POST', '/confirm', again)).status, 200);
});
