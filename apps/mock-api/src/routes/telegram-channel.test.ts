import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../builder/service.js';
import type { Solution } from '../builder/types.js';
import { getDiscoveryStores } from '../discovery/runtime.js';
import { setTelegramChannelForTests } from '../telegram-channel/switch.js';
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

/** Bot API: getMe по токену; все запросы записываются. */
function fakeTelegram() {
  const calls: Array<{ token: string; method: string }> = [];
  let down = false;
  const bots: Record<string, { id: number; username: string }> = {
    [TOKEN_A]: { id: 111111111, username: 'shop_bot' },
    [TOKEN_A_NEW]: { id: 111111111, username: 'shop_bot' },
    [TOKEN_B]: { id: 222222222, username: 'other_bot' },
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const match = /\/bot([^/]+)\/(\w+)$/.exec(String(input));
    const token = match?.[1] ?? '';
    const method = match?.[2] ?? '';
    calls.push({ token, method });
    if (down) throw new TypeError(`fetch failed for ${String(input)}`);
    const bot = bots[token];
    if (!bot) {
      return new Response(
        JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }),
        {
          status: 401,
        },
      );
    }
    return new Response(
      JSON.stringify({
        ok: true,
        result: { id: bot.id, is_bot: true, username: bot.username, first_name: 'Shop' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;
  return {
    fetchImpl,
    calls,
    setDown(value: boolean) {
      down = value;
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

test('подключение: getMe → карточка @бота; токена нет ни в ответе, ни в логе; отключение стирает токен', async (t) => {
  const { server, telegram, logs } = await setup(t);
  const owner = await signup(server, 'owner');
  const solutionId = await createSolution(owner);

  const empty = await readJson<Card>(await call(server, owner, 'GET', solutionId));
  assert.deepEqual(empty, { status: 'disconnected', channel: null });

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
    ['getMe'],
    'вебхук не трогаем',
  );

  const stored = server.telegramChannelStore.forSolution(solutionId)!;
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
