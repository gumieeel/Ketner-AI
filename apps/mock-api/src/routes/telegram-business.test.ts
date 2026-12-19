import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../builder/service.js';
import type { Solution } from '../builder/types.js';
import { getDiscoveryStores } from '../discovery/runtime.js';
import { setTelegramBusinessEnabledForTests } from '../telegram/business-observer.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';
import { connectionRef } from './telegram-business.js';

/**
 * Шаг 1c-3 (docs/PRODUCT_V2.md, 1.3): карточка «Мой Telegram» — только своему владельцу, без id
 * подключения Telegram в ответе; агент — только свой; «отвечать / не отвечать в этом чате».
 */

async function setup(t: test.TestContext, enabled = true) {
  setTelegramBusinessEnabledForTests(enabled);
  const server = await startTestServer();
  t.after(async () => {
    setTelegramBusinessEnabledForTests(null);
    await server.close();
  });
  return server;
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

async function createAgent(
  owner: AuthSession,
  name: string,
  type: Solution['type'] = 'customer_bot',
) {
  const id = `sol-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  await getDiscoveryStores()!.builder.createSolution(
    {
      id,
      ownerId: owner.user.id,
      type,
      template: type,
      ...(type === 'customer_bot'
        ? {
            bot: {
              slug: `slug-${id}`,
              greeting: '',
              quickReplies: [],
              dailyCapCredits: 1000,
              corrections: [],
            },
          }
        : {}),
      status: 'active',
      name,
      currentVersion: 1,
      activeVersion: 1,
      source: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
    } as Solution,
    { solutionId: id, number: 1, config: defaultConfig(name, 'ru'), createdAt: now },
    [],
  );
  return id;
}

function call(
  server: TestServer,
  session: AuthSession,
  method: string,
  path: string,
  body?: unknown,
) {
  return fetch(`${server.baseUrl}/api/telegram-business${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface Card {
  available: boolean;
  botUsername: string | null;
  agents: Array<{ id: string; name: string }>;
  connections: Array<{
    ref: string;
    status: string;
    canReply: boolean;
    mode: string;
    agent: { id: string; name: string } | null;
    problem: string | null;
    ignoredChats: Array<{ chatId: number; reason: string; hasConversation: boolean }>;
  }>;
}
type Refusal = { error: { code: string } };

async function connect(owner: AuthSession, agentId: string) {
  const stores = getDiscoveryStores()!;
  // Хранилища в памяти общие для тестов этого файла: у каждого теста своё подключение.
  const CONNECTION = `biz-conn-secret-${Math.random().toString(36).slice(2, 10)}`;
  await stores.businessConnections!.save({
    id: CONNECTION,
    userId: owner.user.id,
    tgUserId: 7001,
    userChatId: 7001,
    canReply: true,
    canReadMessages: false,
    isEnabled: true,
  });
  await stores.businessConnections!.setSolution(owner.user.id, CONNECTION, agentId);
  return { ref: connectionRef(CONNECTION), CONNECTION };
}

test('выключатель выключен — 503; без входа — 401', async (t) => {
  const server = await setup(t, false);
  const owner = await signup(server, 'tgb-off');
  const response = await call(server, owner, 'GET', '');
  assert.equal(response.status, 503);
  assert.equal((await readJson<Refusal>(response)).error.code, 'feature_unavailable');
  setTelegramBusinessEnabledForTests(true);
  assert.equal((await fetch(`${server.baseUrl}/api/telegram-business`)).status, 401);
});

test('карточка: подключение владельца, агент, исключённые чаты; id Telegram не уходит наружу', async (t) => {
  const server = await setup(t);
  const owner = await signup(server, 'tgb-owner');
  const stranger = await signup(server, 'tgb-stranger');
  const agent = await createAgent(owner, 'Салон «Лотос»');
  await createAgent(owner, 'Не для клиентов', 'automation' as Solution['type']);
  const { ref, CONNECTION } = await connect(owner, agent);
  const chats = getDiscoveryStores()!.businessChats!;
  await chats.ignore(CONNECTION, 501, 'personal', '2026-12-19T09:00:00.000Z');
  await chats.ignore(CONNECTION, 502, 'owner', '2026-12-19T10:00:00.000Z');

  const response = await call(server, owner, 'GET', '');
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes(CONNECTION), 'id подключения Telegram не в ответе');
  const card = JSON.parse(text) as Card;
  assert.equal(card.available, true);
  assert.deepEqual(card.agents, [{ id: agent, name: 'Салон «Лотос»' }]);
  assert.equal(card.connections.length, 1);
  const [connection] = card.connections;
  assert.equal(connection!.ref, ref);
  assert.equal(connection!.mode, 'draft');
  assert.deepEqual(connection!.agent, { id: agent, name: 'Салон «Лотос»' });
  assert.equal(connection!.problem, null);
  assert.deepEqual(
    connection!.ignoredChats.map((chat) => [chat.chatId, chat.reason, chat.hasConversation]),
    [
      [502, 'owner', false],
      [501, 'personal', false],
    ],
  );

  // Чужой видит пустую карточку и не может ничего поменять.
  const other = await readJson<Card>(await call(server, stranger, 'GET', ''));
  assert.deepEqual(other.connections, []);
  assert.equal((await call(server, stranger, 'PATCH', `/${ref}`, { mode: 'off' })).status, 404);
  assert.equal((await call(server, stranger, 'DELETE', `/${ref}/ignored/501`)).status, 404);
});

test('агент и режим: только свой агент для клиентов; «Сам» пока нельзя', async (t) => {
  const server = await setup(t);
  const owner = await signup(server, 'tgb-patch');
  const stranger = await signup(server, 'tgb-patch-x');
  const first = await createAgent(owner, 'Первый');
  const second = await createAgent(owner, 'Второй');
  const foreign = await createAgent(stranger, 'Чужой');
  const { ref } = await connect(owner, first);

  const off = await call(server, owner, 'PATCH', `/${ref}`, { mode: 'off' });
  assert.equal(off.status, 200);
  assert.equal((await readJson<{ mode: string }>(off)).mode, 'off');
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.connections[0]!.problem, 'off');

  assert.equal((await call(server, owner, 'PATCH', `/${ref}`, { mode: 'auto' })).status, 400);
  assert.equal((await call(server, owner, 'PATCH', `/${ref}`, {})).status, 400);
  assert.equal(
    (await call(server, owner, 'PATCH', `/${ref}`, { solutionId: foreign })).status,
    404,
    'чужой агент',
  );
  assert.equal((await call(server, owner, 'PATCH', '/000000000000', { mode: 'off' })).status, 404);

  const moved = await call(server, owner, 'PATCH', `/${ref}`, {
    solutionId: second,
    mode: 'draft',
  });
  assert.equal(moved.status, 200);
  assert.deepEqual(await readJson(moved), { ref, mode: 'draft', solutionId: second });
  const none = await call(server, owner, 'PATCH', `/${ref}`, { solutionId: null });
  assert.equal(none.status, 200);
  const after = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(after.connections[0]!.agent, null);
  assert.equal(after.connections[0]!.problem, 'no_agent');
});

test('«отвечать в этом чате» — агент берётся за чат; «не отвечать» из разговора — чат исключён', async (t) => {
  const server = await setup(t);
  const owner = await signup(server, 'tgb-chats');
  const stranger = await signup(server, 'tgb-chats-x');
  const agent = await createAgent(owner, 'Агент');
  const { ref, CONNECTION } = await connect(owner, agent);
  const chats = getDiscoveryStores()!.businessChats!;
  await chats.ignore(CONNECTION, 601, 'personal', '2026-12-19T09:00:00.000Z');

  assert.equal((await call(server, owner, 'DELETE', `/${ref}/ignored/abc`)).status, 400);
  assert.equal((await call(server, owner, 'DELETE', `/${ref}/ignored/601`)).status, 200);
  const allowed = await chats.get(CONNECTION, 601);
  assert.equal(allowed?.ignoredAt, null);
  // Разговор заведён сразу: следующее сообщение не пройдёт проверку «личное» заново.
  assert.ok(allowed?.conversationId);
  const conversation = await getDiscoveryStores()!.builder.getConversation(
    agent,
    allowed!.conversationId!,
  );
  assert.equal(conversation?.visitorId, 'tgb:601');
  assert.equal((await call(server, owner, 'DELETE', `/${ref}/ignored/601`)).status, 404);

  const path = `/conversations/${allowed!.conversationId}/ignore`;
  assert.equal((await call(server, stranger, 'POST', path)).status, 404, 'чужой разговор');
  assert.equal(
    (await call(server, owner, 'POST', '/conversations/conv-missing/ignore')).status,
    404,
  );
  assert.equal((await call(server, owner, 'POST', path)).status, 200);
  const ignored = await chats.get(CONNECTION, 601);
  assert.equal(ignored?.ignoreReason, 'owner');
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.deepEqual(card.connections[0]!.ignoredChats, [
    {
      chatId: 601,
      reason: 'owner',
      ignoredAt: ignored!.ignoredAt,
      hasConversation: true,
    },
  ]);
});
