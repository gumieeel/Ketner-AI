import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import {
  BUSINESS_AGENT_BUTTONS,
  BUSINESS_AGENT_CALLBACK,
  BusinessConnections,
  type BusinessAgent,
} from './business-connections.js';
import { TelegramBusinessObserver, type TelegramBusinessConnection } from './business-observer.js';
import {
  MemoryBusinessConnectionStore,
  PostgresBusinessConnectionStore,
  type BusinessConnectionInput,
  type BusinessConnectionStore,
} from './business-store.js';

const input = (overrides: Partial<BusinessConnectionInput> = {}): BusinessConnectionInput => ({
  id: 'bc-1',
  userId: null,
  tgUserId: 111,
  userChatId: 111,
  canReply: true,
  canReadMessages: false,
  isEnabled: true,
  ...overrides,
});

/** Одни и те же правила у памяти и у Postgres. */
async function storeRules(store: BusinessConnectionStore): Promise<void> {
  // Аккаунта Ketner нет — ждёт привязки, режим «Черновик», агента нет.
  const pending = await store.save(input());
  assert.equal(pending?.status, 'pending_link');
  assert.equal(pending?.userId, null);
  assert.equal(pending?.mode, 'draft');
  assert.equal(pending?.solutionId, null);
  // Агента ждущему подключению не выбрать.
  assert.equal(await store.setSolution('u-a', 'bc-1', 'sol-a'), null);

  // Владелец привязал Telegram — подключение его.
  const linked = await store.linkPending(111, 'u-a');
  assert.deepEqual(
    linked.map((row) => [row.id, row.userId, row.status]),
    [['bc-1', 'u-a', 'connected']],
  );
  assert.deepEqual(await store.linkPending(111, 'u-b'), [], 'второй раз — нечего привязывать');

  // Агента выбирает только владелец.
  assert.equal(await store.setSolution('u-b', 'bc-1', 'sol-a'), null);
  assert.equal((await store.setSolution('u-a', 'bc-1', 'sol-a'))?.solutionId, 'sol-a');

  // «Сам»: тот же агент — режим остаётся, другой — «Черновик»; «Выкл.» от смены агента не включается.
  assert.equal((await store.setMode('u-a', 'bc-1', 'auto'))?.mode, 'auto');
  assert.equal((await store.setSolution('u-a', 'bc-1', 'sol-a'))?.mode, 'auto');
  assert.equal((await store.setSolution('u-a', 'bc-1', 'sol-b'))?.mode, 'draft');
  assert.equal((await store.setMode('u-a', 'bc-1', 'off'))?.mode, 'off');
  assert.equal((await store.setSolution('u-a', 'bc-1', 'sol-a'))?.mode, 'off');
  await store.setMode('u-a', 'bc-1', 'draft');

  // Новое обновление того же подключения: права меняются, агент остаётся.
  const again = await store.save(input({ userId: 'u-a', canReply: false }));
  assert.equal(again?.solutionId, 'sol-a');
  assert.equal(again?.canReply, false);
  assert.equal(again?.status, 'connected');

  // Новое подключение того же Telegram: прежнее закрывается (одно действующее на аккаунт).
  const second = await store.save(input({ id: 'bc-2', userId: 'u-a' }));
  assert.equal(second?.status, 'connected');
  assert.equal(second?.solutionId, null);
  assert.equal((await store.get('bc-1'))?.status, 'disconnected');
  assert.equal((await store.get('bc-1'))?.isEnabled, false);
  assert.deepEqual(
    (await store.activeForUser('u-a')).map((row) => row.id),
    ['bc-2'],
  );
  assert.equal(await store.setSolution('u-a', 'bc-1', 'sol-a'), null, 'закрытому — нельзя');

  // Отключили, а Telegram уже не привязан к аккаунту: владелец в строке остаётся.
  await store.setSolution('u-a', 'bc-2', 'sol-a');
  const off = await store.save(input({ id: 'bc-2', userId: null, isEnabled: false }));
  assert.equal(off?.status, 'disconnected');
  assert.equal(off?.userId, 'u-a');
  assert.deepEqual(await store.activeForUser('u-a'), []);

  // Подключили снова — агент тот же владелец, агент сохранён.
  const back = await store.save(input({ id: 'bc-2', userId: 'u-a' }));
  assert.equal(back?.status, 'connected');
  assert.equal(back?.solutionId, 'sol-a');

  // Сменился владелец — агент сбрасывается.
  const moved = await store.save(input({ id: 'bc-2', userId: 'u-b' }));
  assert.equal(moved?.userId, 'u-b');
  assert.equal(moved?.solutionId, null);

  // Ждущее подключение отключили — строки нет (хранить нечего).
  await store.save(input({ id: 'bc-3', tgUserId: 333, userChatId: 333 }));
  assert.equal(await store.save(input({ id: 'bc-3', tgUserId: 333, isEnabled: false })), null);
  assert.equal(await store.get('bc-3'), null);
  assert.equal(await store.save(input({ id: 'bc-9', tgUserId: 999, isEnabled: false })), null);

  // Новое ждущее подключение того же Telegram заменяет прежнее ждущее.
  await store.save(input({ id: 'bc-4', tgUserId: 444, userChatId: 444 }));
  await store.save(input({ id: 'bc-5', tgUserId: 444, userChatId: 444 }));
  assert.equal(await store.get('bc-4'), null);
  assert.equal((await store.get('bc-5'))?.status, 'pending_link');
}

test('подключения Telegram Business в памяти: статусы, одно действующее, агент только владельца', async () => {
  const store = new MemoryBusinessConnectionStore();
  await storeRules(store);
  assert.equal(store.removeForUser('u-b'), 1);
  assert.equal(await store.get('bc-2'), null);
});

test('подключения Telegram Business в Postgres (0026): те же правила', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'A', 1, 1, 'customer_bot'),
            ('sol-b', 'u-a', 'customer_bot', 'active', 'B', 1, 1, 'customer_bot')`,
    [],
  );
  await storeRules(new PostgresBusinessConnectionStore(sql.runner));
});

// ─── Сервис: сообщения владельцу и выбор агента ────────────────────────────────────────────────

const OWNER_TG = 501;
const SOL = (n: number) => `sol_${String(n).padStart(32, '0')}`;

function connection(
  overrides: Partial<TelegramBusinessConnection> = {},
): TelegramBusinessConnection {
  return {
    id: 'conn-secret-id-123',
    user: { id: OWNER_TG, first_name: 'Owner' },
    user_chat_id: OWNER_TG,
    date: 0,
    rights: { can_reply: true, can_read_messages: false },
    is_enabled: true,
    ...overrides,
  };
}

function service(options: { linked?: boolean; agents?: BusinessAgent[] } = {}) {
  const store = new MemoryBusinessConnectionStore();
  const logs: string[] = [];
  const agents = {
    'u-owner': options.agents ?? [],
    'u-other': [{ id: 'sol-other', name: 'Чужой' }],
  };
  let linked = options.linked ?? true;
  const connections = new BusinessConnections({
    store: () => store,
    userByTelegram: (id) => (linked && id === OWNER_TG ? { id: 'u-owner' } : null),
    agentsOf: async (userId) => agents[userId as keyof typeof agents] ?? [],
    botUsername: () => 'ketner_bot',
    siteUrl: () => 'https://ketner.org',
    log: (line) => logs.push(line),
  });
  return {
    store,
    logs,
    connections,
    link: () => {
      linked = true;
    },
  };
}

test('сервис: аккаунта нет — подсказка привязать; привязал — шаг агента', async () => {
  const h = service({ linked: false, agents: [{ id: SOL(1), name: 'Салон' }] });
  const first = await h.connections.onConnection(connection());
  assert.match(first!.html, /Аккаунт Ketner с этим Telegram не найден/);
  assert.match(first!.html, /https:\/\/ketner\.org/);
  assert.equal(first!.keyboard, undefined);
  assert.equal(h.store.rows.get('conn-secret-id-123')?.status, 'pending_link');

  h.link();
  const messages = await h.connections.linked(OWNER_TG, 'u-owner');
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.chatId, OWNER_TG);
  assert.match(messages[0]!.message.html, /Telegram привязан/);
  // Один агент — выбран сам.
  assert.match(messages[0]!.message.html, /Отвечать будет агент «Салон»/);
  assert.equal(h.store.rows.get('conn-secret-id-123')?.solutionId, SOL(1));
  assert.deepEqual(await h.connections.linked(OWNER_TG, 'u-owner'), []);
});

test('сервис: один агент — выбран сам; режим «Черновик», клиентам пока не отвечает; права', async () => {
  const h = service({ agents: [{ id: SOL(1), name: 'Салон <b>' }] });
  const message = await h.connections.onConnection(connection());
  assert.match(message!.html, /Бот Ketner подключён/);
  assert.match(message!.html, /агент «Салон &lt;b&gt;»/);
  assert.match(message!.html, /«Черновик»/);
  assert.match(message!.html, /Без вашего решения клиенту ничего не уйдёт/);
  assert.match(message!.html, /— ИИ-помощник/);
  assert.match(message!.html, /Право отвечать в чатах есть/);
  assert.equal(h.store.rows.get('conn-secret-id-123')?.solutionId, SOL(1));

  const noRights = await h.connections.onConnection(
    connection({ rights: { can_reply: false }, id: 'conn-2' }),
  );
  assert.match(noRights!.html, /Нет права отвечать в чатах/);
  // Повтор обновления: агент уже выбран, сообщение то же.
  const again = await h.connections.onConnection(connection({ id: 'conn-2' }));
  assert.match(again!.html, /агент «Салон &lt;b&gt;»/);

  const off = await h.connections.onConnection(connection({ id: 'conn-2', is_enabled: false }));
  assert.match(off!.html, /Бот Ketner отключён/);
});

test('сервис: агентов нет — ссылка на сайт; несколько — кнопки, имена экранированы', async () => {
  const none = service();
  const empty = await none.connections.onConnection(connection());
  assert.match(empty!.html, /https:\/\/ketner\.org\/solutions/);
  assert.equal(empty!.keyboard, undefined);

  const many = Array.from({ length: BUSINESS_AGENT_BUTTONS + 2 }, (_, i) => ({
    id: SOL(i + 1),
    name: i === 0 ? '<a href="https://evil.example">Салон</a>\nвторая строка' : `Агент ${i + 1}`,
  }));
  const h = service({ agents: many });
  const choice = await h.connections.onConnection(connection());
  assert.match(choice!.html, /Какой агент будет отвечать/);
  assert.match(choice!.html, new RegExp(`первые ${BUSINESS_AGENT_BUTTONS} из ${many.length}`));
  const buttons = choice!.keyboard!.map((row) => row[0]!);
  assert.equal(buttons.length, BUSINESS_AGENT_BUTTONS);
  assert.equal(buttons[0]!.callback_data, `${BUSINESS_AGENT_CALLBACK}${SOL(1)}`);
  // Текст кнопки — простой текст, без переводов строк.
  assert.doesNotMatch(buttons[0]!.text, /\n/);
  for (const button of buttons) assert.ok(Buffer.byteLength(button.callback_data) <= 64);
  assert.equal(h.store.rows.get('conn-secret-id-123')?.solutionId, null);

  // Выбор: только свой агент и только при действующем подключении.
  assert.deepEqual(await h.connections.choose('u-owner', 'sol-other'), {
    ok: false,
    message: 'Агент не найден',
  });
  assert.equal((await h.connections.choose('u-other', 'sol-other')).ok, false);
  const chosen = await h.connections.choose('u-owner', SOL(1));
  assert.equal(chosen.ok, true);
  assert.match(
    chosen.html!,
    /агент «&lt;a href="https:\/\/evil\.example"&gt;Салон&lt;\/a&gt; вторая строка»/,
  );
  assert.doesNotMatch(chosen.html!, /<a /);
  assert.equal(h.store.rows.get('conn-secret-id-123')?.solutionId, SOL(1));
  assert.deepEqual(h.logs, ['[telegram-business] agent chosen connections=1']);
  // Отключили — выбирать нечего.
  await h.connections.onConnection(connection({ is_enabled: false }));
  assert.match((await h.connections.choose('u-owner', SOL(2))).message, /не подключён/);
});

test('сервис без базы: null — наблюдатель пишет своё сообщение', async () => {
  const connections = new BusinessConnections({
    store: () => null,
    userByTelegram: () => ({ id: 'u' }),
    agentsOf: async () => [],
    botUsername: () => 'b',
    siteUrl: () => 'https://ketner.org',
  });
  assert.equal(await connections.onConnection(connection()), null);
  assert.deepEqual(await connections.linked(OWNER_TG, 'u'), []);
  assert.equal((await connections.choose('u', 'x')).ok, false);
});

test('наблюдатель: сообщение сервиса уходит с кнопками; сбой базы — прежнее сообщение, в журнале без id', async () => {
  const sent: Array<{ html: string; keyboard?: unknown }> = [];
  const logs: string[] = [];
  let mode: 'ok' | 'throw' = 'ok';
  const observer = new TelegramBusinessObserver({
    send: async (_chatId, html, keyboard) => {
      sent.push({ html, keyboard });
    },
    connections: () => ({
      onConnection: async () => {
        if (mode === 'throw')
          throw Object.assign(new Error('boom conn-secret-id-123'), { code: '23505' });
        return { html: 'выберите агента', keyboard: [[{ text: 'A', callback_data: 'bz:a:x' }]] };
      },
    }),
    getConnection: async () => null,
    hasKetnerAccount: () => true,
    botUsername: () => 'ketner_bot',
    enabled: () => true,
    log: (line) => logs.push(line),
  });
  await observer.observe({ update_id: 1, business_connection: connection() });
  assert.deepEqual(sent[0], {
    html: 'выберите агента',
    keyboard: [[{ text: 'A', callback_data: 'bz:a:x' }]],
  });
  mode = 'throw';
  await observer.observe({ update_id: 2, business_connection: connection() });
  assert.match(sent[1]!.html, /Бот Ketner подключён/);
  assert.equal(sent[1]!.keyboard, undefined);
  assert.ok(logs.some((line) => /not saved: 23505/.test(line)));
  assert.ok(logs.every((line) => !line.includes('conn-secret-id-123')));
});
