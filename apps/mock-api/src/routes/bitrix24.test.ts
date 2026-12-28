import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountTiers, type AccountTier } from '../billing/account-tiers.js';
import { setTierEnforcedForTests } from '../billing/tier-usage.js';
import { createBitrix24Store } from '../bitrix24/store.js';
import { createIntegrationConnectionStore } from '../n8n/connection-store.js';
import type { NotionConnections } from '../n8n/notion-connections.js';
import { createNotionStateStore } from '../n8n/notion-state-store.js';
import { DocStore } from '../store/doc-store.js';
import { createFakeBitrix24, FAKE_BITRIX24_LINK } from '../testing/fake-bitrix24.js';
import { readJson, startTestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';
import { CONNECTS_PER_USER } from './bitrix24.js';

/** Подключение Bitrix24 (docs/BITRIX24.md, 1–2 и 5) через настоящее приложение; Bitrix24 — подделка. */

const SECRET = 'bitrix24-routes-test-secret-32-chars';
setTierEnforcedForTests(true);

interface View {
  available: boolean;
  connected: boolean;
  status: string | null;
  portal: string | null;
  tier: { servicesUsed: number; servicesLimit: number };
}
type Refusal = { error: { code: string; message: string } };

async function setup(t: test.TestContext) {
  const fake = createFakeBitrix24();
  const state = { enabled: true, others: 0 };
  const store = createBitrix24Store({ secret: SECRET });
  store.attach([], { upsert: async () => {} });
  const connections = createIntegrationConnectionStore({ secret: SECRET });
  const tiers = new AccountTiers(new DocStore<AccountTier>('account_tiers_bitrix24_test'));
  const server = await startTestServer(
    {},
    {
      accountTiers: tiers,
      otherExternalServices: () => state.others,
      bitrix24: { store, enabledFor: () => state.enabled, fetchImpl: fake.fetchImpl },
      n8nConnections: {
        store: connections,
        states: createNotionStateStore(new DocStore('notion_oauth_bitrix24_test')),
        connections: {} as NotionConnections,
      },
    },
  );
  t.after(() => server.close());
  const signup = async () =>
    readJson<AuthSession>(
      await signupAndVerify(server.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: `bx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
          password: 'password123',
          name: 'Владелец',
        }),
      }),
    );
  const session = await signup();
  await tiers.set(session.user.id, 'start', 'test');
  const call = (method: string, link?: string, as: AuthSession | null = session) =>
    fetch(`${server.baseUrl}/api/integrations/bitrix24`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(as ? { Authorization: `Bearer ${as.token}` } : {}),
      },
      body: link === undefined ? undefined : JSON.stringify({ link }),
    });
  return { fake, state, store, tiers, connections, call, session, signup };
}

const refusal = async (response: Response) => ({
  status: response.status,
  ...(await readJson<Refusal>(response)).error,
});

test('подключение: ссылка проверена, в ответах её нет; чужому не видно; отключение', async (t) => {
  const { fake, store, call, session, signup } = await setup(t);
  assert.equal((await call('GET', undefined, null)).status, 401);
  assert.equal((await readJson<View>(await call('GET'))).connected, false);

  const connected = await call('POST', FAKE_BITRIX24_LINK);
  assert.equal(connected.status, 201);
  const text = await connected.text();
  assert.ok(!text.includes(fake.code!));
  const view = JSON.parse(text) as View;
  assert.equal(view.connected, true);
  assert.equal(view.portal, 'firma.bitrix24.kz');
  assert.deepEqual(await readJson<View>(await call('GET')), view);
  assert.deepEqual(
    fake.requests.map((request) => request.method),
    ['crm.deal.category.list'],
  );

  const stranger = await signup();
  assert.equal((await readJson<View>(await call('GET', undefined, stranger))).connected, false);
  await call('DELETE', undefined, stranger);
  assert.ok(store.webhookOf(session.user.id));

  assert.equal((await readJson<View>(await call('DELETE'))).connected, false);
  assert.equal(store.webhookOf(session.user.id), undefined);
});

test('отказ: причина словами, прежняя ссылка остаётся, секрет не в логах', async (t) => {
  const { fake, store, call, session } = await setup(t);
  const logged: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    const original = console[level];
    console[level] = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    t.after(() => void (console[level] = original));
  }
  for (const [link, code] of [
    ['привет', 'invalid_link'],
    ['https://firma.example.com/rest/7/abc123def456ghi7/', 'not_cloud'],
  ] as const) {
    const answer = await refusal(await call('POST', link));
    assert.deepEqual([answer.status, answer.code], [400, code]);
  }
  assert.equal(fake.requests.length, 0);

  await call('POST', FAKE_BITRIX24_LINK);
  const deleted = await refusal(
    await call('POST', FAKE_BITRIX24_LINK.replace('abc123def456ghi7', 'wrongwrong')),
  );
  assert.deepEqual([deleted.status, deleted.code], [422, 'bitrix24_link_rejected']);
  fake.next = { status: 401, body: { error: 'insufficient_scope' } };
  assert.match((await refusal(await call('POST', FAKE_BITRIX24_LINK))).message, /«CRM»/);
  fake.next = 'lost';
  const down = await refusal(await call('POST', FAKE_BITRIX24_LINK));
  assert.deepEqual([down.status, down.code], [502, 'bitrix24_unavailable']);
  assert.ok(store.webhookOf(session.user.id));
  assert.ok(!/abc123def456ghi7|wrongwrong/.test(logged.join('\n')));
});

test('тариф: Bitrix24 — одно место внешнего сервиса, без тарифа не подключается', async (t) => {
  const { fake, state, tiers, call, session } = await setup(t);
  state.others = 1;
  const full = await refusal(await call('POST', FAKE_BITRIX24_LINK));
  assert.deepEqual([full.status, full.code], [403, 'service_limit']);
  await tiers.remove(session.user.id);
  const none = await refusal(await call('POST', FAKE_BITRIX24_LINK));
  assert.deepEqual([none.status, none.code], [403, 'tier_required']);
  assert.equal(fake.requests.length, 0);

  await tiers.set(session.user.id, 'start', 'test');
  state.others = 0;
  const view = await readJson<View>(await call('POST', FAKE_BITRIX24_LINK));
  assert.deepEqual([view.tier.servicesUsed, view.tier.servicesLimit], [1, 1]);
  // Место уже занято им самим: заменить ссылку можно.
  assert.equal((await call('POST', FAKE_BITRIX24_LINK)).status, 201);
});

test('одна CRM: с подключённой amoCRM — отказ до запроса', async (t) => {
  const { fake, connections, call, session } = await setup(t);
  await connections.create({
    userId: session.user.id,
    provider: 'amocrm',
    accountRef: '31234567',
    accountLabel: 'Студия',
    scopes: 'crm',
    tokens: { accessToken: 'a', refreshToken: 'r' },
    n8nCredentialId: 'cred-1',
  });
  const answer = await refusal(await call('POST', FAKE_BITRIX24_LINK));
  assert.deepEqual([answer.status, answer.code], [409, 'other_crm_connected']);
  assert.equal(fake.requests.length, 0);
});

test('выключено: подключить нельзя, подключённое видно и отключается; попытки ограничены', async (t) => {
  const { fake, state, call } = await setup(t);
  state.enabled = false;
  for (const method of ['GET', 'POST', 'DELETE']) {
    const answer = await refusal(await call(method, method === 'GET' ? undefined : 'x'));
    assert.deepEqual([answer.status, answer.code], [503, 'feature_unavailable'], method);
  }
  state.enabled = true;
  await call('POST', FAKE_BITRIX24_LINK);
  state.enabled = false;
  assert.equal((await call('POST', FAKE_BITRIX24_LINK)).status, 503);
  const view = await readJson<View>(await call('GET'));
  assert.deepEqual([view.available, view.connected], [false, true]);
  assert.equal((await call('DELETE')).status, 200);

  state.enabled = true;
  for (let i = 1; i < CONNECTS_PER_USER; i += 1) await call('POST', FAKE_BITRIX24_LINK);
  const sent = fake.requests.length;
  const limited = await call('POST', FAKE_BITRIX24_LINK);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  assert.equal(fake.requests.length, sent);
});
