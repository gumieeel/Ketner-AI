import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { BotAgentRuntime } from '../builder/bot-agent.js';
import { BotService, BOT_LIMITS } from '../builder/bot-service.js';
import { BuilderService, defaultConfig } from '../builder/service.js';
import { MemoryBuilderStore } from '../builder/store.js';
import type { Solution } from '../builder/types.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { MemoryExecutionJournal } from '../platform/journal.js';
import { fakeTelegramBotApi } from '../testing/fake-telegram-bot-api.js';
import { createTelegramChannelStore } from './channel-store.js';
import { createMemoryTelegramChatStore } from './chat-store.js';
import { TELEGRAM_SEND_STEP, TelegramChannelRuntime, looksLikeName } from './runtime.js';

/**
 * Приём сообщений бота владельца (docs/TELEGRAM_CHANNEL.md, разделы 3, 4, 6, 8): запись до `200`,
 * один ответ на `update_id`, обход после перезапуска, группы — молча, не текст и «/start» — без
 * модели, 403 — по чату, 401 — токен, обращение засчитывается. Оба пути ответа: прежний и платформы.
 */

const TOKEN = '111111111:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawA';
const OWNER = 'owner-1';
const NOW = new Date();

function solution(status: Solution['status'] = 'active', draft = false): Solution {
  return {
    id: 'bot-1',
    ownerId: OWNER,
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: 'lisa-shop',
      greeting: 'Здравствуйте! Чем помочь?',
      quickReplies: ['Доставка', 'Цены'],
      dailyCapCredits: 1000,
      corrections: [],
      ...(draft ? { draftMode: { enabled: true, minutes: 15 } } : {}),
    },
    status,
    name: 'Лиса',
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    version: 1,
  };
}

async function setup(
  options: {
    platform?: boolean;
    status?: Solution['status'];
    autoProcess?: boolean;
    reply?: (request: GatewayRequest) => string;
    enabledFor?: (userId: string) => boolean;
    /** «Черновик» включён; ответы владельца и сроки — через этот runtime и часы теста. */
    draft?: boolean;
    siteLeads?: ConstructorParameters<typeof TelegramChannelRuntime>[0]['siteLeads'];
  } = {},
) {
  const store = new MemoryBuilderStore();
  const clock = { now: Date.now() };
  let runtimeRef: TelegramChannelRuntime | null = null;
  const requests: GatewayRequest[] = [];
  const gateway = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      requests.push(request);
      callbacks.onDelta(
        options.reply?.(request) ?? `Ответ на: ${request.messages.at(-1)?.content ?? ''}`,
      );
      callbacks.onDone({
        inputTokens: 1,
        outputTokens: 1,
        source: 'provider',
        finishReason: 'stop',
        canContinue: false,
        selectedModel: { id: 'ketner-pro', name: 'auto' },
        costUsd: 0.002,
        creditsUsd: 0.002,
      });
    },
  };
  const journal = new MemoryExecutionJournal();
  const builder = new BuilderService({ store, discovery: new MemoryDiscoveryStore(), gateway });
  const platformRuntime = new BotAgentRuntime({ gateway, journal });
  const bots = new BotService({
    store,
    builder,
    balanceUsd: () => 1,
    owner: (id) => (id === OWNER ? { userId: OWNER, plan: 'free', isVip: false } : null),
    ...(options.platform
      ? { platform: { enabled: () => true, answer: (input) => platformRuntime.answer(input) } }
      : {}),
    ...(options.draft
      ? {
          customers: (_channel, solutionId, visitorId, text, extra) =>
            runtimeRef!.notifyCustomer(solutionId, visitorId, text, extra),
          now: () => new Date(clock.now),
        }
      : {}),
  });
  await store.createSolution(
    solution(options.status, options.draft === true),
    {
      solutionId: 'bot-1',
      number: 1,
      config: defaultConfig('Лиса', 'ru'),
      createdAt: NOW.toISOString(),
    },
    [],
  );
  const channels = createTelegramChannelStore({ secret: 'test-secret' });
  const chats = createMemoryTelegramChatStore();
  const api = fakeTelegramBotApi({ [TOKEN]: { id: 111111111, username: 'shop_bot' } });
  const { channel, webhookSecret } = await channels.connect({
    userId: OWNER,
    solutionId: 'bot-1',
    telegramBotId: 111111111,
    username: 'shop_bot',
    token: TOKEN,
  });
  const logs: string[] = [];
  const sleeps: number[] = [];
  const notices: Array<{ channelId: string; code: string }> = [];
  const runtime = new TelegramChannelRuntime({
    notifyBroken: async (broken, code) => {
      notices.push({ channelId: broken.id, code });
    },
    webhookUrl: (id) => `https://ketner.test/api/telegram/channel/${id}`,
    ...(options.enabledFor ? { enabledFor: options.enabledFor } : {}),
    channels,
    chats,
    bots: () => bots,
    journal: () => journal,
    fetchImpl: api.fetchImpl,
    log: (line) => logs.push(line),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => clock.now,
    ...(options.siteLeads ? { siteLeads: options.siteLeads } : {}),
    ...(options.autoProcess === false ? { autoProcess: false } : {}),
  });
  runtimeRef = runtime;
  let nextUpdate = 1;
  const message = (
    body: Record<string, unknown>,
    chat: { id: number; type: string } = { id: 555, type: 'private' },
    updateId = nextUpdate++,
  ) => ({
    update_id: updateId,
    message: { message_id: updateId, chat, from: { id: chat.id }, ...body },
  });
  const send = async (update: unknown, secret: unknown = webhookSecret) => {
    const result = await runtime.receive(channel.id, secret, update);
    await runtime.idle();
    return result;
  };
  const executions = () =>
    [...journal.executions.values()].filter((item) => item.triggerKind === 'channel_event');
  const conversationMessages = async () => {
    const chat = await chats.get(channel.id, 555);
    return chat ? store.botHistory('bot-1', chat.conversationId, 100) : [];
  };
  return {
    store,
    journal,
    bots,
    channels,
    channel,
    chats,
    api,
    runtime,
    requests,
    logs,
    sleeps,
    message,
    send,
    executions,
    conversationMessages,
    webhookSecret,
    clock,
    notices,
    leads: async () => t_leads(store),
  };
}

async function t_leads(store: MemoryBuilderStore) {
  return store.listLeads(OWNER, 'bot-1', 50);
}

for (const platform of [false, true]) {
  const path = platform ? 'путь платформы' : 'прежний путь';

  test(`${path}: текст клиента — запись до 200, ответ модели в чат, одно исполнение, обращение засчитано`, async () => {
    const t = await setup({ platform });
    const result = await t.send(t.message({ text: 'Есть доставка?' }));
    assert.deepEqual(result, { status: 200, outcome: 'accepted' });

    assert.equal(t.api.sent.length, 1);
    assert.equal(t.api.sent[0]!.chatId, 555);
    assert.equal(t.api.sent[0]!.text, 'Ответ на: Есть доставка?');
    assert.deepEqual(
      t.api.sent[0]!.keyboard,
      ['Доставка', 'Цены', 'Оставить заявку'],
      'частые вопросы — кнопками',
    );

    const messages = await t.conversationMessages();
    assert.deepEqual(
      messages.map((item) => [item.role, item.content]),
      [
        ['user', 'Есть доставка?'],
        ['assistant', 'Ответ на: Есть доставка?'],
      ],
    );
    const conversation = await t.store.getConversation('bot-1', messages[0]!.conversationId);
    assert.equal(conversation?.visitorId, 'tg:555');

    const [execution, ...rest] = t.executions();
    assert.equal(rest.length, 0, 'одно исполнение на сообщение');
    assert.equal(execution!.status, 'succeeded');
    assert.equal(execution!.idempotencyKey, `tg:${t.channel.id}:1`);
    assert.equal(execution!.triggerRef, `conversation:${messages[0]!.conversationId}`);
    assert.ok(!JSON.stringify(execution!.inputMeta).includes('доставка'), 'текста в журнале нет');
    const effect = t.journal.effects.get(`${execution!.id}:${TELEGRAM_SEND_STEP}`);
    assert.equal(effect?.status, 'committed');

    const counted = await t.journal.countRequests(
      new Date(Date.now() - 60_000).toISOString(),
      new Date(Date.now() + 60_000).toISOString(),
      OWNER,
    );
    assert.deepEqual(counted, [{ userId: OWNER, count: 1 }]);
    assert.ok(t.channels.get(t.channel.id)!.lastOkAt, 'время последнего ответа на карточке');
  });

  test(`${path}: повтор того же update_id — второго ответа и второго исполнения нет`, async () => {
    const t = await setup({ platform });
    const update = t.message({ text: 'Сколько стоит?' });
    await t.send(update);
    const modelCalls = t.requests.length;
    assert.ok(modelCalls >= 1);
    assert.deepEqual(await t.send(update), { status: 200, outcome: 'duplicate' });
    assert.equal(t.api.sent.length, 1);
    assert.equal(t.executions().length, 1);
    assert.equal(t.requests.length, modelCalls, 'модель второй раз не вызывается');
    assert.equal((await t.conversationMessages()).length, 2);
  });
}

test('чужой или пустой секрет — 401, ничего не сохраняется и не отправляется', async () => {
  const t = await setup();
  assert.deepEqual(await t.send(t.message({ text: 'Привет' }), 'wrong'), { status: 401 });
  assert.deepEqual(await t.send(t.message({ text: 'Привет' }), null), { status: 401 });
  assert.deepEqual(await t.runtime.receive('tgc_nope', t.webhookSecret, {}), { status: 401 });
  assert.equal(t.executions().length, 0);
  assert.equal(t.api.sent.length, 0);
});

test('группа, супергруппа и канал — молча: ни ответа, ни модели, ни журнала, ни сообщения', async () => {
  const t = await setup();
  for (const type of ['group', 'supergroup', 'channel']) {
    const result = await t.send(t.message({ text: 'Всем привет' }, { id: -1001, type }));
    assert.deepEqual(result, { status: 200, outcome: 'ignored' });
  }
  assert.deepEqual(await t.send({ update_id: 99, edited_message: {} }), {
    status: 200,
    outcome: 'ignored',
  });
  assert.equal(t.executions().length, 0);
  assert.equal(t.api.sent.length, 0);
  assert.equal(t.requests.length, 0);
});

test('фото, голос, стикер — «понимаю только текст» без модели и без обращения', async () => {
  const t = await setup();
  const result = await t.send(t.message({ photo: [{ file_id: 'x' }] }));
  assert.deepEqual(result, { status: 200, outcome: 'replied_without_model' });
  assert.equal(t.api.sent.length, 1);
  assert.match(t.api.sent[0]!.text, /понимаю только текст/);
  assert.equal(t.requests.length, 0);
  assert.equal(t.executions().length, 0);
});

test('/start — новый диалог и приветствие с кнопками, без модели; дальше пишет в этот диалог', async () => {
  const t = await setup();
  await t.send(t.message({ text: 'Первый вопрос' }));
  const before = (await t.chats.get(t.channel.id, 555))!.conversationId;
  assert.deepEqual(await t.send(t.message({ text: '/start' })), {
    status: 200,
    outcome: 'replied_without_model',
  });
  assert.equal(t.api.sent.at(-1)!.text, 'Здравствуйте! Чем помочь?');
  assert.deepEqual(t.api.sent.at(-1)!.keyboard, ['Доставка', 'Цены', 'Оставить заявку']);
  const after = (await t.chats.get(t.channel.id, 555))!.conversationId;
  assert.notEqual(after, before, 'новый диалог');
  assert.equal(t.requests.length, 1, 'модель — только на первый вопрос');
  await t.send(t.message({ text: 'Второй вопрос' }));
  assert.equal((await t.chats.get(t.channel.id, 555))!.conversationId, after);
  assert.equal(t.executions().length, 2, '/start — не исполнение');
});

test('журнал не записал приём — 500, сообщение не сохранено; повтор Telegram — один ответ', async () => {
  const t = await setup();
  const enqueue = t.journal.enqueue.bind(t.journal);
  t.journal.enqueue = async () => {
    throw Object.assign(new Error('db down'), { code: 'ECONNREFUSED' });
  };
  const update = t.message({ text: 'Вы работаете?' });
  assert.deepEqual(await t.send(update), { status: 500 });
  assert.equal(t.api.sent.length, 0);
  assert.equal((await t.conversationMessages()).length, 0, 'сообщения без записи в журнал нет');

  t.journal.enqueue = enqueue;
  assert.deepEqual(await t.send(update), { status: 200, outcome: 'accepted' });
  assert.equal(t.api.sent.length, 1);
  assert.equal(t.executions().length, 1);
});

test('сообщение не сохранилось — приём отменён (500), повтор Telegram принимается заново', async () => {
  const t = await setup();
  const add = t.store.addBotMessage.bind(t.store);
  t.store.addBotMessage = async () => {
    throw new Error('store down');
  };
  const update = t.message({ text: 'Вы работаете?' });
  assert.deepEqual(await t.send(update), { status: 500 });
  assert.equal(t.executions().length, 0, 'принятое исполнение удалено');
  t.store.addBotMessage = add;
  assert.deepEqual(await t.send(update), { status: 200, outcome: 'accepted' });
  assert.equal(t.api.sent.length, 1);
});

test('процесс «умер» после 200: обход доводит исполнение, клиент получает один ответ; старое — без ответа', async () => {
  const t = await setup({ autoProcess: false });
  await t.send(t.message({ text: 'Ответьте, пожалуйста' }));
  assert.equal(t.api.sent.length, 0, 'обработка не началась');
  const [execution] = t.executions();
  assert.equal(execution!.status, 'queued');

  assert.equal(await t.runtime.sweep(), 0, 'свежее принятое обход не трогает');
  t.journal.queuedAt.set(execution!.id, Date.now() - 2 * 60_000);
  assert.equal(await t.runtime.sweep(), 1);
  assert.equal(await t.runtime.sweep(), 0, 'второй обход — ничего');
  assert.equal(t.api.sent.length, 1);
  assert.equal(t.api.sent[0]!.text, 'Ответ на: Ответьте, пожалуйста');
  assert.equal(t.executions()[0]!.status, 'succeeded');
  // Повторная обработка того же исполнения — ничего (claim только один раз).
  await t.runtime.process({
    id: execution!.id,
    userId: OWNER,
    solutionId: 'bot-1',
    solutionVersion: 1,
    triggerRef: execution!.triggerRef,
    idempotencyKey: execution!.idempotencyKey ?? null,
    inputMeta: execution!.inputMeta,
    queuedAt: new Date().toISOString(),
  });
  assert.equal(t.api.sent.length, 1);

  await t.send(t.message({ text: 'Старый вопрос' }));
  const stale = t.executions().find((item) => item.status === 'queued')!;
  t.journal.queuedAt.set(stale.id, Date.now() - 25 * 60 * 60 * 1000);
  await t.runtime.sweep();
  assert.equal(t.journal.executions.get(stale.id)!.status, 'cancelled');
  assert.equal(t.api.sent.length, 1, 'событию старше суток не отвечаем');
});

test('клиент заблокировал бота (403): отметка у чата, канал подключён; новое сообщение снимает её', async () => {
  const t = await setup();
  t.api.state.blockedChats.add(555);
  await t.send(t.message({ text: 'Вопрос' }));
  assert.equal(t.api.sent.length, 0);
  assert.ok((await t.chats.get(t.channel.id, 555))!.blockedAt);
  assert.equal(t.channels.get(t.channel.id)!.status, 'connected');
  const [execution] = t.executions();
  assert.equal(
    t.journal.effects.get(`${execution!.id}:${TELEGRAM_SEND_STEP}`)?.resultMeta.outcome,
    'forbidden',
  );

  t.api.state.blockedChats.delete(555);
  await t.send(t.message({ text: 'Я снова здесь' }));
  assert.equal((await t.chats.get(t.channel.id, 555))!.blockedAt, null);
  assert.equal(t.api.sent.length, 1);
});

test('токен отозван (401): канал token_invalid, дальше сообщения не обрабатываются', async () => {
  const t = await setup();
  t.api.state.revoked.add(TOKEN);
  await t.send(t.message({ text: 'Вопрос' }));
  const channel = t.channels.get(t.channel.id)!;
  assert.equal(channel.status, 'token_invalid');
  assert.equal(channel.lastErrorCode, 'unauthorized');
  assert.ok(t.logs.some((line) => /токен больше не действует/.test(line)));
  assert.ok(!t.logs.join('\n').includes(TOKEN));
  assert.deepEqual(await t.send(t.message({ text: 'Ещё вопрос' })), {
    status: 200,
    outcome: 'ignored',
  });
  assert.equal(t.executions().length, 1);
});

test('429: одна повторная отправка после retry_after; сетевая ошибка — без повтора', async () => {
  const t = await setup();
  t.api.state.rateLimited = 1;
  await t.send(t.message({ text: 'Вопрос' }));
  assert.deepEqual(t.sleeps, [1000]);
  assert.equal(t.api.sent.length, 1);

  t.api.state.down = true;
  const before = t.api.calls.length;
  await t.send(t.message({ text: 'Ещё' }));
  assert.equal(
    t.api.calls.slice(before).filter((call) => call.method === 'sendMessage').length,
    1,
    'исход неизвестен — второй отправки нет',
  );
  const last = t.executions().at(-1)!;
  assert.equal(
    t.journal.effects.get(`${last.id}:${TELEGRAM_SEND_STEP}`)?.resultMeta.outcome,
    'network',
  );
});

test('агент выключен: ответ без модели «оставьте имя и телефон», обращение не засчитано', async () => {
  const t = await setup({ status: 'paused' });
  await t.send(t.message({ text: 'Вопрос' }));
  assert.equal(t.requests.length, 0);
  assert.match(t.api.sent[0]!.text, /Оставьте имя и телефон/);
  assert.equal(t.executions()[0]!.status, 'succeeded');
  const counted = await t.journal.countRequests(
    new Date(Date.now() - 60_000).toISOString(),
    new Date(Date.now() + 60_000).toISOString(),
  );
  assert.deepEqual(counted, []);
});

test('длинное сообщение обрезается до лимита страницы бота', async () => {
  const t = await setup();
  await t.send(t.message({ text: 'а'.repeat(BOT_LIMITS.message + 500) }));
  const [user] = await t.conversationMessages();
  assert.equal(user!.content.length, BOT_LIMITS.message + 1);
  assert.ok(user!.content.endsWith('…'));
  assert.equal(t.executions()[0]!.inputMeta.truncated, true);
});

test('ссылка со страницы «Спасибо»: свой номер находит заявку, чужая карточка и текст — нет', async () => {
  const linked: Array<{ phone: string; conversationId: string }> = [];
  const siteLeads = {
    openTo: () => true,
    link: async (input: { phone: string; conversationId: string }) => void linked.push(input),
  };
  const t = await setup({ siteLeads });
  await t.send(t.message({ text: '/start lead' }));
  assert.match(t.api.sent.at(-1)!.text, /Нажмите «Поделиться номером»/);
  assert.equal(t.api.sent.at(-1)!.keyboard![0], 'Поделиться номером');
  assert.equal(t.requests.length, 0);
  await t.send(
    t.message({ contact: { phone_number: '+70000000000', user_id: 999 }, from: { id: 555 } }),
  );
  assert.match(t.api.sent.at(-1)!.text, /понимаю только текст/);
  await t.send(t.message({ text: '+70000000000', from: { id: 555 } }));
  assert.equal(linked.length, 0);
  const shared = { phone_number: '77011234567', user_id: 555 };
  assert.deepEqual(await t.send(t.message({ contact: shared, from: { id: 555 } })), {
    status: 200,
    outcome: 'accepted',
  });
  assert.equal(linked.length, 1);
  assert.equal(linked[0]!.phone, '+77011234567');
  assert.ok((await t.conversationMessages()).some((item) => item.content === '+77011234567'));
});

test('сценарии закрыты: «/start lead» — обычное приветствие, номер никуда не идёт', async () => {
  const t = await setup({
    siteLeads: { openTo: () => false, link: async () => assert.fail('закрыто') },
  });
  await t.send(t.message({ text: '/start lead' }));
  assert.doesNotMatch(t.api.sent.at(-1)!.text, /заявку на сайте/);
  await t.send(
    t.message({ contact: { phone_number: '77011234567', user_id: 555 }, from: { id: 555 } }),
  );
});

test('диалог заявки: «Оставить заявку» → имя → «Поделиться номером» → заявка тем же путём; без модели', async () => {
  const t = await setup();
  await t.send(t.message({ text: 'Сколько стоит доставка?' }));
  const modelCalls = t.requests.length;

  assert.deepEqual(await t.send(t.message({ text: 'Оставить заявку' })), {
    status: 200,
    outcome: 'lead_step',
  });
  assert.match(t.api.sent.at(-1)!.text, /Как к вам обращаться/);
  assert.deepEqual(t.api.sent.at(-1)!.keyboard, ['Нет, спасибо']);

  await t.send(t.message({ text: 'Анна', from: { id: 555, username: 'anna_shop' } }));
  assert.match(t.api.sent.at(-1)!.text, /Телефон или @ник/);
  assert.deepEqual(t.api.sent.at(-1)!.keyboard, [
    'Поделиться номером',
    '@anna_shop',
    'Нет, спасибо',
  ]);
  const askContact = t.api.calls.filter((call) => call.method === 'sendMessage').at(-1)!;
  const markup = askContact.body.reply_markup as {
    keyboard: Array<Array<Record<string, unknown>>>;
  };
  assert.equal(markup.keyboard[0]![0]!.request_contact, true);

  const created = await t.send(
    t.message({
      contact: { phone_number: '+77011234567', user_id: 555 },
      from: { id: 555 },
    }),
  );
  assert.deepEqual(created, { status: 200, outcome: 'lead_created' });
  assert.match(t.api.sent.at(-1)!.text, /Заявка передана/);
  const leads = await t.leads();
  assert.equal(leads.length, 1);
  assert.deepEqual(
    [leads[0]!.name, leads[0]!.contact, leads[0]!.question],
    ['Анна', '+77011234567', 'Сколько стоит доставка?'],
  );
  assert.equal(leads[0]!.conversationId, (await t.chats.get(t.channel.id, 555))!.conversationId);
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, null);
  assert.equal(t.requests.length, modelCalls, 'шаги формы — без модели');
  assert.equal(t.executions().length, 1, 'и без исполнений (не обращения)');
});

test('диалог заявки: чужой номер не принимается, @ник текстом — да; «Нет, спасибо» ничего не сохраняет', async () => {
  const t = await setup();
  await t.send(t.message({ text: 'Оставить заявку' }));
  await t.send(t.message({ text: 'Нет, спасибо' }));
  assert.match(t.api.sent.at(-1)!.text, /Хорошо/);
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, null);
  assert.equal((await t.leads()).length, 0);

  await t.send(t.message({ text: 'Оставить заявку' }));
  await t.send(t.message({ text: 'Борис' }));
  // Контакт другого человека (user_id не совпадает) — не принимается, вопрос повторяется.
  await t.send(
    t.message({ contact: { phone_number: '+70000000000', user_id: 999 }, from: { id: 555 } }),
  );
  assert.match(t.api.sent.at(-1)!.text, /Напишите телефон или @ник/);
  assert.equal((await t.leads()).length, 0);
  await t.send(t.message({ text: '@boris_k' }));
  const [lead] = await t.leads();
  assert.deepEqual([lead!.name, lead!.contact], ['Борис', '@boris_k']);
});

test('модель предлагает контакт (режим заявок, выключенный агент): диалог заявки начинается сам', async () => {
  const t = await setup({ status: 'paused' });
  await t.send(t.message({ text: 'Вы работаете?' }));
  assert.match(t.api.sent[0]!.text, /Оставьте имя и телефон/);
  assert.match(t.api.sent[1]!.text, /Как к вам обращаться/);
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, 'name');
  await t.send(t.message({ text: 'Вера' }));
  await t.send(t.message({ text: '+77010000000' }));
  assert.equal((await t.leads()).length, 1, 'клиент не теряется и у выключенного агента');
});

test('повтор Telegram шага формы (тот же update_id) — второго ответа и второй заявки нет', async () => {
  const t = await setup();
  await t.send(t.message({ text: 'Оставить заявку' }));
  await t.send(t.message({ text: 'Анна' }));
  const contact = t.message({ text: '+77011112233' });
  await t.send(contact);
  const sent = t.api.sent.length;
  assert.deepEqual(await t.send(contact), { status: 200, outcome: 'duplicate' });
  assert.equal(t.api.sent.length, sent);
  assert.equal((await t.leads()).length, 1);
});

test('частота: 21-е сообщение за 10 минут — одно предупреждение, дальше тишина; новое окно — снова отвечает', async () => {
  const t = await setup();
  for (let index = 0; index < 20; index += 1) await t.send(t.message({ text: `Вопрос ${index}` }));
  assert.equal(t.api.sent.length, 20);
  const modelCalls = t.requests.length;

  assert.deepEqual(await t.send(t.message({ text: 'Ещё' })), {
    status: 200,
    outcome: 'rate_limited',
  });
  assert.match(t.api.sent.at(-1)!.text, /Слишком много сообщений подряд/);
  await t.send(t.message({ text: 'И ещё' }));
  assert.equal(t.api.sent.length, 21, 'после предупреждения — тишина');
  assert.equal(t.requests.length, modelCalls, 'модель не вызывается');
  assert.equal(t.executions().length, 20, 'и обращений нет');

  // Другой чат того же бота отвечает как обычно.
  await t.send(t.message({ text: 'Привет' }, { id: 777, type: 'private' }));
  assert.equal(t.api.sent.at(-1)!.chatId, 777);

  t.clock.now += 10 * 60_000 + 1;
  await t.send(t.message({ text: 'Снова вопрос' }));
  assert.equal(t.api.sent.at(-1)!.text, 'Ответ на: Снова вопрос');
});

test('частота: заявок из одного чата не больше 5 в час', async () => {
  const t = await setup();
  for (let index = 0; index < 6; index += 1) {
    await t.send(t.message({ text: 'Оставить заявку' }));
    await t.send(t.message({ text: `Имя ${index}` }));
    await t.send(t.message({ text: `+7701000000${index}` }));
  }
  assert.equal((await t.leads()).length, 5);
  assert.match(t.api.sent.at(-1)!.text, /Заявок отсюда сейчас уже много/);
});

test('диалог начался сам, а клиент задаёт следующий вопрос — это не имя: агент отвечает, заявки нет', async () => {
  const t = await setup({
    reply: (request) =>
      String(request.messages.at(-1)?.content ?? '').includes('заказать')
        ? 'Уточню у сотрудника.\n[[CONTACT]]'
        : `Ответ на: ${request.messages.at(-1)?.content ?? ''}`,
  });
  await t.send(t.message({ text: 'Хочу заказать торт' }));
  assert.match(t.api.sent.at(-1)!.text, /Как к вам обращаться/, 'диалог начался сам');
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, 'name');

  const result = await t.send(t.message({ text: 'а доставка есть?' }));
  assert.deepEqual(result, { status: 200, outcome: 'accepted' });
  assert.equal(t.api.sent.at(-1)!.text, 'Ответ на: а доставка есть?');
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, null, 'диалог закрыт');
  assert.equal((await t.leads()).length, 0, 'вопрос не стал именем');
  assert.equal(t.executions().length, 2, 'вопрос — обычное обращение');

  // Имя по-прежнему принимается.
  await t.send(t.message({ text: 'Оставить заявку' }));
  await t.send(t.message({ text: 'Анна Петрова' }));
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadName, 'Анна Петрова');
});

test('похоже на имя: без «?», не больше 4 слов и 40 знаков', () => {
  for (const name of ['Анна', 'Иван Петров', 'Мария Ивановна Сидорова', 'ООО Ромашка']) {
    assert.equal(looksLikeName(name), true, name);
  }
  for (const other of [
    'а доставка есть?',
    'Сколько стоит?',
    'Мне нужно узнать про доставку завтра',
    'Анна-Мария Константинопольская-Задунайская',
  ]) {
    assert.equal(looksLikeName(other), false, other);
  }
});

test('токен отозван (401): одно уведомление владельцу, повторного нет', async () => {
  const t = await setup();
  t.api.state.revoked.add(TOKEN);
  await t.send(t.message({ text: 'Вопрос' }));
  await t.send(t.message({ text: 'Ещё вопрос' }));
  assert.deepEqual(t.notices, [{ channelId: t.channel.id, code: 'unauthorized' }]);
});

test('суточная проверка вебхука: свой адрес — ничего; чужой, пустой, 401 — token_invalid и одно уведомление', async () => {
  const url = (id: string) => `https://ketner.test/api/telegram/channel/${id}`;
  // Свой адрес — канал работает, уведомлений нет; повтор в течение суток — без запроса.
  const ok = await setup();
  ok.api.webhooks.set(TOKEN, { url: url(ok.channel.id), secret: 'x' });
  assert.equal(await ok.runtime.checkWebhooks(Date.now()), 0);
  const calls = ok.api.calls.length;
  assert.equal(await ok.runtime.checkWebhooks(Date.now() + 60_000), 0);
  assert.equal(ok.api.calls.length, calls, 'раз в сутки');
  assert.equal(ok.channels.get(ok.channel.id)!.status, 'connected');

  const cases: Array<[string, (t: Awaited<ReturnType<typeof setup>>) => void]> = [
    [
      'webhook_taken',
      (t) => t.api.webhooks.set(TOKEN, { url: 'https://other.example/hook', secret: 'y' }),
    ],
    ['webhook_removed', (t) => t.api.webhooks.delete(TOKEN)],
    ['unauthorized', (t) => t.api.state.revoked.add(TOKEN)],
  ];
  for (const [code, arrange] of cases) {
    const t = await setup();
    arrange(t);
    assert.equal(await t.runtime.checkWebhooks(Date.now()), 1, code);
    await t.runtime.idle();
    const channel = t.channels.get(t.channel.id)!;
    assert.deepEqual([channel.status, channel.lastErrorCode], ['token_invalid', code]);
    assert.deepEqual(t.notices, [{ channelId: t.channel.id, code }]);
    // Канал уже сломан — следующая проверка его не трогает и второго уведомления нет.
    assert.equal(await t.runtime.checkWebhooks(Date.now() + 2 * 24 * 60 * 60 * 1000), 0);
    assert.equal(t.notices.length, 1);
  }
});

test('суточная проверка: сеть недоступна — канал не трогается, проверка повторится; чужие аккаунты не проверяются', async () => {
  const t = await setup();
  t.api.state.down = true;
  assert.equal(await t.runtime.checkWebhooks(Date.now()), 0);
  assert.equal(t.channels.get(t.channel.id)!.status, 'connected');
  t.api.state.down = false;
  t.api.webhooks.delete(TOKEN);
  assert.equal(
    await t.runtime.checkWebhooks(Date.now() + 60_000),
    1,
    'без суточной паузы после сбоя',
  );

  const outside = await setup({ enabledFor: () => false });
  outside.api.webhooks.delete(TOKEN);
  assert.equal(await outside.runtime.checkWebhooks(Date.now()), 0);
  assert.equal(
    outside.api.calls.filter((call) => call.method === 'getWebhookInfo').length,
    0,
    'аккаунт вне пилота не проверяется',
  );
});

test('сообщение клиенту по записи агента (итог решения владельца): в чат разговора; блок и отключение — без отправки', async () => {
  const t = await setup();
  const check = { check: true };
  assert.equal(await t.runtime.notifyCustomer('bot-1', 'tg:555', '', check), 'can_send');
  assert.equal(t.api.sent.length, 0, 'проверка ничего не отправляет');
  assert.equal(await t.runtime.notifyCustomer('bot-1', 'tg:555', 'Запись подтверждена'), 'sent');
  assert.deepEqual(
    t.api.sent.map((item) => [item.chatId, item.text]),
    [[555, 'Запись подтверждена']],
  );
  assert.equal(await t.runtime.notifyCustomer('bot-x', 'tg:555', 'x'), 'no_channel');
  assert.equal(await t.runtime.notifyCustomer('bot-1', 'v_abc', 'x'), 'no_channel');
  // 403: клиент заблокировал бота — отметка у чата, дальше не пытаемся.
  t.api.state.blockedChats.add(555);
  await t.send(t.message({ text: 'Вопрос' }));
  assert.equal(await t.runtime.notifyCustomer('bot-1', 'tg:555', 'x'), 'blocked');
  // Канал не в пилоте — не отправляется.
  const off = await setup({ enabledFor: () => false });
  assert.equal(await off.runtime.notifyCustomer('bot-1', 'tg:555', 'x'), 'no_channel');
  assert.equal(off.api.sent.length, 0);
});

test('«Ответить самому»: агент молчит, исполнение отменено без обращения, диалог заявки прерван', async () => {
  const t = await setup();
  await t.send(t.message({ text: 'Сколько стоит доставка?' }));
  await t.send(t.message({ text: 'Оставить заявку' }));
  const chat = (await t.chats.get(t.channel.id, 555))!;
  assert.equal(chat.leadStep, 'name');
  const taken = await t.bots.takeOver(OWNER, 'bot-1', chat.conversationId);
  assert.ok(taken.ok);
  const modelCalls = t.requests.length;
  const sentBefore = t.api.sent.length;

  // «Анна» — похоже на имя, но разговор ведёт человек: не шаг формы, а сообщение владельцу.
  assert.deepEqual(await t.send(t.message({ text: 'Анна' })), {
    status: 200,
    outcome: 'accepted',
  });
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, null);
  assert.equal(t.requests.length, modelCalls, 'модель не вызывается');
  assert.equal(t.api.sent.length, sentBefore, 'бот ничего не отправляет');
  const last = t.executions().at(-1)!;
  assert.deepEqual(
    [last.status, last.stopReason, last.outputMeta.skipped],
    ['cancelled', 'cancelled', 'owner_takeover'],
  );
  assert.equal((await t.leads()).length, 0);
  assert.equal((await t.conversationMessages()).at(-1)?.content, 'Анна');
  const counted = await t.journal.countRequests(
    new Date(Date.now() - 60_000).toISOString(),
    new Date(Date.now() + 60_000).toISOString(),
  );
  assert.equal(counted[0]?.count, 1, 'засчитан только первый ответ агента');

  // Вернуть агенту — следующий вопрос снова получает ответ агента.
  await t.bots.release(OWNER, 'bot-1', chat.conversationId);
  await t.send(t.message({ text: 'А самовывоз есть?' }));
  assert.equal(t.requests.length, modelCalls + 1);
  assert.match(t.api.sent.at(-1)!.text, /А самовывоз есть\?/);
});

test('«Черновик»: клиенту «Ответ проверяет сотрудник», обращение засчитано; срок — диалог заявки', async () => {
  const t = await setup({ draft: true });
  await t.send(t.message({ text: 'Сколько стоит доставка?' }));
  assert.equal(t.requests.length, 1, 'модель работала');
  assert.deepEqual(
    t.api.sent.map((item) => item.text),
    ['Ответ проверяет сотрудник, пришлём сюда.'],
  );
  const last = t.executions().at(-1)!;
  assert.deepEqual([last.status, last.stopReason], ['succeeded', 'answer']);
  const counted = await t.journal.countRequests(
    new Date(t.clock.now - 60_000).toISOString(),
    new Date(t.clock.now + 60_000).toISOString(),
  );
  assert.equal(counted[0]?.count, 1, 'обращение засчитано');
  // Ответ агента в разговор не попал; диалог заявки не начат.
  assert.deepEqual(
    (await t.conversationMessages()).map((item) => item.content),
    ['Сколько стоит доставка?'],
  );
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, null);

  // Второй вопрос в течение часа — «проверяет» не повторяется.
  t.clock.now += 60_000;
  await t.send(t.message({ text: 'А самовывоз?' }));
  assert.equal(t.api.sent.length, 1);

  // Срок вышел: предложение контакта и сразу диалог заявки (имя → телефон).
  t.clock.now += 15 * 60_000;
  assert.equal(await t.bots.expireDrafts(), 1);
  await t.runtime.idle();
  assert.deepEqual(
    t.api.sent.slice(1).map((item) => item.text),
    [
      'Сотрудник не успел проверить ответ. Оставьте контакт — вам ответят.',
      'Оставьте контакт — вам ответят. Как к вам обращаться?',
    ],
  );
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, 'name');
});

test('«Черновик»: «Отправить» с формой — ответ в чат и диалог заявки; без формы — только ответ', async () => {
  const t = await setup({
    draft: true,
    reply: (request) =>
      String(request.messages.at(-1)?.content).includes('человек')
        ? 'Передам менеджеру. [[CONTACT]]'
        : 'Доставка 300 ₽.',
  });
  await t.send(t.message({ text: 'Сколько стоит доставка?' }));
  const chat = (await t.chats.get(t.channel.id, 555))!;
  const first = (await t.store.pendingDraft('bot-1', chat.conversationId))!;
  const sent = await t.bots.decideDraft(OWNER, first.id, { kind: 'send' });
  assert.ok(sent.ok);
  assert.equal(sent.message.delivery, 'sent');
  assert.equal(t.api.sent.at(-1)!.text, 'Доставка 300 ₽.');
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, null);

  t.clock.now += 61 * 60_000;
  await t.send(t.message({ text: 'Позовите человека' }));
  const second = (await t.store.pendingDraft('bot-1', chat.conversationId))!;
  assert.equal(second.offerContact, true);
  const offered = await t.bots.decideDraft(OWNER, second.id, { kind: 'send' });
  assert.ok(offered.ok);
  await t.runtime.idle();
  assert.equal((await t.chats.get(t.channel.id, 555))!.leadStep, 'name');
});
