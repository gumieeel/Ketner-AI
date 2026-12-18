import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BASE_UPDATE_TYPES,
  botAllowedUpdates,
  isBusinessUpdate,
  parseTelegramBusinessEnabled,
  TelegramBusinessObserver,
  type TelegramBusinessConnection,
  type TelegramBusinessMessage,
  type TelegramBusinessUpdate,
} from './business-observer.js';

const OWNER = 501;
const OWNER_CHAT = 501;
const CUSTOMER = 777;
const CONNECTION_ID = 'conn-secret-id-123';
const SECRET_TEXT = '<script>alert(1)</script> <a href="https://evil.example">тел. +7 900</a>';

function connection(
  overrides: Partial<TelegramBusinessConnection> = {},
): TelegramBusinessConnection {
  return {
    id: CONNECTION_ID,
    user: { id: OWNER, first_name: 'Owner' },
    user_chat_id: OWNER_CHAT,
    date: 0,
    rights: { can_reply: true, can_read_messages: false },
    is_enabled: true,
    ...overrides,
  };
}

function message(
  from: number | undefined,
  extra: Partial<TelegramBusinessMessage> = {},
): TelegramBusinessMessage {
  return {
    message_id: 1,
    business_connection_id: CONNECTION_ID,
    ...(from === undefined ? {} : { from: { id: from, first_name: 'X' } }),
    chat: { id: CUSTOMER, type: 'private' },
    date: 0,
    text: SECRET_TEXT,
    ...extra,
  };
}

function setup(
  options: {
    enabled?: boolean;
    linked?: boolean;
    remote?: TelegramBusinessConnection | null | 'throw';
  } = {},
) {
  const sent: Array<{ chatId: number; html: string }> = [];
  const logs: string[] = [];
  let lookups = 0;
  let enabled = options.enabled ?? true;
  let updateId = 0;
  const observer = new TelegramBusinessObserver({
    send: async (chatId, html) => {
      sent.push({ chatId, html });
    },
    getConnection: async () => {
      lookups += 1;
      if (options.remote === 'throw') throw new Error('network');
      return options.remote ?? null;
    },
    hasKetnerAccount: (id) => (options.linked ?? true) && id === OWNER,
    botUsername: () => 'ketner_<bot>',
    enabled: () => enabled,
    log: (line) => logs.push(line),
    now: () => Date.UTC(2026, 11, 18, 9, 30),
  });
  const observe = (update: Omit<TelegramBusinessUpdate, 'update_id'>, id = ++updateId) =>
    observer.observe({ update_id: id, ...update });
  return {
    observer,
    observe,
    sent,
    logs,
    lookups: () => lookups,
    setEnabled: (value: boolean) => {
      enabled = value;
    },
  };
}

test('выключатель TELEGRAM_BUSINESS_ENABLED: по умолчанию выключен, без него подписки нет', () => {
  for (const value of ['on', 'ON', ' true ', '1']) {
    assert.equal(parseTelegramBusinessEnabled(value), true, value);
  }
  for (const value of [undefined, '', 'off', '0', 'false', 'yes']) {
    assert.equal(parseTelegramBusinessEnabled(value), false, String(value));
  }
  assert.deepEqual(botAllowedUpdates(false), [...BASE_UPDATE_TYPES]);
  assert.deepEqual(botAllowedUpdates(true), [
    'message',
    'callback_query',
    'pre_checkout_query',
    'business_connection',
    'business_message',
    'edited_business_message',
    'deleted_business_messages',
  ]);
  assert.equal(isBusinessUpdate({ update_id: 1 }), false);
  assert.equal(isBusinessUpdate({ update_id: 1, business_message: message(CUSTOMER) }), true);
});

test('выключено: обновления пропускаются, владельцу ничего не пишется, /business не отвечает', async () => {
  const h = setup({ enabled: false });
  assert.deepEqual(await h.observe({ business_connection: connection() }), {
    handled: true,
    action: 'business_ignored_off',
  });
  assert.equal(
    (await h.observe({ business_message: message(CUSTOMER) })).action,
    'business_ignored_off',
  );
  assert.equal(h.sent.length, 0);
  assert.equal(h.logs.length, 0);
  assert.equal(h.observer.report(OWNER_CHAT), null);
});

test('подключение: владельцу — права и подсказка про аккаунт; отключение — отдельное сообщение', async () => {
  const linked = setup();
  assert.equal(
    (await linked.observe({ business_connection: connection() })).action,
    'business_connected',
  );
  assert.equal(linked.sent.length, 1);
  assert.equal(linked.sent[0]!.chatId, OWNER_CHAT);
  assert.match(linked.sent[0]!.html, /Бот Ketner подключён/);
  assert.match(linked.sent[0]!.html, /отвечать в чатах — да, отмечать прочитанным — нет/);
  assert.match(linked.sent[0]!.html, /клиентам не отвечает/);
  assert.doesNotMatch(linked.sent[0]!.html, /не найден/);

  const unlinked = setup({ linked: false });
  await unlinked.observe({
    business_connection: connection({ rights: undefined, can_reply: false }),
  });
  assert.match(unlinked.sent[0]!.html, /отвечать в чатах — нет/);
  assert.match(unlinked.sent[0]!.html, /Аккаунт Ketner с этим Telegram не найден/);

  assert.equal(
    (await linked.observe({ business_connection: connection({ is_enabled: false }) })).action,
    'business_disconnected',
  );
  assert.match(linked.sent[1]!.html, /Бот Ketner отключён/);
  assert.match(linked.observer.report(OWNER_CHAT)!, /не подключён/);
});

test('сообщения: клиент и владелец различаются, текст и id не попадают в журнал и в ответы', async () => {
  const h = setup();
  await h.observe({ business_connection: connection() });
  const sentBefore = h.sent.length;
  assert.equal(
    (await h.observe({ business_message: message(CUSTOMER) })).action,
    'business_message_customer',
  );
  assert.equal(
    (await h.observe({ business_message: message(OWNER) })).action,
    'business_message_owner',
  );
  await h.observe({
    business_message: message(OWNER, {
      text: undefined,
      photo: [{}],
      sender_business_bot: { id: 9, is_bot: true },
    }),
  });
  await h.observe({ business_message: message(OWNER, { is_from_offline: true }) });
  await h.observe({
    business_message: message(CUSTOMER, { chat: { id: -100, type: 'group' } }),
  });
  assert.equal(
    (await h.observe({ edited_business_message: message(CUSTOMER) })).action,
    'business_edited_customer',
  );
  assert.equal(
    (
      await h.observe({
        deleted_business_messages: {
          business_connection_id: CONNECTION_ID,
          chat: { id: CUSTOMER, type: 'private' },
          message_ids: [1, 2],
        },
      })
    ).action,
    'business_deleted',
  );
  // Клиентам — ни одного сообщения; владельцу — только уведомление о подключении.
  assert.equal(h.sent.length, sentBefore);
  assert.ok(h.sent.every((item) => item.chatId === OWNER_CHAT));

  const journal = h.logs.join('\n');
  for (const secret of [
    'script',
    'evil',
    '+7 900',
    CONNECTION_ID,
    String(CUSTOMER),
    String(OWNER),
  ]) {
    assert.ok(!journal.includes(secret), `в журнале нет «${secret}»`);
  }
  assert.match(
    journal,
    /message conn:[0-9a-f]{8} sender=customer chat=private text=true media=false/,
  );
  assert.match(journal, /sender=owner chat=private text=false media=true via_bot=true/);

  const report = h.observer.report(OWNER_CHAT)!;
  assert.match(report, /С 2026-12-18 09:30 UTC/);
  assert.match(report, /Сообщений клиентов: 2/);
  assert.match(report, /Ваших собственных сообщений: 3/);
  assert.match(report, /Отправлено другим ботом от вашего имени: 1/);
  assert.match(report, /Изменённых сообщений: 1, удалённых: 2/);
  assert.match(report, /Автоответов Telegram \(вы не в сети\): 1/);
  assert.match(report, /Не из личных чатов: 1/);
  assert.doesNotMatch(report, /Отправитель неизвестен/);
  assert.ok(!report.includes('script') && !report.includes('evil'));
});

test('повтор того же update_id не считается дважды', async () => {
  const h = setup();
  await h.observe({ business_connection: connection() });
  assert.equal(
    (await h.observe({ business_message: message(CUSTOMER) }, 42)).action,
    'business_message_customer',
  );
  assert.equal(
    (await h.observe({ business_message: message(CUSTOMER) }, 42)).action,
    'business_duplicate',
  );
  assert.match(h.observer.report(OWNER_CHAT)!, /Сообщений клиентов: 1/);
});

test('подключение без обновления: узнаётся через getBusinessConnection один раз', async () => {
  const h = setup({ remote: connection() });
  assert.equal(
    (await h.observe({ business_message: message(OWNER) })).action,
    'business_message_owner',
  );
  await h.observe({ business_message: message(CUSTOMER) });
  assert.equal(h.lookups(), 1);
  // Уведомление о подключении приходит только с business_connection.
  assert.equal(h.sent.length, 0);
  assert.match(h.observer.report(OWNER_CHAT)!, /Сообщений клиентов: 1/);
});

test('getBusinessConnection недоступен: отправитель неизвестен, ошибка не роняет обработку', async () => {
  const h = setup({ remote: 'throw' });
  assert.equal(
    (await h.observe({ business_message: message(CUSTOMER) })).action,
    'business_message_unknown',
  );
  assert.equal(
    (
      await h.observe({
        business_message: message(CUSTOMER, { business_connection_id: undefined }),
      })
    ).action,
    'business_message_without_connection',
  );
  // Чат владельца пока неизвестен — отчёт показывает инструкцию.
  assert.match(h.observer.report(OWNER_CHAT)!, /не подключён/);
  // Пришло business_connection — дальше счёт по владельцу, «неизвестные» видны в отчёте.
  await h.observe({ business_connection: connection() });
  await h.observe({ business_message: message(OWNER) });
  const report = h.observer.report(OWNER_CHAT)!;
  assert.match(report, /Отправитель неизвестен: 1/);
  assert.match(report, /Ваших собственных сообщений: 1/);
});

test('переподключение начинает счёт заново; отчёт только для чата владельца', async () => {
  const h = setup();
  await h.observe({ business_connection: connection() });
  await h.observe({ business_message: message(CUSTOMER) });
  // Права изменили, бот подключён — счёт сохраняется.
  await h.observe({ business_connection: connection({ rights: { can_reply: false } }) });
  assert.match(h.observer.report(OWNER_CHAT)!, /Сообщений клиентов: 1/);
  assert.match(h.observer.report(OWNER_CHAT)!, /отвечать в чатах — нет/);
  await h.observe({ business_connection: connection({ is_enabled: false }) });
  await h.observe({ business_connection: connection() });
  assert.match(h.observer.report(OWNER_CHAT)!, /Сообщений клиентов: 0/);

  const other = h.observer.report(CUSTOMER)!;
  assert.match(other, /не подключён/);
  // Имя бота экранируется для HTML Telegram.
  assert.match(other, /@ketner_&lt;bot&gt;/);
});
