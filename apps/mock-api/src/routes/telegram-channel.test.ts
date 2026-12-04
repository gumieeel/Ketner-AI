import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../builder/service.js';
import type { Solution } from '../builder/types.js';
import { getDiscoveryStores } from '../discovery/runtime.js';
import {
  setTelegramChannelForTests,
  setTelegramChannelPilotForTests,
} from '../telegram-channel/switch.js';
import { fakeTelegramBotApi } from '../testing/fake-telegram-bot-api.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';

/**
 * Подключение бота Telegram владельца (docs/TELEGRAM_CHANNEL.md, разделы 1, 2, 8): проверка токена
 * через getMe, один бот — одно решение, отключение; токен не появляется ни в ответах, ни в логе.
 */

const TOKEN_A = '111111111:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawA';
const TOKEN_A_NEW = '111111111:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsawB';
const TOKEN_B = '222222222:CCHdqTcvCH1vGWJxfSeofSAs0K5PALDsawC';
const REVOKED = '333333333:DDHdqTcvCH1vGWJxfSeofSAs0K5PALDsawD';

function fakeTelegram() {
  const api = fakeTelegramBotApi({
    [TOKEN_A]: { id: 111111111, username: 'shop_bot' },
    [TOKEN_A_NEW]: { id: 111111111, username: 'shop_bot' },
    [TOKEN_B]: { id: 222222222, username: 'other_bot' },
  });
  return {
    ...api,
    setDown(value: boolean) {
      api.state.down = value;
    },
  };
}

async function setup(t: test.TestContext, enabled = true) {
  setTelegramChannelForTests(enabled);
  const telegram = fakeTelegram();
  const logs: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  const server = await startTestServer({}, { telegramChannelFetch: telegram.fetchImpl });
  t.after(async () => {
    console.warn = originalWarn;
    setTelegramChannelForTests(null);
    await server.close();
  });
  return { server, telegram, logs };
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

async function createSolution(owner: AuthSession, type: Solution['type'] = 'customer_bot') {
  const id = `sol-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  await getDiscoveryStores()!.builder.createSolution(
    {
      id,
      ownerId: owner.user.id,
      type,
      template: type === 'customer_bot' ? 'customer_bot' : 'personal_assistant',
      ...(type === 'customer_bot'
        ? {
            bot: {
              slug: `lisa-${id}`,
              greeting: '',
              quickReplies: [],
              dailyCapCredits: 1000,
              corrections: [],
            },
          }
        : {}),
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

function call(
  server: TestServer,
  session: AuthSession,
  method: string,
  solutionId: string,
  body?: unknown,
) {
  return fetch(`${server.baseUrl}/api/solutions/${solutionId}/channels/telegram`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body ?? {}),
  });
}

type Card = {
  status: string;
  available?: boolean;
  channel: null | { id: string; username: string; link: string; status: string };
};
type Refusal = { error: { code: string; message: string } };

test('переключатель выключен: все адреса — 503, Telegram не вызывается', async (t) => {
  const { server, telegram } = await setup(t, false);
  const owner = await signup(server, 'off');
  const solutionId = await createSolution(owner);
  for (const method of ['GET', 'POST', 'DELETE']) {
    const response = await call(server, owner, method, solutionId, { token: TOKEN_A });
    assert.equal(response.status, 503, method);
    assert.equal((await readJson<Refusal>(response)).error.code, 'feature_unavailable');
  }
  assert.equal(telegram.calls.length, 0);
});

test('канал выключен, бот ещё подключён: карточка и «Отключить» работают, подключить нельзя', async (t) => {
  const { server, telegram, logs } = await setup(t);
  const owner = await signup(server, 'switched-off');
  const stranger = await signup(server, 'stranger');
  const solutionId = await createSolution(owner);
  assert.equal((await call(server, owner, 'POST', solutionId, { token: TOKEN_A })).status, 201);
  const stored = server.telegramChannelStore.forSolution(solutionId)!;

  setTelegramChannelForTests(false);
  const card = await call(server, owner, 'GET', solutionId);
  assert.equal(card.status, 200);
  const shown = await readJson<Card>(card);
  assert.equal(shown.status, 'connected');
  assert.equal(shown.available, false, 'карточка знает, что канал выключен');

  // Подключить другой токен, вернуть вебхук — нельзя.
  const connect = await call(server, owner, 'POST', solutionId, { token: TOKEN_B });
  assert.equal(connect.status, 503);
  assert.equal((await readJson<Refusal>(connect)).error.code, 'feature_unavailable');
  const hook = await fetch(
    `${server.baseUrl}/api/solutions/${solutionId}/channels/telegram/webhook`,
    { method: 'POST', headers: { Authorization: `Bearer ${owner.token}` } },
  );
  assert.equal(hook.status, 503);
  // Чужой аккаунт карточку не видит.
  assert.equal((await call(server, stranger, 'GET', solutionId)).status, 503);
  assert.equal((await call(server, stranger, 'DELETE', solutionId)).status, 503);
  assert.equal(server.telegramChannelStore.tokenOf(stored.id), TOKEN_A);

  const off = await call(server, owner, 'DELETE', solutionId);
  assert.equal(off.status, 200);
  const after = await readJson<Card>(off);
  assert.equal(after.status, 'disconnected');
  assert.equal(after.available, false);
  assert.equal(server.telegramChannelStore.tokenOf(stored.id), undefined, 'токен стёрт');
  assert.equal(telegram.calls.at(-1)?.method, 'deleteWebhook', 'вебхук снят');
  assert.equal(telegram.webhooks.has(TOKEN_A), false);
  assert.match(logs.join('\n'), /отключён бот 111111111 .* — канал в Ketner выключен/);

  // Отключённого бота больше нет — карточка снова закрыта.
  assert.equal((await call(server, owner, 'GET', solutionId)).status, 503);
  assert.equal((await call(server, owner, 'DELETE', solutionId)).status, 503);
});

test('подключение: getMe → карточка @бота; токена нет ни в ответе, ни в логе; отключение стирает токен', async (t) => {
  const { server, telegram, logs } = await setup(t);
  const owner = await signup(server, 'owner');
  const solutionId = await createSolution(owner);

  const empty = await readJson<Card>(await call(server, owner, 'GET', solutionId));
  assert.deepEqual(empty, { status: 'disconnected', available: true, channel: null });

  const connected = await call(server, owner, 'POST', solutionId, { token: ` ${TOKEN_A} ` });
  assert.equal(connected.status, 201);
  const text = await connected.text();
  assert.ok(!text.includes(TOKEN_A), 'токена нет в ответе');
  const card = JSON.parse(text) as Card;
  assert.equal(card.status, 'connected');
  assert.equal(card.channel?.username, 'shop_bot');
  assert.equal(card.channel?.link, 'https://t.me/shop_bot');
  assert.deepEqual(
    telegram.calls.map((item) => item.method),
    ['getMe', 'setWebhook'],
  );
  const stored = server.telegramChannelStore.forSolution(solutionId)!;
  // Вебхук: адрес канала, свой секрет (он же проходит проверку хранилища), только сообщения.
  const hook = telegram.webhooks.get(TOKEN_A)!;
  assert.equal(hook.url, `https://ketner.test/api/telegram/channel/${stored.id}`);
  assert.equal(server.telegramChannelStore.verifyWebhookSecret(stored.id, hook.secret), true);
  assert.ok(!text.includes(hook.secret), 'секрета вебхука нет в ответе');
  const setCall = telegram.calls.find((item) => item.method === 'setWebhook')!;
  assert.deepEqual(setCall.body.allowed_updates, ['message']);
  assert.equal(setCall.body.max_connections, 10);
  assert.equal(setCall.body.drop_pending_updates, true);

  assert.equal(server.telegramChannelStore.tokenOf(stored.id), TOKEN_A);
  assert.equal(
    (await readJson<Card>(await call(server, owner, 'GET', solutionId))).status,
    'connected',
  );

  // Тот же бот с новым токеном (сменили в BotFather) — та же карточка.
  const renewed = await call(server, owner, 'POST', solutionId, { token: TOKEN_A_NEW });
  assert.equal(renewed.status, 200);
  assert.equal((await readJson<Card>(renewed)).channel?.id, card.channel?.id);
  assert.equal(server.telegramChannelStore.tokenOf(stored.id), TOKEN_A_NEW);

  const off = await call(server, owner, 'DELETE', solutionId);
  assert.equal(off.status, 200);
  assert.equal((await readJson<Card>(off)).status, 'disconnected');
  assert.equal(server.telegramChannelStore.tokenOf(stored.id), undefined);
  assert.equal(telegram.calls.at(-1)?.method, 'deleteWebhook', 'вебхук снят');
  assert.equal(telegram.calls.at(-1)?.body.drop_pending_updates, true);
  assert.equal(telegram.webhooks.has(TOKEN_A_NEW), false);

  const joined = logs.join('\n');
  for (const token of [TOKEN_A, TOKEN_A_NEW]) {
    assert.ok(!joined.includes(token), 'токена нет в логе');
    assert.ok(!joined.includes(token.split(':')[1]!), 'и его секретной части тоже');
  }
  assert.match(joined, /подключён бот 111111111/);
});

test('отказы: не токен — без запроса; отозванный токен; Telegram недоступен; ничего не сохраняется', async (t) => {
  const { server, telegram, logs } = await setup(t);
  const owner = await signup(server, 'refusals');
  const solutionId = await createSolution(owner);

  const notToken = await call(server, owner, 'POST', solutionId, { token: 'hello' });
  assert.equal(notToken.status, 400);
  assert.equal((await readJson<Refusal>(notToken)).error.code, 'invalid_token');
  assert.equal(telegram.calls.length, 0, 'без запроса к Telegram');

  const revoked = await call(server, owner, 'POST', solutionId, { token: REVOKED });
  assert.equal(revoked.status, 400);
  assert.equal((await readJson<Refusal>(revoked)).error.code, 'token_rejected');

  telegram.setDown(true);
  const down = await call(server, owner, 'POST', solutionId, { token: TOKEN_A });
  assert.equal(down.status, 502);
  assert.equal((await readJson<Refusal>(down)).error.code, 'telegram_unavailable');

  assert.equal(server.telegramChannelStore.forSolution(solutionId), undefined);
  // Ошибка fetch с адресом (в нём токен) в лог не попала — только код.
  const joined = logs.join('\n');
  assert.ok(!joined.includes(TOKEN_A) && !joined.includes(REVOKED));
  assert.match(joined, /getMe не удался при подключении: network/);
});

test('один бот — одно решение: тот же бот ко второму агенту — 409; второй бот к тому же агенту — 409', async (t) => {
  const { server } = await setup(t);
  const owner = await signup(server, 'two');
  const first = await createSolution(owner);
  const second = await createSolution(owner);

  assert.equal((await call(server, owner, 'POST', first, { token: TOKEN_A })).status, 201);
  const taken = await call(server, owner, 'POST', second, { token: TOKEN_A });
  assert.equal(taken.status, 409);
  const takenBody = await readJson<Refusal>(taken);
  assert.equal(takenBody.error.code, 'bot_taken');
  assert.match(takenBody.error.message, /@shop_bot уже подключён к другому агенту/);

  const exists = await call(server, owner, 'POST', first, { token: TOKEN_B });
  assert.equal(exists.status, 409);
  assert.equal((await readJson<Refusal>(exists)).error.code, 'channel_exists');

  // Отключили у первого — бот свободен для второго.
  assert.equal((await call(server, owner, 'DELETE', first)).status, 200);
  assert.equal((await call(server, owner, 'POST', second, { token: TOKEN_A })).status, 201);
});

test('решение удалено: бот снова свободен', async (t) => {
  const { server } = await setup(t);
  const owner = await signup(server, 'deleted');
  const first = await createSolution(owner);
  const second = await createSolution(owner);
  assert.equal((await call(server, owner, 'POST', first, { token: TOKEN_A })).status, 201);
  await getDiscoveryStores()!.builder.deleteSolution(owner.user.id, first);
  assert.equal((await call(server, owner, 'POST', second, { token: TOKEN_A })).status, 201);
  assert.equal(server.telegramChannelStore.forSolution(first), undefined);
});

test('чужое решение — 404; не агент для клиентов — 409; без входа — 401', async (t) => {
  const { server, telegram } = await setup(t);
  const owner = await signup(server, 'mine');
  const stranger = await signup(server, 'stranger');
  const solutionId = await createSolution(owner);
  const assistant = await createSolution(owner, 'assistant');

  const foreign = await call(server, stranger, 'POST', solutionId, { token: TOKEN_A });
  assert.equal(foreign.status, 404);
  const notBot = await call(server, owner, 'POST', assistant, { token: TOKEN_A });
  assert.equal(notBot.status, 409);
  assert.equal((await readJson<Refusal>(notBot)).error.code, 'channel_not_supported');
  const guest = await fetch(`${server.baseUrl}/api/solutions/${solutionId}/channels/telegram`);
  assert.equal(guest.status, 401);
  assert.equal(telegram.calls.length, 0);
});

test('Telegram не принял вебхук: подключение отменено, токен стёрт, понятная причина', async (t) => {
  const { server, telegram } = await setup(t);
  const owner = await signup(server, 'hook-fail');
  const solutionId = await createSolution(owner);
  telegram.state.rejectWebhook = true;
  const refused = await call(server, owner, 'POST', solutionId, { token: TOKEN_A });
  assert.equal(refused.status, 502);
  assert.equal((await readJson<Refusal>(refused)).error.code, 'webhook_failed');
  const channel = server.telegramChannelStore.forSolution(solutionId)!;
  assert.equal(channel.status, 'disconnected');
  assert.equal(server.telegramChannelStore.tokenOf(channel.id), undefined);
  assert.equal(server.telegramChannelStore.holderOf(111111111), undefined, 'бот свободен');
});

test('сломанный канал (вебхук занят другим сервисом): отключение не снимает чужой вебхук', async (t) => {
  const { server, telegram } = await setup(t);
  const owner = await signup(server, 'taken');
  const solutionId = await createSolution(owner);
  assert.equal((await call(server, owner, 'POST', solutionId, { token: TOKEN_A })).status, 201);
  const channel = server.telegramChannelStore.forSolution(solutionId)!;
  await server.telegramChannelStore.markTokenInvalid(channel.id, 'webhook_taken');
  const before = telegram.calls.length;
  assert.equal((await call(server, owner, 'DELETE', solutionId)).status, 200);
  assert.equal(
    telegram.calls.slice(before).some((item) => item.method === 'deleteWebhook'),
    false,
  );
});

test('вебхук: выключен — 404; чужой секрет — 401; личное сообщение — 200 и запись в журнал', async (t) => {
  const { server, telegram } = await setup(t);
  const owner = await signup(server, 'hook');
  const solutionId = await createSolution(owner);
  assert.equal((await call(server, owner, 'POST', solutionId, { token: TOKEN_A })).status, 201);
  const channel = server.telegramChannelStore.forSolution(solutionId)!;
  const secret = telegram.webhooks.get(TOKEN_A)!.secret;
  const post = (headers: Record<string, string>, body: unknown) =>
    fetch(`${server.baseUrl}/api/telegram/channel/${channel.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const update = {
    update_id: 7,
    message: { message_id: 1, chat: { id: 4242, type: 'private' }, text: 'Привет' },
  };

  assert.equal((await post({ 'X-Telegram-Bot-Api-Secret-Token': 'nope' }, update)).status, 401);
  assert.equal((await post({}, update)).status, 401);
  const accepted = await post({ 'X-Telegram-Bot-Api-Secret-Token': secret }, update);
  assert.equal(accepted.status, 200);
  await server.telegramRuntime()?.idle();
  const journal = getDiscoveryStores()!.journal!;
  const recorded = await journal.listExecutions(solutionId, 10);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.triggerKind, 'channel_event');
  assert.ok(
    telegram.calls.some((item) => item.method === 'sendMessage' && item.body.chat_id === 4242),
    'ответ ушёл в чат клиента',
  );

  setTelegramChannelForTests(false);
  assert.equal((await post({ 'X-Telegram-Bot-Api-Secret-Token': secret }, update)).status, 404);
});

test('пилот: канал только у аккаунтов из списка — кабинет и вебхук; остальным 503 и 404', async (t) => {
  const { server, telegram } = await setup(t, false);
  const owner = await signup(server, 'pilot');
  const other = await signup(server, 'not-pilot');
  const solutionId = await createSolution(owner);
  const otherSolution = await createSolution(other);
  setTelegramChannelPilotForTests([owner.user.id]);
  t.after(() => setTelegramChannelPilotForTests(null));

  assert.equal((await call(server, owner, 'GET', solutionId)).status, 200);
  assert.equal((await call(server, owner, 'POST', solutionId, { token: TOKEN_A })).status, 201);
  const refused = await call(server, other, 'POST', otherSolution, { token: TOKEN_B });
  assert.equal(refused.status, 503);
  assert.equal((await readJson<Refusal>(refused)).error.code, 'feature_unavailable');

  const channel = server.telegramChannelStore.forSolution(solutionId)!;
  const secret = telegram.webhooks.get(TOKEN_A)!.secret;
  const post = () =>
    fetch(`${server.baseUrl}/api/telegram/channel/${channel.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
      body: JSON.stringify({
        update_id: 1,
        message: { message_id: 1, chat: { id: 9, type: 'private' }, text: 'Привет' },
      }),
    });
  assert.equal((await post()).status, 200, 'вебхук бота из пилота принимается');
  await server.telegramRuntime()?.idle();

  // Аккаунт убран из пилота — его бот снова «не существует». Карточка открывается только ради
  // «Отключить» (`available: false`), подключить новый токен нельзя.
  setTelegramChannelPilotForTests([]);
  assert.equal((await post()).status, 404);
  const card = await call(server, owner, 'GET', solutionId);
  assert.equal(card.status, 200);
  assert.equal((await readJson<Card>(card)).available, false);
  assert.equal((await call(server, owner, 'POST', solutionId, { token: TOKEN_B })).status, 503);
});

test('«Подключить снова»: вебхук занят — тот же токен, новый секрет, канал снова работает', async (t) => {
  const { server, telegram } = await setup(t);
  const owner = await signup(server, 'rehook');
  const solutionId = await createSolution(owner);
  assert.equal((await call(server, owner, 'POST', solutionId, { token: TOKEN_A })).status, 201);
  const channel = server.telegramChannelStore.forSolution(solutionId)!;
  const oldSecret = telegram.webhooks.get(TOKEN_A)!.secret;

  // Работающему каналу «подключить снова» не нужно.
  const rehook = (session: AuthSession) =>
    fetch(`${server.baseUrl}/api/solutions/${solutionId}/channels/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
      body: '{}',
    });
  const notNeeded = await rehook(owner);
  assert.equal(notNeeded.status, 409);
  assert.equal((await readJson<Refusal>(notNeeded)).error.code, 'nothing_to_reconnect');

  telegram.webhooks.set(TOKEN_A, { url: 'https://other.example/hook', secret: 'other' });
  await server.telegramChannelStore.markTokenInvalid(channel.id, 'webhook_taken');
  const back = await rehook(owner);
  assert.equal(back.status, 200);
  assert.equal((await readJson<Card>(back)).status, 'connected');
  const hook = telegram.webhooks.get(TOKEN_A)!;
  assert.equal(hook.url, `https://ketner.test/api/telegram/channel/${channel.id}`);
  assert.notEqual(hook.secret, oldSecret, 'новый секрет');
  assert.equal(server.telegramChannelStore.verifyWebhookSecret(channel.id, hook.secret), true);
  assert.equal(server.telegramChannelStore.verifyWebhookSecret(channel.id, oldSecret), false);

  // Токен тем временем отозвали — понятный отказ, канал остаётся сломанным с кодом unauthorized.
  await server.telegramChannelStore.markTokenInvalid(channel.id, 'webhook_removed');
  telegram.state.revoked.add(TOKEN_A);
  const rejected = await rehook(owner);
  assert.equal(rejected.status, 400);
  assert.equal((await readJson<Refusal>(rejected)).error.code, 'token_rejected');
  const after = server.telegramChannelStore.get(channel.id)!;
  assert.deepEqual([after.status, after.lastErrorCode], ['token_invalid', 'unauthorized']);
});

test('«Удалить разговор» в кабинете: чат Telegram забыт, следующее сообщение — новый разговор', async (t) => {
  const { server, telegram } = await setup(t);
  const owner = await signup(server, 'forget');
  const solutionId = await createSolution(owner);
  assert.equal((await call(server, owner, 'POST', solutionId, { token: TOKEN_A })).status, 201);
  const channel = server.telegramChannelStore.forSolution(solutionId)!;
  const secret = telegram.webhooks.get(TOKEN_A)!.secret;
  const send = async (updateId: number, text: string) => {
    const response = await fetch(`${server.baseUrl}/api/telegram/channel/${channel.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
      body: JSON.stringify({
        update_id: updateId,
        message: { message_id: updateId, chat: { id: 7070, type: 'private' }, text },
      }),
    });
    assert.equal(response.status, 200);
    await server.telegramRuntime()?.idle();
  };
  const owned = (path: string, method = 'GET') =>
    fetch(`${server.baseUrl}/api/solutions/${solutionId}${path}`, {
      method,
      headers: { Authorization: `Bearer ${owner.token}` },
    });

  await send(1, 'Есть доставка?');
  const first = (await server.telegramChatStore.get(channel.id, 7070))!.conversationId;
  const removed = await owned(`/conversations/${first}`, 'DELETE');
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { deleted: true, leads: 0 });
  assert.equal(await server.telegramChatStore.get(channel.id, 7070), null);
  assert.equal(await server.telegramChatStore.byConversation(first), null);
  assert.equal((await owned(`/conversations/${first}`)).status, 404);

  await send(2, 'А самовывоз?');
  const second = (await server.telegramChatStore.get(channel.id, 7070))!.conversationId;
  assert.notEqual(second, first);
  const list = (await (await owned('/conversations')).json()) as {
    conversations: Array<{ id: string }>;
  };
  assert.deepEqual(
    list.conversations.map((item) => item.id),
    [second],
  );
});
