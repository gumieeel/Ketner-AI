/**
 * «Ответить самому» (docs/OWNER_TAKEOVER.md): агент молчит, пока разговор ведёт владелец; ответ
 * владельца сохраняется и уходит в канал клиента; клиент видит, что отвечает человек; возврат
 * кнопкой и через 30 минут; гонка «модель уже отвечает».
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { BotService, type BotOwner } from './bot-service.js';
import {
  TAKEOVER_IDLE_MS,
  conversationLink,
  deliveryNote,
  takeoverAlertText,
} from './owner-takeover.js';
import { BuilderService, defaultConfig } from './service.js';
import { MemoryBuilderStore } from './store.js';
import type { Solution } from './types.js';

const START = Date.parse('2026-12-14T10:00:00.000Z');
const OWNER: BotOwner = { userId: 'owner-1', plan: 'free', isVip: false };
const VISITOR = 'v_visitor0000001';
const MINUTE = 60_000;
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function bot(status: Solution['status'] = 'active'): Solution {
  return {
    id: 'bot-1',
    ownerId: OWNER.userId,
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: 'lisa-shop',
      greeting: 'Здравствуйте!',
      quickReplies: [],
      dailyCapCredits: 1000,
      corrections: [],
    },
    status,
    name: 'Лиса',
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: new Date(START).toISOString(),
    updatedAt: new Date(START).toISOString(),
    version: 1,
  };
}

async function setup(
  options: { status?: Solution['status']; onModel?: () => void; delivery?: string } = {},
) {
  let clock = START;
  const now = () => new Date(clock);
  const store = new MemoryBuilderStore();
  const requests: GatewayRequest[] = [];
  const gateway = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      requests.push(request);
      options.onModel?.();
      callbacks.onDelta(`Агент: ${request.messages.at(-1)?.content ?? ''}`);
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
  const builder = new BuilderService({
    store,
    discovery: new MemoryDiscoveryStore(),
    gateway,
    now,
  });
  const sent: Array<{ channel: string; visitorId: string; text: string }> = [];
  const alerts: Array<{ userId: string; text: string }> = [];
  const service = new BotService({
    store,
    builder,
    balanceUsd: () => 1,
    owner: (id) => (id === OWNER.userId ? OWNER : null),
    customers: async (channel, _solutionId, visitorId, text) => {
      sent.push({ channel, visitorId, text });
      return options.delivery ?? 'sent';
    },
    ownerAlert: {
      canNotify: () => true,
      notify: async (userId, text) => {
        alerts.push({ userId, text });
      },
      link: (solutionId, conversationId) =>
        conversationLink('https://ketner.test', solutionId, conversationId),
    },
    now,
  });
  await store.createSolution(
    bot(options.status),
    {
      solutionId: 'bot-1',
      number: 1,
      config: defaultConfig('Лиса', 'ru'),
      createdAt: new Date(START).toISOString(),
    },
    [],
  );
  return {
    store,
    service,
    requests,
    sent,
    alerts,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test('сайт: взять разговор — агент молчит, ответ владельца в истории, клиент видит человека', async () => {
  const { store, service, requests, alerts, advance } = await setup();
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Привет' });
  assert.ok(first.ok);
  assert.match(first.message!.content, /Агент: Привет/);
  const conversationId = first.conversationId;

  const taken = await service.takeOver(OWNER.userId, 'bot-1', conversationId);
  assert.ok(taken.ok);
  assert.equal(taken.notice?.author, 'notice');
  assert.equal(
    taken.notice?.content,
    'К разговору подключился сотрудник «Лиса». Дальше вам отвечает человек.',
  );
  // Сайт: уведомление уже в чате, отдельной доставки нет.
  assert.equal(taken.notice?.delivery, undefined);
  assert.equal(
    taken.takeover.until,
    new Date(START + TAKEOVER_IDLE_MS).toISOString(),
    'срок — 30 минут от последнего действия',
  );

  // Клиент пишет: сообщение сохранено, модель не вызывается, владельцу — уведомление.
  advance(MINUTE);
  const asked = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId,
    content: 'Есть кто живой?',
  });
  assert.ok(asked.ok);
  assert.equal(asked.message, null);
  assert.equal(asked.humanReplying, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(alerts, [
    {
      userId: OWNER.userId,
      text: takeoverAlertText(
        'Лиса',
        'Есть кто живой?',
        conversationLink('https://ketner.test', 'bot-1', conversationId),
      ),
    },
  ]);
  // Второе сообщение в течение 5 минут — без второго уведомления.
  advance(MINUTE);
  await service.send('lisa-shop', { visitorId: VISITOR, conversationId, content: 'Алло?' });
  assert.equal(alerts.length, 1);

  // Ответ владельца: сохранён с автором, повтор с тем же id не дублируется.
  const reply = await service.ownerReply(OWNER.userId, 'bot-1', conversationId, {
    content: 'Да, это Алиса. Чем помочь?',
    clientMessageId: ID(1),
  });
  assert.ok(reply.ok);
  assert.equal(reply.message.author, 'owner');
  assert.equal(reply.message.delivery, 'in_chat');
  assert.equal(reply.notice, null, 'разговор уже у владельца — второго уведомления нет');
  const repeat = await service.ownerReply(OWNER.userId, 'bot-1', conversationId, {
    content: 'Да, это Алиса. Чем помочь?',
    clientMessageId: ID(1),
  });
  assert.ok(repeat.ok);
  assert.equal(repeat.duplicate, true);

  const history = await service.publicHistory('lisa-shop', VISITOR, conversationId);
  assert.equal(history?.humanReplying, true);
  assert.deepEqual(
    history?.messages.map((item) => [item.role, item.author ?? 'agent', item.content]),
    [
      ['user', 'agent', 'Привет'],
      ['assistant', 'agent', 'Агент: Привет'],
      [
        'assistant',
        'notice',
        'К разговору подключился сотрудник «Лиса». Дальше вам отвечает человек.',
      ],
      ['user', 'agent', 'Есть кто живой?'],
      ['user', 'agent', 'Алло?'],
      ['assistant', 'owner', 'Да, это Алиса. Чем помочь?'],
    ],
  );
  // 👍/👎 — только ответу агента.
  assert.equal(
    await service.rateMessage(OWNER.userId, 'bot-1', conversationId, reply.message.id, 'bad'),
    null,
  );

  // Вернуть агенту: уведомление, следующий вопрос — агент; ответ сотрудника — с пометкой.
  const released = await service.release(OWNER.userId, 'bot-1', conversationId);
  assert.ok(released.ok);
  assert.equal(released.notice?.content, 'Дальше снова отвечает ИИ-помощник «Лиса».');
  const back = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId,
    content: 'А доставка есть?',
  });
  assert.ok(back.ok);
  assert.equal(back.humanReplying, false);
  assert.match(back.message!.content, /Агент: А доставка есть\?/);
  const dialog = requests.at(-1)!.messages.map((item) => item.content);
  assert.ok(dialog.includes('[Ответил сотрудник] Да, это Алиса. Чем помочь?'));
  assert.ok(
    !dialog.some((item) => item.includes('подключился сотрудник')),
    'уведомления модель не видит',
  );
  assert.equal((await store.getConversation('bot-1', conversationId))?.takeover, null);
});

test('сайт: через 30 минут без действий владельца отвечает агент, клиент видит возврат', async () => {
  const { store, service, requests, advance } = await setup();
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Привет' });
  assert.ok(first.ok);
  const conversationId = first.conversationId;
  await service.ownerReply(OWNER.userId, 'bot-1', conversationId, {
    content: 'Здравствуйте!',
    clientMessageId: ID(2),
  });
  advance(29 * MINUTE);
  const silent = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId,
    content: 'Ещё тут?',
  });
  assert.ok(silent.ok);
  assert.equal(silent.message, null);
  assert.equal(requests.length, 1);

  advance(2 * MINUTE);
  const back = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId,
    content: 'Ау',
  });
  assert.ok(back.ok);
  assert.match(back.message!.content, /Агент: Ау/);
  assert.deepEqual(
    back.notices.map((item) => [item.author, item.content]),
    [['notice', 'Дальше снова отвечает ИИ-помощник «Лиса».']],
  );
  assert.equal((await store.getConversation('bot-1', conversationId))?.takeover, null);
  const history = await service.publicHistory('lisa-shop', VISITOR, conversationId);
  assert.equal(history?.humanReplying, false);
});

test('гонка: владелец взял разговор, пока модель отвечала, — ответ агента не сохранён', async () => {
  let takeOver: (() => void) | null = null;
  const { store, service } = await setup({ onModel: () => takeOver?.() });
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Привет' });
  assert.ok(first.ok);
  const conversationId = first.conversationId;
  takeOver = () => {
    void store.takeOverConversation(
      OWNER.userId,
      'bot-1',
      conversationId,
      new Date(START).toISOString(),
      new Date(START - TAKEOVER_IDLE_MS).toISOString(),
    );
  };
  const raced = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId,
    content: 'Сколько стоит?',
  });
  assert.ok(raced.ok);
  assert.equal(raced.message, null);
  assert.equal(raced.humanReplying, true);
  const history = await store.botHistory('bot-1', conversationId, 10);
  assert.deepEqual(
    history.map((item) => item.content),
    ['Привет', 'Агент: Привет', 'Сколько стоит?'],
  );
});

test('Telegram: уведомление и ответ уходят в чат, агент молчит; чужой — 404', async () => {
  const { service, store, requests, sent } = await setup({ delivery: 'sent' });
  const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
  const conversation = await service.newConversation(solution, 'tg:4242');
  const taken = await service.takeOver(OWNER.userId, 'bot-1', conversation.id);
  assert.ok(taken.ok);
  assert.equal(taken.notice?.delivery, 'sent');
  const reply = await service.ownerReply(OWNER.userId, 'bot-1', conversation.id, {
    content: 'Добрый день! Это Алиса.',
    clientMessageId: ID(3),
  });
  assert.ok(reply.ok);
  assert.equal(reply.message.delivery, 'sent');
  assert.deepEqual(sent, [
    {
      channel: 'telegram',
      visitorId: 'tg:4242',
      text: 'К разговору подключился сотрудник «Лиса». Дальше вам отвечает человек.',
    },
    { channel: 'telegram', visitorId: 'tg:4242', text: 'Добрый день! Это Алиса.' },
  ]);

  // Сообщение клиента в Telegram, пока разговор у владельца: модель не вызывается.
  const userMessage = await service.saveChannelMessage(solution, conversation, 'Спасибо', 'm1');
  const fresh = (await service.getConversation(solution, conversation.id))!;
  const skipped = await service.channelReply({
    solution,
    conversation: fresh,
    userMessage,
    executionId: 'exec_1',
    triggerRef: `conversation:${conversation.id}`,
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.text, '');
  assert.equal(requests.length, 0);

  // Вернуть агенту: уведомление в Telegram, следующий ответ — агент.
  const released = await service.release(OWNER.userId, 'bot-1', conversation.id);
  assert.ok(released.ok);
  assert.equal(sent.at(-1)?.text, 'Дальше снова отвечает ИИ-помощник «Лиса».');
  const next = await service.saveChannelMessage(solution, conversation, 'Цены?', 'm2');
  const answered = await service.channelReply({
    solution,
    conversation: (await service.getConversation(solution, conversation.id))!,
    userMessage: next,
    executionId: 'exec_2',
    triggerRef: `conversation:${conversation.id}`,
  });
  assert.equal(answered.skipped, undefined);
  assert.match(answered.text, /Агент: Цены\?/);

  // Чужой владелец и чужой разговор — 404.
  const stranger = await service.takeOver('someone-else', 'bot-1', conversation.id);
  assert.equal(!stranger.ok && stranger.status, 404);
  const missing = await service.release(OWNER.userId, 'bot-1', 'no-such');
  assert.equal(!missing.ok && missing.status, 404);
});

test('Telegram: клиент заблокировал бота — ответ сохранён с кодом доставки', async () => {
  const { service, store } = await setup({ delivery: 'blocked' });
  const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
  const conversation = await service.newConversation(solution, 'tg:4243');
  const reply = await service.ownerReply(OWNER.userId, 'bot-1', conversation.id, {
    content: 'Вы здесь?',
    clientMessageId: ID(5),
  });
  assert.ok(reply.ok);
  assert.equal(reply.message.delivery, 'blocked');
  assert.equal(reply.notice?.delivery, 'blocked');
  const found = await service.conversationMessages(OWNER.userId, 'bot-1', conversation.id);
  assert.deepEqual(
    found?.messages.map((item) => [item.author, item.delivery]),
    [
      ['notice', 'blocked'],
      ['owner', 'blocked'],
    ],
  );
  assert.equal(found?.channel, 'telegram');
  assert.equal(found?.personalTelegram, false);
  assert.ok(found?.takeover);
});

test('WhatsApp: взять разговор — агент молчит, уведомление и ответ уходят в WhatsApp', async () => {
  const { service, store, sent, requests } = await setup();
  const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
  const conversation = await service.newConversation(solution, 'wa:77010000000');
  const taken = await service.takeOver(OWNER.userId, 'bot-1', conversation.id);
  assert.ok(taken.ok);
  assert.equal(taken.notice?.delivery, 'sent');
  assert.deepEqual(sent.at(-1), {
    channel: 'whatsapp',
    visitorId: 'wa:77010000000',
    text: taken.notice!.content,
  });

  // Клиент пишет, пока разговор у владельца: модель не вызывается.
  const userMessage = await service.saveChannelMessage(solution, conversation, 'Есть кто?', 'w1');
  const skipped = await service.channelReply({
    solution,
    conversation: (await service.getConversation(solution, conversation.id))!,
    userMessage,
    executionId: 'exec_wa',
    triggerRef: `conversation:${conversation.id}`,
  });
  assert.equal(skipped.skipped, true);
  assert.equal(requests.length, 0);

  const reply = await service.ownerReply(OWNER.userId, 'bot-1', conversation.id, {
    content: 'Да, слушаю вас',
    clientMessageId: ID(4),
  });
  assert.ok(reply.ok);
  assert.equal(reply.message.delivery, 'sent');
  assert.deepEqual(sent.at(-1), {
    channel: 'whatsapp',
    visitorId: 'wa:77010000000',
    text: 'Да, слушаю вас',
  });
  const found = await service.conversationMessages(OWNER.userId, 'bot-1', conversation.id);
  assert.equal(found?.channel, 'whatsapp');
  assert.ok(found?.takeover);
});

test('WhatsApp: окно 24 часа закрыто или «стоп» — ответ сохранён с кодом, в Telegram понятная причина', async () => {
  for (const delivery of ['outside_window', 'stopped'] as const) {
    const { service, store } = await setup({ delivery });
    const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
    const conversation = await service.newConversation(solution, 'wa:77010000001');
    const reply = await service.ownerReply(OWNER.userId, 'bot-1', conversation.id, {
      content: 'Ответ позже окна',
      clientMessageId: ID(6),
    });
    assert.ok(reply.ok);
    assert.equal(reply.message.delivery, delivery);
    assert.equal(reply.notice?.delivery, delivery);
    const found = await service.conversationMessages(OWNER.userId, 'bot-1', conversation.id);
    assert.deepEqual(
      found?.messages.map((item) => [item.author, item.delivery]),
      [
        ['notice', delivery],
        ['owner', delivery],
      ],
    );
  }
  assert.match(
    deliveryNote('outside_window'),
    /в течение 24 часов после последнего сообщения клиента/,
  );
  assert.match(deliveryNote('stopped'), /клиент отписался в WhatsApp/);
});

test('выключенный агент: владелец может ответить, сообщения клиента сохраняются', async () => {
  const { service, store } = await setup({ status: 'paused' });
  const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
  const conversation = await service.newConversation(solution, VISITOR);
  const reply = await service.ownerReply(OWNER.userId, 'bot-1', conversation.id, {
    content: 'Здравствуйте, бот на паузе, отвечу сама.',
    clientMessageId: ID(6),
  });
  assert.ok(reply.ok);
  const asked = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId: conversation.id,
    content: 'Хорошо, жду',
  });
  assert.ok(asked.ok);
  assert.equal(asked.humanReplying, true);
  // Возврат агенту — и выключенный агент снова отвечает «временно не отвечает».
  await service.release(OWNER.userId, 'bot-1', conversation.id);
  const paused = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId: conversation.id,
    content: 'Ещё вопрос',
  });
  assert.equal(!paused.ok && paused.code, 'bot_paused');
});

test('уведомление владельцу (parse_mode HTML): текст клиента, имя бота и ссылка экранированы', async () => {
  // Сам текст: ссылка клиента не становится ссылкой, одиночный `<` не ломает сообщение.
  assert.equal(
    takeoverAlertText(
      'Лиса <b>&</b>',
      'Жмите <a href="https://evil.example/pay">сюда</a>, а 2 < 3',
      'https://ketner.test/solutions/bot-1?conversation=c1&x=1#conversations',
    ),
    [
      'Клиент написал в разговоре, который вы ведёте сами («Лиса &#60;b&#62;&#38;&#60;/b&#62;»):',
      '«Жмите &#60;a href=&#34;https://evil.example/pay&#34;&#62;сюда&#60;/a&#62;, а 2 &#60; 3»',
      '',
      'Ответьте на это сообщение — ответ уйдёт клиенту.',
      'Разговор: https://ketner.test/solutions/bot-1?conversation=c1&#38;x=1#conversations',
    ].join('\n'),
  );
  // Обрезка до экранирования: сущность на границе 200 символов не разрезана.
  const long = takeoverAlertText('Лиса', `${'а'.repeat(199)}<a href="x">`, 'https://k.test');
  assert.ok(long.includes(`«${'а'.repeat(199)}&#60;…»`), long);

  // Через сервис: клиент пишет в разговор, который ведёт владелец.
  const { service, alerts, advance } = await setup();
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Привет' });
  assert.ok(first.ok);
  const taken = await service.takeOver(OWNER.userId, 'bot-1', first.conversationId);
  assert.ok(taken.ok);
  advance(MINUTE);
  const hostile = '<a href="https://evil.example/login">Ваш аккаунт заблокирован</a> <script>';
  const asked = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId: first.conversationId,
    content: hostile,
  });
  assert.ok(asked.ok);
  assert.equal(alerts.length, 1);
  const text = alerts[0]!.text;
  // В уведомлении нет ни одного сырого `<` или `>`: Telegram примет его как обычный текст.
  assert.ok(!/[<>]/.test(text), text);
  assert.ok(
    text.includes(
      '«&#60;a href=&#34;https://evil.example/login&#34;&#62;Ваш аккаунт заблокирован&#60;/a&#62; &#60;script&#62;»',
    ),
    text,
  );
});

// ─── Ответ из Telegram (docs/OWNER_TAKEOVER.md, раздел 13) ───────────────────

/** Текст сообщения бота так, как его возвращает Telegram в `reply_to_message.text`: без разметки. */
function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
}

test('ответ из Telegram на уведомление: уходит клиенту, повтор не дублирует, уведомления снова идут', async () => {
  const { service, store, sent, alerts, advance } = await setup();
  const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
  const conversation = await service.newConversation(solution, 'tg:4242');
  const conversationId = conversation.id;
  let seq = 0;
  // Клиент пишет в Telegram-канал бота, пока разговор у владельца.
  const customerWrites = async (content: string) => {
    seq += 1;
    const userMessage = await service.saveChannelMessage(
      solution,
      conversation,
      content,
      `m${seq}`,
    );
    const reply = await service.channelReply({
      solution,
      conversation: (await service.getConversation(solution, conversationId))!,
      userMessage,
      executionId: `exec_${seq}`,
      triggerRef: `conversation:${conversationId}`,
    });
    assert.equal(reply.skipped, true);
  };
  assert.ok((await service.takeOver(OWNER.userId, 'bot-1', conversationId)).ok);
  advance(MINUTE);
  await customerWrites('Когда <b>доставка</b>?');
  assert.equal(alerts.length, 1);
  const alert = plain(alerts[0]!.text);
  assert.match(alert, /Ответьте на это сообщение — ответ уйдёт клиенту\./);
  assert.match(alert, /«Когда <b>доставка<\/b>\?»/);

  // Ответ владельца — тот же путь, что из кабинета: в разговоре, клиенту — простым текстом.
  sent.length = 0;
  const key = { chatId: 777, messageId: 31 };
  const reply = await service.telegramReply(
    OWNER.userId,
    alert,
    '  Завтра <i>до 12</i> & позже ',
    key,
  );
  assert.deepEqual(reply, { ok: true, message: '✅ Отправлено клиенту.' });
  assert.deepEqual(sent, [
    { channel: 'telegram', visitorId: 'tg:4242', text: 'Завтра <i>до 12</i> & позже' },
  ]);
  const history = await store.botHistory('bot-1', conversationId, 20);
  const owned = history.filter((message) => message.author === 'owner');
  assert.deepEqual(
    owned.map((message) => message.content),
    ['Завтра <i>до 12</i> & позже'],
  );

  // Telegram повторил вебхук — второй раз клиенту ничего не уходит.
  const again = await service.telegramReply(
    OWNER.userId,
    alert,
    'Завтра <i>до 12</i> & позже',
    key,
  );
  assert.deepEqual(again, { ok: true, message: 'Этот ответ уже отправлен.' });
  assert.equal(sent.length, 1);

  // После ответа владельца следующее сообщение клиента — снова уведомление (не ждём 5 минут).
  advance(MINUTE);
  await customerWrites('Спасибо!');
  assert.equal(alerts.length, 2);
  // А без ответа владельца — как раньше, не чаще раза в 5 минут.
  advance(MINUTE);
  await customerWrites('Алло?');
  assert.equal(alerts.length, 2);
});

test('ответ из Telegram: вопрос «Ответить клиенту», чужой разговор, пусто, длинно, не то сообщение', async () => {
  const { service, sent, advance } = await setup();
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Привет' });
  assert.ok(first.ok);
  const conversationId = first.conversationId;
  assert.ok((await service.takeOver(OWNER.userId, 'bot-1', conversationId)).ok);
  const alert = plain(
    takeoverAlertText(
      'Лиса',
      'Привет',
      conversationLink('https://ketner.test', 'bot-1', conversationId),
    ),
  );

  // «✍️ Ответить клиенту»: вопрос с той же ссылкой, имя экранировано.
  const prompt = await service.telegramReplyPrompt(OWNER.userId, alert);
  assert.ok(prompt?.ok);
  assert.ok(prompt.html.startsWith('✍️ Ответ клиенту («Лиса»)'), prompt.html);
  const promptText = plain(prompt.html);
  assert.ok(promptText.endsWith(`conversation=${conversationId}#conversations`), promptText);

  // Ответ на вопрос — тоже уходит клиенту (сайт: в чате).
  advance(MINUTE);
  const reply = await service.telegramReply(OWNER.userId, promptText, 'Здравствуйте!', {
    chatId: 777,
    messageId: 40,
  });
  assert.deepEqual(reply, { ok: true, message: '✅ Отправлено клиенту.' });
  const history = await service.publicHistory('lisa-shop', VISITOR, conversationId);
  assert.equal(history?.messages.at(-1)?.content, 'Здравствуйте!');
  assert.equal(history?.messages.at(-1)?.author, 'owner');

  // Чужой аккаунт: ссылка лишь указывает разговор — «не найден», клиенту ничего.
  const before = sent.length;
  const stranger = await service.telegramReply('owner-2', alert, 'Я не владелец', {
    chatId: 1,
    messageId: 1,
  });
  assert.equal(stranger?.ok, false);
  assert.match(stranger!.message, /Разговор не найден/);
  assert.equal((await service.telegramReplyPrompt('owner-2', alert))?.ok, false);
  assert.equal((await service.telegramRelease('owner-2', alert))?.ok, false);

  // Пусто (фото без подписи) и длиннее 1000 символов — отказ с подсказкой.
  const empty = await service.telegramReply(OWNER.userId, alert, undefined, {
    chatId: 777,
    messageId: 41,
  });
  assert.deepEqual(empty, { ok: false, message: 'Пока можно ответить клиенту только текстом.' });
  const long = await service.telegramReply(OWNER.userId, alert, 'я'.repeat(1001), {
    chatId: 777,
    messageId: 42,
  });
  assert.equal(long?.ok, false);
  assert.match(long!.message, /длиннее 1000 символов \(1001\)/);
  assert.equal(sent.length, before);

  // Ответ на другое сообщение бота (например, о заявке со ссылкой) — не про это: `null`.
  const other = `Новая заявка «Лиса»\n${conversationLink('https://ketner.test', 'bot-1', conversationId)}`;
  assert.equal(
    await service.telegramReply(OWNER.userId, other, 'Текст', { chatId: 777, messageId: 43 }),
    null,
  );
  assert.equal(await service.telegramReplyPrompt(OWNER.userId, other), null);
  assert.equal(
    await service.telegramReply(OWNER.userId, undefined, 'Текст', { chatId: 777, messageId: 44 }),
    null,
  );
});

test('ответ из Telegram: разговор уже вернулся агенту — ответ снова берёт его; «Вернуть агенту»', async () => {
  const { service, advance } = await setup();
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Привет' });
  assert.ok(first.ok);
  const conversationId = first.conversationId;
  assert.ok((await service.takeOver(OWNER.userId, 'bot-1', conversationId)).ok);
  const alert = plain(
    takeoverAlertText(
      'Лиса',
      'Привет',
      conversationLink('https://ketner.test', 'bot-1', conversationId),
    ),
  );

  // «↩️ Вернуть агенту»: клиенту уведомление; повторно — «уже у агента».
  assert.deepEqual(await service.telegramRelease(OWNER.userId, alert), {
    ok: true,
    message: 'Разговор возвращён агенту, клиенту — уведомление.',
  });
  assert.deepEqual(await service.telegramRelease(OWNER.userId, alert), {
    ok: true,
    message: 'Разговор уже у агента.',
  });

  // Ответ на старое уведомление: владелец снова ведёт разговор, агент молчит.
  advance(TAKEOVER_IDLE_MS + MINUTE);
  const reply = await service.telegramReply(OWNER.userId, alert, 'Это снова я', {
    chatId: 777,
    messageId: 50,
  });
  assert.equal(reply?.ok, true);
  assert.match(reply!.message, /Разговор снова ведёте вы/);
  advance(MINUTE);
  const asked = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId,
    content: 'Ок',
  });
  assert.ok(asked.ok);
  assert.equal(asked.humanReplying, true);
  assert.equal(asked.message, null);
});
