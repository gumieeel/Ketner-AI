import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { noTrainingRequired } from '../ai/no-training.js';
import { BotAgentRuntime } from '../builder/bot-agent.js';
import { BotService } from '../builder/bot-service.js';
import { BuilderService, defaultConfig } from '../builder/service.js';
import { MemoryBuilderStore } from '../builder/store.js';
import type { Solution } from '../builder/types.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { MemoryExecutionJournal } from '../platform/journal.js';
import { fakeWhatsAppApi } from '../testing/fake-whatsapp-api.js';
import { createWhatsAppChannelStore } from './channel-store.js';
import { createMemoryWhatsAppChatStore } from './chat-store.js';
import { SERVICE_WINDOW_MS, WHATSAPP_SEND_STEP, WhatsAppChannelRuntime } from './runtime.js';
import type { WhatsAppPilotConfig } from './switch.js';

/**
 * Канал WhatsApp (docs/WHATSAPP_CHANNEL.md, разделы 3–6, 9a, 10): подпись, запись до `200`, один
 * ответ на сообщение, окно 24 часа, «стоп», не текст, диалог заявки, сбои Meta. Ответ — строго по теме
 * бизнеса и только без обучения на запросах. Оба пути ответа: прежний и платформы.
 */

const OWNER = 'owner-1';
const CLIENT = '77010000000';
const CONFIG: WhatsAppPilotConfig = {
  accessToken: 'EAAtesttoken',
  appSecret: 'app-secret',
  verifyToken: 'verify-me',
  phoneNumberId: '106540352242922',
  wabaId: '102290129340398',
};
const NOW = Date.parse('2026-12-10T08:00:00.000Z');

function solution(draft = false): Solution {
  return {
    id: 'bot-1',
    ownerId: OWNER,
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: 'lisa-shop',
      greeting: 'Здравствуйте! Чем помочь?',
      quickReplies: ['Сколько стоит доставка по городу?', 'Цены', 'Адрес'],
      dailyCapCredits: 1000,
      corrections: [],
      ...(draft ? { draftMode: { enabled: true, minutes: 15 } } : {}),
    },
    status: 'active',
    name: 'Лиса',
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    version: 1,
  };
}

async function setup(
  options: {
    platform?: boolean;
    autoProcess?: boolean;
    reply?: (request: GatewayRequest) => string;
    /** «Черновик» включён; сообщения клиенту — через этот runtime и часы теста. */
    draft?: boolean;
  } = {},
) {
  const store = new MemoryBuilderStore();
  const clock = { now: NOW };
  let runtimeRef: WhatsAppChannelRuntime | null = null;
  const requests: GatewayRequest[] = [];
  const scopes: boolean[] = [];
  const gateway = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      requests.push(request);
      scopes.push(noTrainingRequired());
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
    solution(options.draft === true),
    {
      solutionId: 'bot-1',
      number: 1,
      config: defaultConfig('Лиса', 'ru'),
      createdAt: new Date(NOW).toISOString(),
    },
    [],
  );
  const channels = createWhatsAppChannelStore();
  const chats = createMemoryWhatsAppChatStore();
  const api = fakeWhatsAppApi(CONFIG);
  const channel = await channels.connectPlatform({
    userId: OWNER,
    solutionId: 'bot-1',
    phoneNumberId: CONFIG.phoneNumberId,
    wabaId: CONFIG.wabaId,
    displayPhone: '+1 555-010-0000',
    verifiedName: 'Test Number',
  });
  const logs: string[] = [];
  const notices: Array<{ channelId: string; code: string }> = [];
  const runtime = new WhatsAppChannelRuntime({
    channels,
    chats,
    bots: () => bots,
    journal: () => journal,
    config: () => CONFIG,
    fetchImpl: api.fetchImpl,
    log: (line) => logs.push(line),
    now: () => clock.now,
    notifyBroken: async (broken, code) => {
      notices.push({ channelId: broken.id, code });
    },
    ...(options.autoProcess === false ? { autoProcess: false } : {}),
  });
  runtimeRef = runtime;
  let next = 1;
  const payload = (
    messages: Array<Record<string, unknown>>,
    extra: { phoneNumberId?: string; statuses?: unknown[] } = {},
  ) => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: CONFIG.wabaId,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '15550100000',
                phone_number_id: extra.phoneNumberId ?? CONFIG.phoneNumberId,
              },
              contacts: [{ profile: { name: 'Анна' }, wa_id: CLIENT }],
              messages,
              ...(extra.statuses ? { statuses: extra.statuses } : {}),
            },
          },
        ],
      },
    ],
  });
  const textMessage = (body: string, extra: Record<string, unknown> = {}) => ({
    from: CLIENT,
    id: `wamid.in${next++}`,
    timestamp: String(Math.floor(clock.now / 1000)),
    type: 'text',
    text: { body },
    ...extra,
  });
  const button = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    from: CLIENT,
    id: `wamid.in${next++}`,
    timestamp: String(Math.floor(clock.now / 1000)),
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id, title } },
    ...extra,
  });
  const sign = (raw: Buffer, secret = CONFIG.appSecret) =>
    `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  const post = async (body: unknown, signature?: string) => {
    const raw = Buffer.from(JSON.stringify(body));
    const result = await runtime.receive(raw, signature ?? sign(raw), JSON.parse(raw.toString()));
    await runtime.idle();
    return result;
  };
  const send = (message: Record<string, unknown>) => post(payload([message]));
  const executions = () =>
    [...journal.executions.values()].filter((item) => item.triggerKind === 'channel_event');
  return {
    store,
    bots,
    journal,
    channels,
    channel,
    chats,
    api,
    runtime,
    requests,
    scopes,
    logs,
    clock,
    notices,
    payload,
    textMessage,
    button,
    sign,
    post,
    send,
    executions,
    leads: () => store.listLeads(OWNER, 'bot-1', 50),
  };
}

for (const platform of [false, true]) {
  const path = platform ? 'путь платформы' : 'прежний путь';

  test(`${path}: текст — запись до 200, ответ в WhatsApp с кнопками и пометкой ИИ, строго по теме, без обучения`, async () => {
    const t = await setup({ platform });
    const first = t.textMessage('Есть доставка?');
    assert.deepEqual(await t.send(first), { status: 200, outcomes: ['accepted'] });

    assert.equal(t.api.sent.length, 1);
    const [reply] = t.api.sent;
    assert.equal(reply!.to, CLIENT);
    assert.equal(reply!.type, 'interactive');
    assert.equal(reply!.text, 'Отвечает ИИ-помощник «Лиса».\n\nОтвет на: Есть доставка?');
    assert.deepEqual(reply!.buttons, [
      { id: 'qr:0', title: 'Сколько стоит доста…' },
      { id: 'qr:1', title: 'Цены' },
      { id: 'lead', title: 'Оставить заявку' },
    ]);

    // Условия Meta: инструкции строже обычных, вызов модели — только без обучения на запросах.
    assert.equal(t.requests.length, 1);
    assert.match(
      t.requests[0]!.assistant!.instructions,
      /Строго: ты не ассистент общего назначения/,
    );
    assert.deepEqual(t.scopes, [true]);
    assert.equal(noTrainingRequired(), false, 'вне обработки WhatsApp область не действует');

    const [execution] = t.executions();
    assert.equal(execution?.status, 'succeeded');
    assert.equal(execution?.idempotencyKey, `wa:${t.channel.id}:${first.id}`);
    const effect = t.journal.effects.get(`${execution!.id}:${WHATSAPP_SEND_STEP}`);
    assert.equal(effect?.status, 'committed');
    assert.equal(effect?.authorizedBy, 'legacy_bot_enablement:bot-1');

    // Второй ответ — без пометки; полная фраза быстрого вопроса по кнопке.
    await t.send(t.button('qr:0', 'Сколько стоит доста…'));
    assert.equal(t.api.sent[1]!.text, 'Ответ на: Сколько стоит доставка по городу?');

    // Повтор Meta того же сообщения — второго ответа нет.
    assert.deepEqual(await t.send(first), { status: 200, outcomes: ['duplicate'] });
    assert.equal(t.api.sent.length, 2);
    assert.ok(t.logs.every((line) => !line.includes(CLIENT) && !line.includes('доставка')));
  });
}

test('подпись: нет, чужая или по другому телу — 401, ничего не записано и не отправлено', async () => {
  const t = await setup();
  const body = t.payload([t.textMessage('Привет')]);
  assert.deepEqual(await t.post(body, 'sha256=00'), { status: 401 });
  assert.deepEqual(await t.post(body, t.sign(Buffer.from('{}'))), { status: 401 });
  assert.deepEqual(await t.post(body, t.sign(Buffer.from(JSON.stringify(body)), 'other')), {
    status: 401,
  });
  assert.deepEqual(await t.runtime.receive(undefined, 'sha256=00', body), { status: 401 });
  assert.equal(t.executions().length, 0);
  assert.equal(t.api.sent.length, 0);
});

test('номер не наш или канал отключён — 200 без действий', async () => {
  const t = await setup();
  assert.deepEqual(
    await t.post(t.payload([t.textMessage('Привет')], { phoneNumberId: '999999999' })),
    { status: 200, outcomes: ['ignored'] },
  );
  await t.channels.disconnect(t.channel.id);
  assert.deepEqual(await t.send(t.textMessage('Привет')), { status: 200, outcomes: ['ignored'] });
  assert.equal(t.api.sent.length, 0);
  assert.equal(t.executions().length, 0);
});

test('окно 24 часа: старое сообщение — без ответа; обработка после закрытия окна — без ответа', async () => {
  const t = await setup({ autoProcess: false });
  const old = t.textMessage('Вчерашний вопрос', {
    timestamp: String(Math.floor((NOW - SERVICE_WINDOW_MS - 1000) / 1000)),
  });
  assert.deepEqual(await t.send(old), { status: 200, outcomes: ['outside_window'] });

  assert.deepEqual(await t.send(t.textMessage('Есть доставка?')), {
    status: 200,
    outcomes: ['accepted'],
  });
  // Процесс «умер» до обработки; обход — через сутки с лишним.
  t.clock.now = NOW + SERVICE_WINDOW_MS + 60_000;
  for (const id of t.journal.queuedAt.keys()) t.journal.queuedAt.set(id, Date.now() - 120_000);
  const [queued] = await t.journal.listQueued({
    triggerKind: 'channel_event',
    olderThanMs: 0,
    limit: 10,
  });
  await t.runtime.process(queued!);
  assert.equal(t.api.sent.length, 0);
  assert.equal(t.requests.length, 0, 'модель не вызывалась');
  assert.deepEqual(t.executions()[0]?.error, { code: 'window_closed' });
});

test('обход доводит принятое после перезапуска', async () => {
  const t = await setup({ autoProcess: false });
  await t.send(t.textMessage('Есть доставка?'));
  assert.equal(t.api.sent.length, 0);
  t.clock.now = NOW + 2 * 60_000;
  // Обход берёт исполнения старше минуты по часам журнала.
  for (const id of t.journal.queuedAt.keys()) t.journal.queuedAt.set(id, Date.now() - 120_000);
  assert.equal(await t.runtime.sweep(), 1);
  assert.equal(t.api.sent.length, 1);
  assert.equal(await t.runtime.sweep(), 0, 'второй раз не доводится');
});

test('не текст — «понимаю только текст» без модели; «стоп» — подтверждение и тишина до нового сообщения', async () => {
  const t = await setup();
  await t.send({
    from: CLIENT,
    id: 'wamid.photo',
    timestamp: String(Math.floor(NOW / 1000)),
    type: 'image',
    image: { id: 'media-1' },
  });
  assert.equal(t.api.sent[0]!.text, 'Я понимаю только текст. Напишите, пожалуйста, словами.');
  assert.equal(t.requests.length, 0);

  assert.deepEqual(await t.send(t.textMessage('Стоп')), { status: 200, outcomes: ['stopped'] });
  assert.match(t.api.sent[1]!.text, /больше не пишем/);
  assert.ok((await t.chats.get(t.channel.id, CLIENT))?.stoppedAt);
  assert.equal(t.executions().length, 0, 'стоп — не обращение');

  // Клиент написал снова — отметка снята, агент отвечает.
  await t.send(t.textMessage('Есть доставка?'));
  assert.equal((await t.chats.get(t.channel.id, CLIENT))?.stoppedAt, null);
  assert.equal(t.api.sent.length, 3);
});

test('заявка: модель зовёт человека → имя → «по этому номеру?» → «Да» — контакт +номер', async () => {
  const t = await setup({ reply: () => 'Уточнит менеджер.\n[[CONTACT]]' });
  await t.send(t.textMessage('Можно заказать торт на 30 человек?'));
  assert.equal(t.api.sent[0]!.text, 'Отвечает ИИ-помощник «Лиса».\n\nУточнит менеджер.');
  assert.equal(t.api.sent[1]!.text, 'Оставьте контакт — вам ответят. Как к вам обращаться?');
  assert.deepEqual(t.api.sent[1]!.buttons, [{ id: 'no_thanks', title: 'Нет, спасибо' }]);

  assert.deepEqual(await t.send(t.textMessage('Анна')), { status: 200, outcomes: ['lead_step'] });
  assert.equal(t.api.sent[2]!.text, 'Связаться с вами по этому номеру WhatsApp?');
  assert.deepEqual(
    t.api.sent[2]!.buttons.map((item) => item.id),
    ['contact_yes', 'contact_other', 'no_thanks'],
  );
  assert.deepEqual(await t.send(t.button('contact_yes', 'Да')), {
    status: 200,
    outcomes: ['lead_created'],
  });
  const [lead] = await t.leads();
  assert.equal(lead?.name, 'Анна');
  assert.equal(lead?.contact, `+${CLIENT}`);
  assert.equal(lead?.question, 'Можно заказать торт на 30 человек?');
  assert.match(t.api.sent[3]!.text, /Заявка передана/);
  assert.equal(t.requests.length, 1, 'вопросы формы — без модели');
});

test('заявка без номера (BSUID): «Оставить заявку» → имя → телефон текстом; ответы — на BSUID', async () => {
  const t = await setup();
  const bsuid = { from: undefined, from_user_id: 'KZ.1234567890abcdef' };
  await t.send(t.button('lead', 'Оставить заявку', bsuid));
  const [question] = t.api.sent;
  assert.equal(question!.recipient, 'KZ.1234567890abcdef');
  assert.equal(question!.to, null);
  await t.send(t.textMessage('Пётр', bsuid));
  assert.equal(t.api.sent[1]!.text, 'Напишите телефон для связи:');
  await t.send(t.textMessage('+7 777 123 45 67', bsuid));
  const [lead] = await t.leads();
  assert.equal(lead?.contact, '+7 777 123 45 67');
  assert.equal(lead?.name, 'Пётр');
});

test('сбои Meta: 190 — канал сломан, одно уведомление; 131047 — без смены статуса', async () => {
  const t = await setup();
  t.api.failNext(400, 131047);
  await t.send(t.textMessage('Есть доставка?'));
  assert.equal(t.channels.get(t.channel.id)?.status, 'connected');
  assert.ok(t.logs.some((line) => line.includes('outside_window')));

  t.api.failNext(401, 190);
  await t.send(t.textMessage('А цены?'));
  assert.equal(t.channels.get(t.channel.id)?.status, 'token_invalid');
  assert.equal(t.channels.get(t.channel.id)?.lastErrorCode, 'unauthorized');
  assert.deepEqual(t.notices, [{ channelId: t.channel.id, code: 'unauthorized' }]);
  // Канал сломан — следующие сообщения не принимаются.
  assert.deepEqual(await t.send(t.textMessage('Ау?')), { status: 200, outcomes: ['ignored'] });
  assert.equal(t.notices.length, 1);
});

test('статус доставки с ошибкой оплаты — код на карточке; журнал не записался — 500', async () => {
  const t = await setup();
  await t.post(
    t.payload([], {
      statuses: [{ id: 'wamid.out1', status: 'failed', errors: [{ code: 131042 }] }],
    }),
  );
  assert.equal(t.channels.get(t.channel.id)?.lastErrorCode, 'payment_required');
  assert.equal(t.channels.get(t.channel.id)?.status, 'connected');

  t.journal.enqueue = async () => {
    throw Object.assign(new Error('db down'), { code: 'ECONNRESET' });
  };
  assert.deepEqual(await t.send(t.textMessage('Есть доставка?')), { status: 500 });
  assert.equal(t.api.sent.length, 0);
});

test('сообщение клиенту по записи агента: только в окне 24 часа и не после «стоп»', async () => {
  const t = await setup();
  const visitor = `wa:${CLIENT}`;
  assert.equal(await t.runtime.notifyCustomer('bot-1', visitor, 'x'), 'outside_window', 'не писал');
  await t.send(t.textMessage('Есть доставка?'));
  const before = t.api.sent.length;
  const check = { check: true };
  assert.equal(await t.runtime.notifyCustomer('bot-1', visitor, '', check), 'can_send');
  assert.equal(t.api.sent.length, before, 'проверка ничего не отправляет');
  assert.equal(await t.runtime.notifyCustomer('bot-1', visitor, 'Запись подтверждена'), 'sent');
  assert.equal(t.api.sent.length, before + 1);
  assert.equal(t.api.sent.at(-1)!.to, CLIENT);
  assert.equal(t.api.sent.at(-1)!.text, 'Запись подтверждена');
  assert.equal(await t.runtime.notifyCustomer('bot-x', visitor, 'x'), 'no_channel');

  t.clock.now = NOW + SERVICE_WINDOW_MS + 60_000;
  assert.equal(await t.runtime.notifyCustomer('bot-1', visitor, 'x'), 'outside_window');
  assert.equal(t.api.sent.length, before + 1);

  t.clock.now = NOW + 2 * SERVICE_WINDOW_MS;
  await t.send(t.textMessage('Стоп'));
  assert.equal(await t.runtime.notifyCustomer('bot-1', visitor, 'x'), 'stopped');
});

test('«Черновик» в WhatsApp: «Ответ проверяет сотрудник», ответ после «Отправить»; срок — диалог заявки', async () => {
  const t = await setup({ draft: true, reply: () => 'Доставка 300 ₽.' });
  await t.send(t.textMessage('Есть доставка?'));
  // Первый ответ в WhatsApp — с пометкой ИИ (раздел 9a), дальше — «проверяет сотрудник».
  assert.deepEqual(
    t.api.sent.map((item) => item.text),
    ['Отвечает ИИ-помощник «Лиса».\n\nОтвет проверяет сотрудник, пришлём сюда.'],
  );
  const conversation = (await t.store.listConversations(OWNER, 'bot-1', 10))[0]!;
  const draft = (await t.store.pendingDraft('bot-1', conversation.id))!;
  const sent = await t.bots.decideDraft(OWNER, draft.id, { kind: 'send' });
  assert.ok(sent.ok);
  assert.equal(sent.message.delivery, 'sent');
  assert.equal(t.api.sent.at(-1)!.text, 'Доставка 300 ₽.');

  // Новый вопрос через час — снова «проверяет»; владелец молчит — срок, предложение и форма.
  t.clock.now += 61 * 60_000;
  await t.send(t.textMessage('А в субботу?'));
  assert.equal(t.api.sent.at(-1)!.text, 'Ответ проверяет сотрудник, пришлём сюда.');
  t.clock.now += 15 * 60_000;
  assert.equal(await t.bots.expireDrafts(), 1);
  await t.runtime.idle();
  assert.deepEqual(
    t.api.sent.slice(-2).map((item) => item.text),
    [
      'Сотрудник не успел проверить ответ. Оставьте контакт — вам ответят.',
      'Оставьте контакт — вам ответят. Как к вам обращаться?',
    ],
  );
});
