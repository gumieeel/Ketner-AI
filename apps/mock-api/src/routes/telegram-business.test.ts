import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../builder/service.js';
import type { Solution } from '../builder/types.js';
import { getDiscoveryStores } from '../discovery/runtime.js';
import {
  setTelegramBusinessAutoForTests,
  setTelegramBusinessEnabledForTests,
  setTelegramBusinessFollowupsForTests,
} from '../telegram/business-observer.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';
import { AUTO_AFTER_APPROVED, connectionRef } from './telegram-business.js';

/**
 * Шаг 1c-3 (docs/PRODUCT_V2.md, 1.3): карточка «Мой Telegram» — только своему владельцу, без id
 * подключения Telegram в ответе; агент — только свой; «отвечать / не отвечать в этом чате».
 */

async function setup(t: test.TestContext, enabled = true) {
  setTelegramBusinessEnabledForTests(enabled);
  const server = await startTestServer();
  t.after(async () => {
    setTelegramBusinessEnabledForTests(null);
    setTelegramBusinessAutoForTests(null);
    setTelegramBusinessFollowupsForTests(null);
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
    auto: { blocked: string | null; approvedDrafts: number; needed: number };
    followups: { available: boolean; enabled: boolean };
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

test('агент и режим: только свой агент для клиентов', async (t) => {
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

  assert.equal((await call(server, owner, 'PATCH', `/${ref}`, { mode: 'sam' })).status, 400);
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

test('1d «Сам»: выключатель, агент, Ketner видел владельца; меньше 20 черновиков — только с подтверждением', async (t) => {
  const server = await setup(t);
  const owner = await signup(server, 'tgb-auto');
  const agent = await createAgent(owner, 'Агент');
  const { ref, CONNECTION } = await connect(owner, agent);
  const refusal = async (body: unknown) => {
    const response = await call(server, owner, 'PATCH', `/${ref}`, body);
    assert.equal(response.status, 409);
    return (await readJson<{ error: { code: string; details?: Record<string, number> } }>(response))
      .error;
  };
  const autoOf = async () =>
    (await readJson<Card>(await call(server, owner, 'GET', ''))).connections[0]!.auto;

  // Выключатель `TELEGRAM_BUSINESS_AUTO` выключен (по умолчанию).
  assert.deepEqual(await autoOf(), {
    blocked: 'switched_off',
    approvedDrafts: 0,
    needed: AUTO_AFTER_APPROVED,
  });
  assert.equal((await refusal({ mode: 'auto', confirm: true })).code, 'auto_switched_off');

  setTelegramBusinessAutoForTests(true);
  // Ketner ещё не видел, как владелец пишет клиентам сам: пауза не сработает — нельзя.
  assert.equal((await autoOf()).blocked, 'owner_unseen');
  assert.equal((await refusal({ mode: 'auto', confirm: true })).code, 'auto_owner_unseen');
  await getDiscoveryStores()!.businessChats!.noteOwnerOutbound(
    CONNECTION,
    701,
    new Date().toISOString(),
  );
  assert.equal((await autoOf()).blocked, null);

  // Черновиков без правок меньше 20 — нужно подтверждение предупреждения.
  const unconfirmed = await refusal({ mode: 'auto' });
  assert.equal(unconfirmed.code, 'auto_needs_confirm');
  assert.deepEqual(unconfirmed.details, { approvedDrafts: 0, needed: AUTO_AFTER_APPROVED });
  const on = await call(server, owner, 'PATCH', `/${ref}`, { mode: 'auto', confirm: true });
  assert.equal(on.status, 200);
  assert.equal((await readJson<{ mode: string }>(on)).mode, 'auto');
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.connections[0]!.mode, 'auto');
  assert.equal(card.connections[0]!.problem, null);

  // 20 черновиков в личных чатах ушли без правок — подтверждение не нужно.
  assert.equal((await call(server, owner, 'PATCH', `/${ref}`, { mode: 'draft' })).status, 200);
  const builder = getDiscoveryStores()!.builder;
  const now = new Date().toISOString();
  const conversation = { id: `conv-${Math.random().toString(36).slice(2, 10)}` };
  await builder.createConversation({
    id: conversation.id,
    solutionId: agent,
    ownerId: owner.user.id,
    visitorId: 'tgb:701',
    messageCount: 0,
    createdAt: now,
    updatedAt: now,
  });
  for (let i = 0; i < AUTO_AFTER_APPROVED; i++) {
    const id = `dr${String(i).padStart(2, '0')}${'a'.repeat(22)}`;
    await builder.createDraft({
      id,
      ownerId: owner.user.id,
      solutionId: agent,
      conversationId: conversation.id,
      questionMessageId: `q-${i}`,
      content: 'Ответ',
      offerContact: false,
      status: 'pending',
      decideUntil: new Date(Date.now() + 3_600_000).toISOString(),
      decidedAt: null,
      sentMessageId: null,
      ownerChat: null,
      editPromptMessageId: null,
      createdAt: now,
      updatedAt: now,
    });
    const decided = await builder.decideDraft(owner.user.id, id, 'sent', {
      id: `m-${i}-${conversation.id}`,
      conversationId: conversation.id,
      solutionId: agent,
      ownerId: owner.user.id,
      role: 'assistant',
      content: 'Ответ',
      model: null,
      offerContact: false,
      reviewed: 'sent',
      creditsUsd: 0,
      status: 'complete',
      createdAt: now,
    });
    assert.equal(decided.ok, true);
  }
  assert.equal((await autoOf()).approvedDrafts, AUTO_AFTER_APPROVED);
  assert.equal((await call(server, owner, 'PATCH', `/${ref}`, { mode: 'auto' })).status, 200);

  // Смена агента выключает «Сам»: нового агента владелец ещё не проверял. Отказ ничего не меняет.
  const second = await createAgent(owner, 'Второй');
  assert.equal((await refusal({ mode: 'auto', solutionId: second })).code, 'auto_needs_confirm');
  const kept = (await readJson<Card>(await call(server, owner, 'GET', ''))).connections[0]!;
  assert.equal(kept.agent?.id, agent);
  assert.equal(kept.mode, 'auto');
  const same = await call(server, owner, 'PATCH', `/${ref}`, { solutionId: agent });
  assert.equal((await readJson<{ mode: string }>(same)).mode, 'auto', 'тот же агент');
  const switched = await call(server, owner, 'PATCH', `/${ref}`, { solutionId: second });
  assert.equal((await readJson<{ mode: string }>(switched)).mode, 'draft');

  // Без агента «Сам» не включить.
  assert.equal((await call(server, owner, 'PATCH', `/${ref}`, { solutionId: null })).status, 200);
  assert.equal((await refusal({ mode: 'auto', confirm: true })).code, 'auto_no_agent');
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

test('напоминания: настройка агента, карточка во «Входящих», решения — только владельцу', async (t) => {
  const server = await setup(t);
  const owner = await signup(server, 'tgb-followups');
  const stranger = await signup(server, 'tgb-followups-other');
  const agent = await createAgent(owner, 'Салон');
  const { ref, CONNECTION } = await connect(owner, agent);
  const stores = getDiscoveryStores()!;
  const solutions = (session: AuthSession, method: string, path: string, body?: unknown) =>
    fetch(`${server.baseUrl}/api/solutions${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const followups = async () =>
    (await readJson<Card>(await call(server, owner, 'GET', ''))).connections.find(
      (item) => item.ref === ref,
    )!.followups;
  const inbox = async (session: AuthSession) =>
    (
      await readJson<{ items: Array<{ kind: string; id: string }> }>(
        await solutions(session, 'GET', '/inbox'),
      )
    ).items.map((item) => `${item.kind}:${item.id}`);

  assert.deepEqual(await followups(), { available: false, enabled: false });
  setTelegramBusinessFollowupsForTests(true);
  const on = await solutions(owner, 'PUT', `/${agent}/bot`, { followups: { enabled: true } });
  assert.equal(on.status, 200);
  assert.deepEqual(await followups(), { available: true, enabled: true });

  // Готовый текст: шаг владельца (бот сам его не отправляет).
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const conversationId = `conv-${Math.random().toString(36).slice(2, 10)}`;
  await stores.builder.createConversation({
    id: conversationId,
    solutionId: agent,
    ownerId: owner.user.id,
    visitorId: 'tgb:777',
    messageCount: 0,
    createdAt: iso(-1),
    updatedAt: iso(-1),
  });
  await stores.businessChats!.setConversation(CONNECTION, 777, conversationId);
  const store = stores.followups!;
  const prepare = async (anchorMessageId: string, steps: ReadonlyArray<1 | 2 | 3>) => {
    await store.plan(
      steps.map((step) => ({
        userId: owner.user.id,
        solutionId: agent,
        conversationId,
        anchorMessageId,
        step,
        dueAt: iso(-1000),
        delivery: step === 1 ? ('bot' as const) : ('owner' as const),
      })),
      iso(0),
    );
    const ids: string[] = [];
    for (const row of (await store.due(iso(0), 100)).filter(
      (item) => item.conversationId === conversationId,
    )) {
      await store.draft(row.id, 'Ваш вопрос ещё актуален?', iso(0));
      ids.push(row.id);
    }
    return ids;
  };
  const [id] = (await prepare('m1', [2])) as [string];
  assert.deepEqual(await inbox(owner), [`followup:${id}`]);
  assert.deepEqual(await inbox(stranger), []);

  const act = (session: AuthSession, action: string, solutionId = agent, item = id) =>
    solutions(session, 'POST', `/${solutionId}/followups/${item}/${action}`);
  const other = await createAgent(owner, 'Другой агент');
  for (const refused of [
    await act(stranger, 'owner-sent'),
    await act(owner, 'owner-sent', other),
    await act(owner, 'send'),
    await act(owner, 'constructor'),
  ]) {
    assert.equal(refused.status, 404);
    assert.equal((await readJson<Refusal>(refused)).error.code, 'followup_not_found');
  }
  assert.equal(
    (
      await fetch(`${server.baseUrl}/api/solutions/${agent}/followups/${id}/dismiss`, {
        method: 'POST',
      })
    ).status,
    401,
  );
  assert.equal((await act(owner, 'owner-sent')).status, 200);
  const again = await act(owner, 'owner-sent');
  assert.equal(again.status, 409);
  assert.equal((await readJson<Refusal>(again)).error.code, 'followup_decided');
  assert.deepEqual(await inbox(owner), []);

  // Шаг бота без открытого окна: отказ с причиной, карточка уходит.
  const [bot] = (await prepare('m2', [1])) as [string];
  assert.deepEqual(await inbox(owner), [`followup:${bot}`]);
  const closed = await act(owner, 'send', agent, bot);
  assert.equal(closed.status, 409);
  assert.equal((await readJson<Refusal>(closed)).error.code, 'followup_not_sent');
  assert.deepEqual(await inbox(owner), []);

  // «Не напоминать» снимает все шаги разговора.
  const [first] = (await prepare('m3', [2, 3])) as [string];
  assert.equal((await act(owner, 'dismiss', agent, first)).status, 200);
  assert.deepEqual(await inbox(owner), []);

  // Выключатель выключен — ни карточек, ни решений.
  const [last] = (await prepare('m4', [2])) as [string];
  setTelegramBusinessFollowupsForTests(false);
  assert.deepEqual(await inbox(owner), []);
  assert.equal((await act(owner, 'owner-sent', agent, last)).status, 404);
});
