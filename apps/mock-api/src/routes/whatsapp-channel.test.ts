import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { defaultConfig } from '../builder/service.js';
import type { Solution } from '../builder/types.js';
import { getDiscoveryStores } from '../discovery/runtime.js';
import { fakeWhatsAppApi } from '../testing/fake-whatsapp-api.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';
import {
  setWhatsAppChannelForTests,
  setWhatsAppChannelPilotForTests,
} from '../whatsapp-channel/switch.js';

/**
 * Канал WhatsApp в кабинете и вебхук Meta (docs/WHATSAPP_CHANNEL.md, разделы 2, 3, 12): пилот и
 * переменные окружения, подтверждение адреса, подключение номера пилота, один номер — один агент,
 * отключение, подпись вебхука. Токен и секреты не появляются ни в ответах, ни в логе.
 */

const ENV = {
  WHATSAPP_ACCESS_TOKEN: 'EAAroutetoken',
  WHATSAPP_APP_SECRET: 'route-app-secret',
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: 'route-verify-token',
  WHATSAPP_PILOT_PHONE_NUMBER_ID: '106540352242922',
  WHATSAPP_BUSINESS_ACCOUNT_ID: '102290129340398',
};

async function setup(t: test.TestContext, env: Partial<typeof ENV> = ENV) {
  const saved = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
  for (const key of Object.keys(ENV)) delete process.env[key];
  Object.assign(process.env, env);
  const api = fakeWhatsAppApi({
    accessToken: ENV.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: ENV.WHATSAPP_PILOT_PHONE_NUMBER_ID,
    wabaId: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID,
    displayPhone: '+1 555-010-0000',
  });
  const logs: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  const server = await startTestServer({}, { whatsappChannelFetch: api.fetchImpl });
  t.after(async () => {
    console.warn = originalWarn;
    setWhatsAppChannelForTests(null);
    setWhatsAppChannelPilotForTests(null);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await server.close();
  });
  return { server, api, logs };
}

async function signup(server: TestServer, name: string): Promise<AuthSession> {
  return readJson<AuthSession>(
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
}

async function createSolution(owner: AuthSession) {
  const id = `sol-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  await getDiscoveryStores()!.builder.createSolution(
    {
      id,
      ownerId: owner.user.id,
      type: 'customer_bot',
      template: 'customer_bot',
      bot: {
        slug: `lisa-${id}`,
        greeting: 'Здравствуйте!',
        quickReplies: [],
        dailyCapCredits: 1000,
        corrections: [],
      },
      status: 'active',
      name: 'Лиса',
      currentVersion: 1,
      activeVersion: 1,
      source: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
    } as Solution,
    { solutionId: id, number: 1, config: defaultConfig('Лиса', 'ru'), createdAt: now },
    [],
  );
  return id;
}

function call(server: TestServer, session: AuthSession, method: string, solutionId: string) {
  return fetch(`${server.baseUrl}/api/solutions/${solutionId}/channels/whatsapp`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: method === 'POST' ? '{}' : undefined,
  });
}

type Card = {
  status: string;
  available: boolean;
  channel: null | { displayPhone: string; link: string | null; verifiedName: string | null };
};
type Refusal = { error: { code: string } };

const webhook = (server: TestServer, query: string) =>
  fetch(`${server.baseUrl}/api/whatsapp/webhook?${query}`);

function signedPost(server: TestServer, body: unknown, secret = ENV.WHATSAPP_APP_SECRET) {
  const raw = JSON.stringify(body);
  return fetch(`${server.baseUrl}/api/whatsapp/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
    },
    body: raw,
  });
}

test('подтверждение адреса вебхука: верный verify token — challenge, иначе 403', async (t) => {
  const { server } = await setup(t, {
    WHATSAPP_WEBHOOK_VERIFY_TOKEN: ENV.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
  });
  const ok = await webhook(
    server,
    `hub.mode=subscribe&hub.verify_token=${ENV.WHATSAPP_WEBHOOK_VERIFY_TOKEN}&hub.challenge=1158201444`,
  );
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '1158201444');
  for (const query of [
    'hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1',
    'hub.mode=unsubscribe&hub.verify_token=route-verify-token&hub.challenge=1',
    'hub.mode=subscribe&hub.verify_token=route-verify-token&hub.challenge=<script>',
  ]) {
    assert.equal((await webhook(server, query)).status, 403, query);
  }
});

test('без переменных окружения: кабинет 503 даже пилоту, вебхук — 200 без действий', async (t) => {
  const { server, api } = await setup(t, {});
  const owner = await signup(server, 'no-env');
  setWhatsAppChannelPilotForTests([owner.user.id]);
  const solutionId = await createSolution(owner);
  for (const method of ['GET', 'POST', 'DELETE']) {
    const response = await call(server, owner, method, solutionId);
    assert.equal(response.status, 503, method);
    assert.equal((await readJson<Refusal>(response)).error.code, 'feature_unavailable');
  }
  const posted = await fetch(`${server.baseUrl}/api/whatsapp/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(posted.status, 200);
  assert.equal(api.authHeaders.length, 0, 'Meta не вызывалась');
});

test('пилот: подключение номера, один номер — один агент, не пилот — 503, отключение', async (t) => {
  const { server, api, logs } = await setup(t);
  const owner = await signup(server, 'pilot');
  const stranger = await signup(server, 'stranger');
  setWhatsAppChannelPilotForTests([owner.user.id]);
  const solutionId = await createSolution(owner);
  const second = await createSolution(owner);

  const empty = await readJson<Card>(await call(server, owner, 'GET', solutionId));
  assert.deepEqual(empty, { status: 'disconnected', available: true, channel: null });

  const created = await call(server, owner, 'POST', solutionId);
  assert.equal(created.status, 201);
  const card = await readJson<Card>(created);
  assert.equal(card.status, 'connected');
  assert.equal(card.channel?.displayPhone, '+1 555-010-0000');
  assert.equal(card.channel?.link, 'https://wa.me/15550100000');
  assert.deepEqual(api.subscribed, [ENV.WHATSAPP_BUSINESS_ACCOUNT_ID]);

  const taken = await call(server, owner, 'POST', second);
  assert.equal(taken.status, 409);
  assert.equal((await readJson<Refusal>(taken)).error.code, 'number_taken');

  const strangerSolution = await createSolution(stranger);
  assert.equal((await call(server, stranger, 'POST', strangerSolution)).status, 503);
  // Чужое решение — как будто его нет.
  assert.equal((await call(server, stranger, 'GET', solutionId)).status, 503);

  const removed = await readJson<Card>(await call(server, owner, 'DELETE', solutionId));
  assert.equal(removed.status, 'disconnected');
  // Номер свободен — его можно подключить ко второму агенту.
  assert.equal((await call(server, owner, 'POST', second)).status, 201);

  const text = JSON.stringify({ empty, card, removed, logs });
  for (const secret of Object.values(ENV).slice(0, 3)) assert.ok(!text.includes(secret));
});

test('вебхук: подпись — ответ клиенту уходит; чужая подпись — 401', async (t) => {
  const { server, api } = await setup(t);
  const owner = await signup(server, 'hook');
  setWhatsAppChannelPilotForTests([owner.user.id]);
  const solutionId = await createSolution(owner);
  assert.equal((await call(server, owner, 'POST', solutionId)).status, 201);

  const body = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: ENV.WHATSAPP_BUSINESS_ACCOUNT_ID,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: ENV.WHATSAPP_PILOT_PHONE_NUMBER_ID },
              messages: [
                {
                  from: '77010000000',
                  id: 'wamid.route1',
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: 'новый диалог' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
  assert.equal((await signedPost(server, body, 'wrong-secret')).status, 401);
  assert.equal(api.sent.length, 0);

  const accepted = await signedPost(server, body);
  assert.equal(accepted.status, 200);
  await server.whatsappRuntime()!.idle();
  assert.equal(api.sent.length, 1);
  assert.equal(api.sent[0]!.to, '77010000000');
  assert.match(api.sent[0]!.text, /^Отвечает ИИ-помощник «Лиса»\.\n\nЗдравствуйте!$/);
});

test('Meta не приняла токен при подключении — 502, канала нет, токена в логе нет', async (t) => {
  const { server, logs } = await setup(t, { ...ENV, WHATSAPP_ACCESS_TOKEN: 'EAAexpired' });
  const owner = await signup(server, 'expired');
  setWhatsAppChannelForTests(true);
  const solutionId = await createSolution(owner);
  const response = await call(server, owner, 'POST', solutionId);
  assert.equal(response.status, 502);
  assert.equal((await readJson<Refusal>(response)).error.code, 'token_rejected');
  assert.deepEqual(await readJson<Card>(await call(server, owner, 'GET', solutionId)), {
    status: 'disconnected',
    available: true,
    channel: null,
  });
  assert.ok(logs.some((line) => line.includes('unauthorized')));
  assert.ok(logs.every((line) => !line.includes('EAAexpired')));
});
