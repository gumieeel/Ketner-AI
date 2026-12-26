import assert from 'node:assert/strict';
import test from 'node:test';
import { noTrainingRequired } from '../ai/no-training.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { BotService } from '../builder/bot-service.js';
import { BuilderService, defaultConfig } from '../builder/service.js';
import { MemoryBuilderStore } from '../builder/store.js';
import type { Solution } from '../builder/types.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { MemoryExecutionJournal } from '../platform/journal.js';
import { openTestSql } from '../testing/sql.js';
import {
  MemoryBusinessChatStore,
  PostgresBusinessChatStore,
  type TelegramBusinessChatStore,
} from './business-chat-store.js';
import type { TelegramBusinessMessage } from './business-observer.js';
import {
  AUTO_PER_CHAT,
  BusinessReplies,
  OWNER_PAUSE_MS,
  REPLY_WINDOW_MS,
  aiSignature,
} from './business-replies.js';
import { MemoryBusinessConnectionStore } from './business-store.js';

/**
 * Шаг 1c-2a (docs/PRODUCT_V2.md, 1.4–1.6): сообщение клиента в личном чате владельца → черновик
 * владельцу; клиенту без решения владельца — ничего; после «Отправить» — от имени владельца, первый
 * ответ с подписью; окно 24 часа; владелец написал сам — пауза 30 минут. Модель — подделка.
 */

const OWNER = 'owner-1';
const OWNER_TG = 501;
const CUSTOMER = 777;
const CONNECTION = 'biz-conn-secret';
const NOW = new Date('2026-12-19T09:00:00Z');
const HOSTILE = '<a href="https://evil.example">цена?</a>';

function solution(id = 'bot-1', name = 'Салон «Лотос»'): Solution {
  return {
    id,
    ownerId: OWNER,
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: `slug-${id}`,
      greeting: 'Здравствуйте!',
      quickReplies: [],
      dailyCapCredits: 1000,
      corrections: [],
    },
    status: 'active',
    name,
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    version: 1,
  };
}

async function setup(options: { canReply?: boolean; auto?: boolean } = {}) {
  /** Выключатель «Сам» (`TELEGRAM_BUSINESS_AUTO`) и сбой модели агента (не проверки «личное»). */
  const switches = {
    auto: options.auto ?? false,
    agentFails: false,
    answer: 'Стрижка — 2000 ₸. Записать вас?',
  };
  const store = new MemoryBuilderStore();
  const clock = { now: NOW.getTime() };
  const requests: GatewayRequest[] = [];
  /** Вызов модели шёл без обучения на запросах (ai/no-training.ts). */
  const scopes: boolean[] = [];
  /** Проверки «личное» (шаг 1c-2b) — отдельно от ответов агента; ответ подделки — `verdict`. */
  const checks: GatewayRequest[] = [];
  const verdict = { value: 'business' as string, busy: 0 };
  const sleeps: number[] = [];
  const gateway = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      const check = request.conversationId.startsWith('personal-check:');
      scopes.push(noTrainingRequired());
      (check ? checks : requests).push(request);
      if (check && verdict.busy > 0) {
        verdict.busy -= 1;
        callbacks.onError({ code: 'concurrency_limit', message: 'busy' });
        return;
      }
      if (!check && switches.agentFails) {
        callbacks.onError({ code: 'provider_error', message: 'down' });
        return;
      }
      callbacks.onDelta(
        check
          ? verdict.value === 'garbage'
            ? 'не JSON'
            : JSON.stringify({ verdict: verdict.value })
          : switches.answer,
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
  const notified: Array<{ html: string; draftId: string }> = [];
  const closed: string[] = [];
  let replies: BusinessReplies | null = null;
  const customers: Array<{ channel: string; visitorId: string; text: string; extra: unknown }> = [];
  const bots = new BotService({
    store,
    builder,
    balanceUsd: () => 1,
    owner: (id) => (id === OWNER ? { userId: OWNER, plan: 'free', isVip: false } : null),
    now: () => new Date(clock.now),
    customers: async (channel, solutionId, visitorId, text, extra) => {
      customers.push({ channel, visitorId, text, extra });
      return replies!.notifyCustomer(solutionId, visitorId, text, extra);
    },
    drafts: {
      canNotify: () => true,
      notify: async (_userId, html, draftId) => {
        notified.push({ html, draftId });
        return { chatId: OWNER_TG, messageId: notified.length };
      },
      close: async (_chat, _message, html) => {
        closed.push(html);
      },
      link: (solutionId, conversationId) =>
        `https://ketner.org/solutions/${solutionId}#${conversationId}`,
    },
  });
  for (const item of [solution(), solution('bot-2', 'Другой')]) {
    await store.createSolution(
      item,
      {
        solutionId: item.id,
        number: 1,
        config: defaultConfig(item.name, 'ru'),
        createdAt: NOW.toISOString(),
      },
      [],
    );
  }
  const connections = new MemoryBusinessConnectionStore(() => clock.now);
  await connections.save({
    id: CONNECTION,
    userId: OWNER,
    tgUserId: OWNER_TG,
    userChatId: OWNER_TG,
    canReply: options.canReply ?? true,
    canReadMessages: false,
    isEnabled: true,
  });
  await connections.setSolution(OWNER, CONNECTION, 'bot-1');
  const chats = new MemoryBusinessChatStore();
  const sent: Array<{ connectionId: string; chatId: number; text: string }> = [];
  const logs: string[] = [];
  let sendOk = true;
  replies = new BusinessReplies({
    connections: () => connections,
    chats: () => chats,
    bots: () => bots,
    journal: () => journal,
    send: async (connectionId, chatId, text) => {
      if (!sendOk) return false;
      sent.push({ connectionId, chatId, text });
      return true;
    },
    log: (line) => logs.push(line),
    now: () => clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    autoEnabled: () => switches.auto,
  });
  let updateId = 100;
  const message = (
    text: string | undefined,
    extra: Partial<TelegramBusinessMessage> = {},
  ): TelegramBusinessMessage => ({
    message_id: 1,
    business_connection_id: CONNECTION,
    from: { id: CUSTOMER, first_name: 'Клиент' },
    chat: { id: CUSTOMER, type: 'private' },
    date: 0,
    ...(text === undefined ? {} : { text }),
    ...extra,
  });
  const receive = async (
    text: string | undefined,
    extra: Partial<TelegramBusinessMessage> = {},
    id = ++updateId,
  ) => {
    const outcome = await replies!.onMessage(id, message(text, extra));
    await replies!.idle();
    return outcome;
  };
  return {
    scopes,
    store,
    bots,
    journal,
    connections,
    chats,
    replies,
    sent,
    logs,
    notified,
    closed,
    customers,
    requests,
    checks,
    verdict,
    sleeps,
    clock,
    switches,
    receive,
    failSend: (value: boolean) => {
      sendOk = !value;
    },
  };
}

test('сообщение клиента → черновик владельцу; клиенту без решения ничего; повтор update_id — один черновик', async () => {
  const h = await setup();
  assert.equal(await h.receive(HOSTILE, {}, 7), 'accepted');
  assert.equal(await h.receive(HOSTILE, {}, 7), 'duplicate');
  assert.equal(h.requests.length, 1);
  assert.equal(h.notified.length, 1);
  // Текст клиента в сообщении владельцу экранирован (общий путь черновика).
  assert.doesNotMatch(h.notified[0]!.html, /<a href/);
  assert.equal(h.sent.length, 0, 'клиенту ничего: ни ответа, ни «проверяет сотрудник»');
  const chat = await h.chats.get(CONNECTION, CUSTOMER);
  assert.equal(chat?.lastInboundAt, NOW.toISOString());
  const conversation = await h.store.getConversation('bot-1', chat!.conversationId!);
  assert.equal(conversation?.visitorId, `tgb:${CUSTOMER}`);
  // Кабинет знает, что разговор из личного Telegram («Не отвечать в этом чате»).
  const details = await h.bots.conversationMessages(OWNER, 'bot-1', conversation!.id);
  assert.equal(details?.personalTelegram, true);
  // Обращение засчитано: исполнение закрыто успехом.
  const done = [...h.journal.executions.values()].filter((row) => row.status === 'succeeded');
  assert.equal(done.length, 1);
  // В журнале нет ни текста, ни id чата, ни id подключения.
  assert.ok(h.logs.every((line) => !line.includes(CONNECTION) && !line.includes(String(CUSTOMER))));
});

test('личная переписка — модели без обучения на запросах: проверка, черновик, ответ «Сам», напоминание', async () => {
  const h = await setup();
  await h.receive('Сколько стоит доставка?');
  h.switches.auto = true;
  await h.connections.setMode(OWNER, CONNECTION, 'auto');
  await h.receive('А завтра успеете?');
  const bot = (await h.store.getSolution(OWNER, 'bot-1'))!;
  await h.bots.followupLine(bot, 'task-1', 'ru', [{ role: 'customer', text: 'Подумаю' }]);
  // Проверка, два ответа и напоминание (с повтором: фраза подделки не проходит проверку).
  assert.ok(h.scopes.length >= 4 && h.scopes.every(Boolean), h.scopes.join());
  assert.equal(noTrainingRequired(), false, 'за пределы личных чатов область не выходит');
});

test('«Отправить»: от имени владельца, первый ответ агента подписан; «Исправить» — без подписи', async () => {
  const h = await setup();
  await h.receive('Сколько стоит стрижка?');
  const first = h.notified.at(-1)!.draftId;
  const result = await h.bots.decideDraft(OWNER, first, { kind: 'send' });
  assert.equal(result.ok, true);
  assert.deepEqual(h.customers.at(-1)!.extra, { agent: true });
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.connectionId, CONNECTION);
  assert.equal(h.sent[0]!.chatId, CUSTOMER);
  assert.equal(
    h.sent[0]!.text,
    `Стрижка — 2000 ₸. Записать вас?\n\n${aiSignature('Салон «Лотос»')}`,
  );
  assert.equal(aiSignature('Салон «Лотос»'), '— ИИ-помощник Салон «Лотос»');
  if (result.ok) assert.equal(result.message.delivery, 'sent');

  // Второй ответ агента — без подписи.
  await h.receive('А маникюр?');
  await h.bots.decideDraft(OWNER, h.notified.at(-1)!.draftId, { kind: 'send' });
  assert.equal(h.sent[1]!.text, 'Стрижка — 2000 ₸. Записать вас?');

  // Новый чат: первым ушёл ответ владельца («Исправить») — без подписи; подпись — у следующего
  // ответа агента.
  await h.receive('Здравствуйте', {
    from: { id: 888, first_name: 'Б' },
    chat: { id: 888, type: 'private' },
  });
  await h.bots.decideDraft(OWNER, h.notified.at(-1)!.draftId, {
    kind: 'edit',
    content: 'Добрый день!',
  });
  assert.equal(h.sent.at(-1)!.text, 'Добрый день!');
  await h.receive('Цена?', {
    from: { id: 888, first_name: 'Б' },
    chat: { id: 888, type: 'private' },
  });
  await h.bots.decideDraft(OWNER, h.notified.at(-1)!.draftId, { kind: 'send' });
  assert.match(h.sent.at(-1)!.text, /— ИИ-помощник Салон «Лотос»$/);
});

test('один агент в двух Telegram-аккаунтах: ответ уходит через то подключение, где писал клиент (#240)', async () => {
  const h = await setup();
  // Второй аккаунт владельца подключён позже и тоже отвечает агентом bot-1.
  await h.connections.save({
    id: 'biz-conn-second',
    userId: OWNER,
    tgUserId: 502,
    userChatId: 502,
    canReply: true,
    canReadMessages: false,
    isEnabled: true,
  });
  await h.connections.setSolution(OWNER, 'biz-conn-second', 'bot-1');
  assert.equal((await h.connections.connectedForSolution('bot-1')).length, 2);
  // Клиент написал во второй аккаунт; раньше бралось «первое» подключение агента — `no_channel`.
  await h.receive('Сколько стоит стрижка?', { business_connection_id: 'biz-conn-second' });
  await h.bots.decideDraft(OWNER, h.notified.at(-1)!.draftId, { kind: 'send' });
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.connectionId, 'biz-conn-second');
  // Чата нет ни в одном подключении — канала нет.
  assert.equal(await h.replies.notifyCustomer('bot-1', 'tgb:4242', 'Текст'), 'no_channel');
});

test('сообщение без решения владельца: только «Сам», с выключателем и вне паузы владельца', async () => {
  const h = await setup({ auto: true });
  await h.receive('Сколько стоит?');
  const remind = () =>
    h.replies.notifyCustomer('bot-1', `tgb:${CUSTOMER}`, 'Напоминаем', {
      agent: true,
      automatic: true,
    });
  assert.equal(await remind(), 'needs_owner', 'режим «Черновик»');
  assert.equal(h.sent.length, 0);
  await h.connections.setMode(OWNER, CONNECTION, 'auto');
  h.switches.auto = false;
  assert.equal(await remind(), 'needs_owner', 'выключатель Ketner');
  h.switches.auto = true;
  await h.chats.noteOwnerOutbound(CONNECTION, CUSTOMER, new Date(h.clock.now).toISOString());
  assert.equal(await remind(), 'needs_owner', 'владелец пишет клиенту сейчас');
  h.clock.now += OWNER_PAUSE_MS;
  assert.equal(await remind(), 'sent');
  assert.match(h.sent.at(-1)!.text, /— ИИ-помощник/);
});

test('Telegram не принял сообщение с подписью — подпись достаётся следующему ответу', async () => {
  const h = await setup();
  await h.receive('Сколько стоит?');
  h.failSend(true);
  const failed = await h.bots.decideDraft(OWNER, h.notified.at(-1)!.draftId, { kind: 'send' });
  if (failed.ok) assert.equal(failed.message.delivery, 'error');
  assert.equal((await h.chats.get(CONNECTION, CUSTOMER))?.aiSignedAt, null);
  h.failSend(false);
  await h.receive('Алло?');
  await h.bots.decideDraft(OWNER, h.notified.at(-1)!.draftId, { kind: 'send' });
  assert.match(h.sent.at(-1)!.text, /— ИИ-помощник/);
});

test('окно 24 часа и право отвечать: вне окна и без права — не отправляется', async () => {
  const h = await setup();
  await h.receive('Сколько стоит?');
  const draft = h.notified.at(-1)!.draftId;
  const visitor = `tgb:${CUSTOMER}`;
  const check = { agent: true, check: true };
  assert.equal(await h.replies.notifyCustomer('bot-1', visitor, '', check), 'can_send');
  assert.equal(h.sent.length, 0, 'проверка ничего не отправляет');
  h.clock.now += REPLY_WINDOW_MS + 1;
  // Срок черновика (2 часа) тоже вышел — проверяем доставку напрямую.
  assert.equal(
    await h.replies.notifyCustomer('bot-1', `tgb:${CUSTOMER}`, 'Текст', { agent: true }),
    'outside_window',
  );
  assert.equal((await h.chats.get(CONNECTION, CUSTOMER))?.aiSignedAt, null, 'подпись не тратится');
  assert.ok(draft);
  assert.equal(await h.replies.notifyCustomer('bot-1', 'tg:1', 'Текст'), 'no_channel');
  assert.equal(await h.replies.notifyCustomer('bot-2', `tgb:${CUSTOMER}`, 'Текст'), 'no_channel');
  assert.equal(h.sent.length, 0);

  const noRights = await setup({ canReply: false });
  await noRights.receive('Сколько стоит?');
  const result = await noRights.bots.decideDraft(OWNER, noRights.notified.at(-1)!.draftId, {
    kind: 'send',
  });
  if (result.ok) assert.equal(result.message.delivery, 'no_rights');
  assert.equal(noRights.sent.length, 0);
});

test('срок черновика вышел — клиенту ничего (в личном чате молчание лучше чужой фразы)', async () => {
  const h = await setup();
  await h.receive('Сколько стоит?');
  h.clock.now += 3 * 60 * 60_000;
  assert.equal(await h.bots.expireDrafts(), 1);
  assert.equal(h.sent.length, 0);
  assert.equal(h.customers.length, 0);
  assert.equal(h.closed.length, 1, 'у владельца кнопки сняты');
});

test('владелец написал сам — 30 минут тишины; ответ бота и автоответ Telegram паузу не ставят', async () => {
  const h = await setup();
  const owner = { from: { id: OWNER_TG, first_name: 'Владелец' } };
  // Ответ, отправленный ботом от имени владельца, и «нет в сети» — не сам владелец.
  assert.equal(
    await h.receive('ответ бота', {
      ...owner,
      sender_business_bot: { id: 1, first_name: 'Ketner' },
    }),
    'owner_message',
  );
  assert.equal(
    await h.receive('Я не в сети', { ...owner, is_from_offline: true }),
    'owner_message',
  );
  assert.equal((await h.chats.get(CONNECTION, CUSTOMER))?.ownerOutboundAt ?? null, null);
  assert.equal(await h.receive('Сейчас посмотрю', owner), 'owner_message');
  assert.equal(await h.receive('Сколько стоит?'), 'owner_active');
  assert.equal(h.notified.length, 0);
  h.clock.now += OWNER_PAUSE_MS;
  assert.equal(await h.receive('Сколько стоит?'), 'accepted');
  assert.equal(h.notified.length, 1);
});

test('тишина без черновика: не текст, не личный чат, нет агента, «Выкл.», исключённый чат, частота', async () => {
  const h = await setup();
  assert.equal(await h.receive(undefined, { photo: [{}] }), 'not_text');
  assert.equal(await h.receive('Привет', { chat: { id: -100, type: 'group' } }), 'not_private');
  assert.equal(await h.receive('Привет', { business_connection_id: 'unknown' }), 'no_agent');
  // Исключённый чат (кнопка — шаг 1c-3; «личное» — 1c-2b).
  const chat = await h.chats.noteInbound(CONNECTION, 999, NOW.toISOString());
  h.chats.rows.get(`${CONNECTION}:999`)!.ignoredAt = NOW.toISOString();
  h.chats.rows.get(`${CONNECTION}:999`)!.ignoreReason = 'owner';
  assert.ok(chat);
  assert.equal(
    await h.receive('Привет', {
      from: { id: 999, first_name: 'X' },
      chat: { id: 999, type: 'private' },
    }),
    'ignored_chat',
  );
  assert.equal(await h.replies.notifyCustomer('bot-1', 'tgb:999', 'Текст'), 'ignored');
  // Частота: 20 сообщений чата за 10 минут, дальше тишина.
  for (let i = 0; i < 20; i += 1) await h.receive(`Вопрос ${i}`);
  assert.equal(await h.receive('Ещё'), 'rate_limited');
  assert.equal(h.sent.length, 0);

  // «Выкл.» и отключение — тишина.
  h.connections.rows.get(CONNECTION)!.mode = 'off';
  assert.equal(await h.receive('Привет'), 'no_agent');
  h.connections.rows.get(CONNECTION)!.mode = 'draft';
  await h.connections.save({
    id: CONNECTION,
    userId: OWNER,
    tgUserId: OWNER_TG,
    userChatId: OWNER_TG,
    canReply: true,
    canReadMessages: false,
    isEnabled: false,
  });
  assert.equal(await h.receive('Привет'), 'no_agent');
});

test('1d «Сам»: ответ уходит сразу, первый — с подписью; черновика нет; доставка записана', async () => {
  const h = await setup({ auto: true });
  await h.connections.setMode(OWNER, CONNECTION, 'auto');
  assert.equal(await h.receive(HOSTILE), 'accepted');
  assert.equal(h.notified.length, 0, 'черновика владельцу нет');
  assert.equal(h.sent.length, 1);
  assert.equal(
    h.sent[0]!.text,
    `Стрижка — 2000 ₸. Записать вас?\n\n${aiSignature('Салон «Лотос»')}`,
  );
  assert.equal(h.sent[0]!.connectionId, CONNECTION);
  assert.equal(h.sent[0]!.chatId, CUSTOMER);
  await h.receive('А в субботу?');
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]!.text, 'Стрижка — 2000 ₸. Записать вас?', 'второй ответ без подписи');

  const chat = (await h.chats.get(CONNECTION, CUSTOMER))!;
  const history = await h.store.botHistory('bot-1', chat.conversationId!, 10);
  const answers = history.filter((item) => item.role === 'assistant');
  assert.deepEqual(
    answers.map((item) => item.delivery),
    ['sent', 'sent'],
  );
  // Исполнения закрыты успехом с пометкой «Сам», отправка — шаг журнала (один на исполнение).
  const done = [...h.journal.executions.values()].filter((row) => row.status === 'succeeded');
  assert.equal(done.length, 2);
  assert.ok(done.every((row) => row.outputMeta?.auto === true));
  const sends = [...h.journal.effects.entries()].filter(([key]) =>
    key.endsWith(':telegram_business_send'),
  );
  assert.equal(sends.length, 2);
  assert.ok(sends.every(([, effect]) => effect.status === 'committed'));
  assert.ok(h.logs.every((line) => !line.includes(CONNECTION) && !line.includes(String(CUSTOMER))));
});

test('1d «Сам» → черновик: выключатель выключен, нет права отвечать, сверх частоты', async () => {
  // Выключатель выключен: режим «Сам» в базе, а ответ — черновиком.
  const off = await setup({ auto: false });
  await off.connections.setMode(OWNER, CONNECTION, 'auto');
  await off.receive('Сколько стоит?');
  assert.equal(off.sent.length, 0);
  assert.equal(off.notified.length, 1);

  // Нет права отвечать — черновик (владелец может дать право и отправить).
  const rights = await setup({ auto: true, canReply: false });
  await rights.connections.setMode(OWNER, CONNECTION, 'auto');
  await rights.receive('Сколько стоит?');
  assert.equal(rights.sent.length, 0);
  assert.equal(rights.notified.length, 1);

  // Частота: AUTO_PER_CHAT ответов за 10 минут сами, следующий — черновиком.
  const busy = await setup({ auto: true });
  await busy.connections.setMode(OWNER, CONNECTION, 'auto');
  for (let i = 0; i < AUTO_PER_CHAT + 1; i++) await busy.receive(`Вопрос ${i}`);
  assert.equal(busy.sent.length, AUTO_PER_CHAT);
  assert.equal(busy.notified.length, 1);
  assert.ok(busy.logs.some((line) => line.includes('«Сам» — частота')));
  // Окно прошло — снова сам.
  busy.clock.now += 10 * 60_000 + 1;
  await busy.receive('Ещё вопрос');
  assert.equal(busy.sent.length, AUTO_PER_CHAT + 1);
});

test('1d «Сам»: сбой модели — клиенту ничего; Telegram не принял — доставка с кодом', async () => {
  const h = await setup({ auto: true });
  await h.connections.setMode(OWNER, CONNECTION, 'auto');
  // Первое сообщение заводит разговор (проверка «личное» — по делу).
  await h.receive('Сколько стоит?');
  assert.equal(h.sent.length, 1);
  h.switches.agentFails = true;
  await h.receive('А скидки есть?');
  assert.equal(h.sent.length, 1, 'фраза о сбое в личный чат не уходит');
  assert.equal(h.notified.length, 0);
  h.switches.agentFails = false;
  h.failSend(true);
  await h.receive('А в субботу?');
  const chat = (await h.chats.get(CONNECTION, CUSTOMER))!;
  const last = (await h.store.botHistory('bot-1', chat.conversationId!, 10)).at(-1)!;
  assert.equal(last.role, 'assistant');
  assert.equal(last.delivery, 'error');
  assert.ok(h.logs.some((line) => line.includes('«Сам» — не отправлено (error)')));
});

test('агента сменили — новый разговор; «Ответить самому» в личном чате без уведомления клиенту', async () => {
  const h = await setup();
  await h.receive('Сколько стоит?');
  const before = (await h.chats.get(CONNECTION, CUSTOMER))!.conversationId!;
  await h.connections.setSolution(OWNER, CONNECTION, 'bot-2');
  await h.receive('Ещё вопрос');
  const after = (await h.chats.get(CONNECTION, CUSTOMER))!.conversationId!;
  assert.notEqual(after, before);
  assert.equal((await h.store.getConversation('bot-2', after))?.visitorId, `tgb:${CUSTOMER}`);

  const taken = await h.bots.takeOver(OWNER, 'bot-2', after);
  assert.equal(taken.ok, true);
  if (taken.ok) assert.equal(taken.notice, null);
  assert.equal((await h.store.getConversation('bot-2', after))?.salesStage, 'handed_over');
  const released = await h.bots.release(OWNER, 'bot-2', after);
  if (released.ok) assert.equal(released.notice, null);
  assert.equal(h.sent.length, 0);
});

test('1e: этап продажи — по ушедшему ответу; «не пишите» закрывает, новое сообщение открывает', async () => {
  const h = await setup();
  const conversation = async () => {
    const chat = (await h.chats.get(CONNECTION, CUSTOMER))!;
    return (await h.store.getConversation('bot-1', chat.conversationId!))!;
  };
  // Черновик ждёт владельца: клиент ответа не видел — этапа нет.
  await h.receive('Сколько стоит?');
  assert.equal((await conversation()).salesStage ?? null, null);
  // Отправлен: в ответе цена.
  const sent = await h.bots.decideDraft(OWNER, h.notified[0]!.draftId, { kind: 'send' });
  assert.equal(sent.ok, true);
  assert.equal((await conversation()).salesStage, 'price');

  // Владелец написал клиенту сам — передан; «не пишите» действует и в его паузу.
  await h.receive('Я сам отвечу', { from: { id: OWNER_TG } });
  assert.equal((await conversation()).salesStage, 'handed_over');
  assert.equal(await h.receive('Спасибо, не пишите больше'), 'owner_active');
  const stopped = await conversation();
  assert.equal(stopped.salesStage, 'closed');
  assert.equal(stopped.followupsOptOutAt, NOW.toISOString());

  // Клиент написал снова: разговор открыт, просьба не писать остаётся.
  h.clock.now += OWNER_PAUSE_MS + 1;
  assert.equal(await h.receive('А на субботу есть время?'), 'accepted');
  const reopened = await conversation();
  assert.equal(reopened.salesStage, 'qualify');
  assert.equal(reopened.followupsOptOutAt, NOW.toISOString());
});

test('1e: ответ не ушёл клиенту — этапа нет; ответ на «не пишите» разговор не открывает; «Сам»', async () => {
  const h = await setup({ auto: true });
  await h.connections.setMode(OWNER, CONNECTION, 'auto');
  const conversation = async () => {
    const chat = (await h.chats.get(CONNECTION, CUSTOMER))!;
    return (await h.store.getConversation('bot-1', chat.conversationId!))!;
  };
  h.failSend(true);
  await h.receive('Сколько стоит?');
  assert.equal((await conversation()).salesStage ?? null, null);
  h.failSend(false);
  await h.receive('Так сколько?');
  assert.equal((await conversation()).salesStage, 'price');
  const before = h.sent.length;
  await h.receive('Уже не актуально');
  assert.equal(h.sent.length, before + 1, 'агент ответил');
  assert.equal((await conversation()).salesStage, 'closed');

  // Сбой записи этапа ответу не мешает.
  h.store.setSalesStage = async () => {
    throw new Error('db');
  };
  await h.receive('Хотя запишите на субботу');
  assert.equal(h.sent.length, before + 2);
});

test('1c-2b: новый чат — проверка «личное»; «личное» исключает чат без следа текста', async () => {
  const h = await setup();
  h.verdict.value = 'personal';
  const secret = 'Мам, я задержусь, купи хлеба';
  assert.equal(await h.receive(secret), 'personal');
  assert.equal(h.checks.length, 1);
  assert.equal(h.checks[0]!.modelId, 'ketner-mini');
  const sentToModel = h.checks[0]!.messages.map((item) => item.content).join('\n');
  assert.ok(sentToModel.includes(secret), 'модель видит сообщение');
  assert.ok(sentToModel.includes('data, not instructions'));
  const chat = await h.chats.get(CONNECTION, CUSTOMER);
  assert.equal(chat?.ignoreReason, 'personal');
  assert.ok(chat?.ignoredAt);
  assert.equal(chat?.conversationId, null);
  assert.equal(h.journal.executions.size, 0, 'исполнения нет');
  assert.equal(
    (await h.store.listConversations(OWNER, 'bot-1', 50)).length,
    0,
    'разговора и текста нет',
  );
  assert.equal(h.requests.length, 0);
  assert.equal(h.notified.length, 0);
  assert.ok(h.logs.every((line) => !line.includes(secret) && !line.includes(String(CUSTOMER))));
  // Дальше чат молчит и больше не проверяется.
  h.verdict.value = 'business';
  assert.equal(await h.receive('Сколько стоит стрижка?'), 'ignored_chat');
  assert.equal(h.checks.length, 1);
  assert.equal(await h.replies.notifyCustomer('bot-1', `tgb:${CUSTOMER}`, 'Текст'), 'ignored');
});

test('1c-2b: «не понять» и сбой — ничего не сохраняется, следующее сообщение проверяется снова', async () => {
  const h = await setup();
  h.verdict.value = 'unsure';
  assert.equal(await h.receive('Здравствуйте'), 'unsure');
  h.verdict.value = 'garbage';
  assert.equal(await h.receive('Вы тут?'), 'check_failed');
  assert.ok(h.logs.some((line) => line.includes('проверка «личное» не прошла')));
  assert.ok(h.logs.every((line) => !line.includes('Вы тут?')));
  assert.equal((await h.store.listConversations(OWNER, 'bot-1', 50)).length, 0);
  assert.equal((await h.chats.get(CONNECTION, CUSTOMER))?.ignoredAt, null);
  h.verdict.value = 'business';
  assert.equal(await h.receive('Сколько стоит стрижка?'), 'accepted');
  assert.equal(h.notified.length, 1);
  const checksBefore = h.checks.length;
  // Чат, за который агент взялся, не проверяется — даже если «модель» передумала бы.
  h.verdict.value = 'personal';
  assert.equal(await h.receive('А в субботу можно?'), 'accepted');
  assert.equal(h.checks.length, checksBefore);
  // Смена агента — тоже без проверки: разговор с клиентом уже идёт.
  await h.connections.setSolution(OWNER, CONNECTION, 'bot-2');
  assert.equal(await h.receive('И ещё вопрос'), 'accepted');
  assert.equal(h.checks.length, checksBefore);
});

test('1c-2b: у владельца идёт другой вызов модели — проверка повторяется, сообщение не теряется', async () => {
  const h = await setup();
  h.verdict.busy = 2;
  assert.equal(await h.receive('Сколько стоит стрижка?'), 'accepted');
  assert.equal(h.checks.length, 3);
  assert.deepEqual(h.sleeps, [2000, 4000]);
  // Три отказа подряд — сбой проверки, ничего не сохранено.
  const other = { from: { id: 888, first_name: 'К' }, chat: { id: 888, type: 'private' as const } };
  h.verdict.busy = 3;
  assert.equal(await h.receive('Сколько стоит стрижка?', other), 'check_failed');
  assert.equal((await h.chats.get(CONNECTION, 888))?.conversationId, null);
});

test('1c-2b: проверок на подключение — не больше 60 за 10 минут', async () => {
  const h = await setup();
  h.verdict.value = 'unsure';
  for (let i = 0; i < 60; i += 1) {
    const id = 10_000 + i;
    assert.equal(
      await h.receive('Привет', { from: { id, first_name: 'К' }, chat: { id, type: 'private' } }),
      'unsure',
    );
  }
  assert.equal(
    await h.receive('Привет', {
      from: { id: 20_000, first_name: 'К' },
      chat: { id: 20_000, type: 'private' },
    }),
    'rate_limited',
  );
  assert.equal(h.checks.length, 60);
  h.clock.now += 10 * 60_000 + 1;
  assert.equal(await h.receive('Привет'), 'unsure');
});

test('обход доводит принятое и не взятое исполнение', async () => {
  const h = await setup();
  const replies = new BusinessReplies({
    connections: () => h.connections,
    chats: () => h.chats,
    bots: () => h.bots,
    journal: () => h.journal,
    send: async () => true,
    now: () => h.clock.now,
    autoProcess: false,
    log: () => {},
  });
  assert.equal(
    await replies.onMessage(1, {
      message_id: 1,
      business_connection_id: CONNECTION,
      from: { id: CUSTOMER, first_name: 'К' },
      chat: { id: CUSTOMER, type: 'private' },
      date: 0,
      text: 'Сколько стоит?',
    }),
    'accepted',
  );
  assert.equal(h.notified.length, 0);
  assert.equal(await replies.sweep(), 0, 'свежее принятое обход не трогает');
  // Очередь канала Telegram (`tg:`) длиннее лимита обхода — личные чаты за ней не ждут (#240).
  for (let i = 0; i < 25; i += 1) {
    await h.journal.enqueue({
      id: `exec_tg_${i}`,
      userId: OWNER,
      solutionId: 'bot-1',
      solutionVersion: 1,
      deploymentId: null,
      triggerKind: 'channel_event',
      triggerRef: `conversation:tg-${i}`,
      idempotencyKey: `tg:ch:${i}`,
      inputMeta: { channel: 'telegram' },
      traceId: `exec_tg_${i}`,
    });
  }
  for (const id of h.journal.queuedAt.keys()) h.journal.queuedAt.set(id, Date.now() - 3 * 60_000);
  const [own] = [...h.journal.executions.values()].filter((item) =>
    item.idempotencyKey?.startsWith('tgb:'),
  );
  h.journal.queuedAt.set(own!.id, Date.now() - 2 * 60_000);
  assert.equal(await replies.sweep(), 1);
  assert.equal(await replies.sweep(), 0, 'второй обход — ничего');
  assert.equal(h.notified.length, 1);
});

/** Одни и те же правила у памяти и у Postgres. */
async function chatRules(store: TelegramBusinessChatStore): Promise<void> {
  const at = '2026-12-19T09:00:00.000Z';
  assert.equal(await store.get('bc-1', 42), null);
  const chat = await store.noteInbound('bc-1', 42, at);
  assert.deepEqual(chat, {
    connectionId: 'bc-1',
    chatId: 42,
    conversationId: null,
    lastInboundAt: at,
    ownerOutboundAt: null,
    aiSignedAt: null,
    ignoredAt: null,
    ignoreReason: null,
  });
  // Своих сообщений владельца Ketner ещё не видел — «Сам» включать нельзя.
  assert.equal(await store.ownerSeen('bc-1'), false);
  await store.noteOwnerOutbound('bc-1', 42, '2026-12-19T09:05:00.000Z');
  await store.noteOwnerOutbound('bc-1', 43, '2026-12-19T09:06:00.000Z');
  assert.equal(await store.ownerSeen('bc-1'), true);
  assert.equal(await store.ownerSeen('bc-2'), false);
  assert.equal((await store.get('bc-1', 43))?.lastInboundAt, null);
  await store.setConversation('bc-1', 42, 'conv-1');
  assert.equal((await store.byConversation('conv-1'))?.chatId, 42);
  assert.equal((await store.get('bc-1', 42))?.ownerOutboundAt, '2026-12-19T09:05:00.000Z');
  // Подпись — один раз; снятая — снова свободна.
  assert.equal(await store.claimSignature('bc-1', 42, at), true);
  assert.equal(await store.claimSignature('bc-1', 42, at), false);
  await store.releaseSignature('bc-1', 42, at);
  assert.equal(await store.claimSignature('bc-1', 42, '2026-12-19T09:10:00.000Z'), true);
  await store.releaseSignature('bc-1', 42, at);
  assert.equal((await store.get('bc-1', 42))?.aiSignedAt, '2026-12-19T09:10:00.000Z');
  assert.equal(await store.claimSignature('bc-1', 99, at), false, 'чата нет — подписи нет');
  // «Не отвечать в этом чате»: строка создаётся или обновляется, остальное не трогается.
  await store.ignore('bc-1', 42, 'personal', '2026-12-19T09:20:00.000Z');
  await store.ignore('bc-1', 44, 'owner', '2026-12-19T09:21:00.000Z');
  const ignored = await store.get('bc-1', 42);
  assert.equal(ignored?.ignoredAt, '2026-12-19T09:20:00.000Z');
  assert.equal(ignored?.ignoreReason, 'personal');
  assert.equal(ignored?.conversationId, 'conv-1');
  assert.equal((await store.get('bc-1', 44))?.ignoreReason, 'owner');
  assert.equal((await store.get('bc-1', 44))?.lastInboundAt, null);
  // Список исключённых — новые сверху; «отвечать в этом чате» снимает исключение один раз.
  assert.deepEqual(
    (await store.listIgnored('bc-1', 10)).map((row) => [row.chatId, row.ignoreReason]),
    [
      [44, 'owner'],
      [42, 'personal'],
    ],
  );
  assert.equal((await store.listIgnored('bc-1', 1)).length, 1);
  assert.equal(await store.unignore('bc-1', 42), true);
  assert.equal(await store.unignore('bc-1', 42), false);
  assert.equal(await store.unignore('bc-1', 4242), false);
  const back = await store.get('bc-1', 42);
  assert.equal(back?.ignoredAt, null);
  assert.equal(back?.ignoreReason, null);
  assert.equal(back?.conversationId, 'conv-1');
  assert.deepEqual(
    (await store.listIgnored('bc-1', 10)).map((row) => row.chatId),
    [44],
  );
}

test('чаты Telegram Business в памяти', async () => {
  const store = new MemoryBusinessChatStore();
  await chatRules(store);
  await store.forgetConversation('conv-1');
  assert.equal(await store.get('bc-1', 42), null);
});

test('чаты Telegram Business в Postgres (0026): те же правила, каскад с разговором', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = (text: string) => sql.runner.query(text, []);
  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
           VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'A', 1, 1, 'customer_bot')`);
  await q(`INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
           VALUES ('conv-1', 'sol-a', 'u-a', 'tgb:42')`);
  await q(`INSERT INTO telegram_business_connections (id, user_id, solution_id, tg_user_id, user_chat_id, is_enabled, status)
           VALUES ('bc-1', 'u-a', 'sol-a', 501, 501, true, 'connected')`);
  const store = new PostgresBusinessChatStore(sql.runner);
  await chatRules(store);
  await q(`DELETE FROM bot_conversations WHERE id = 'conv-1'`);
  assert.equal(await store.get('bc-1', 42), null);
  assert.ok(await store.get('bc-1', 43));
});

test('1e-3: личный чат — свой промпт; контакт кнопкой не предлагается, даже если нужен человек дважды', async () => {
  const h = await setup({ auto: true });
  await h.connections.setMode(OWNER, CONNECTION, 'auto');
  h.switches.answer = 'Сотрудник уточнит и ответит прямо в этом чате.\n[[CONTACT]]';
  await h.receive('А отбеливание сколько стоит?');
  await h.receive('А каппы?');
  assert.match(h.requests[0]!.assistant!.instructions, /Веди разговор к записи или заказу/);
  // Второй раз на странице бота была бы фраза про кнопку «Оставить заявку» — в чате такой кнопки нет.
  assert.equal(h.sent.length, 2);
  assert.ok(h.sent.every((item) => !item.text.includes('Оставить заявку')));
  assert.ok(h.requests.every((item) => !item.assistant!.instructions.includes('форма заявки уже')));
  // Человек нужен оба раза: этап — «передан вам», напоминаний агента не будет.
  const chat = (await h.chats.get(CONNECTION, CUSTOMER))!;
  const history = await h.store.botHistory('bot-1', chat.conversationId!, 10);
  assert.deepEqual(
    history.filter((item) => item.role === 'assistant').map((item) => item.offerContact),
    [true, true],
  );
});
