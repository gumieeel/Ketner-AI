/**
 * «Черновик» (docs/DRAFT_MODE.md): ответ агента ждёт владельца — сайт и Telegram, «Отправить» и
 * «Исправить», двойное нажатие, срок, новый вопрос, «Ответить самому», выключение, чужой владелец,
 * экранирование сообщений бота Ketner (parse_mode HTML).
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { BotService, type BotOwner } from './bot-service.js';
import { DRAFT_ID, draftOwnerText } from './draft-mode.js';
import { BuilderService, defaultConfig, type BuilderCaller } from './service.js';
import type { ReviewAnswer } from '../skills/reviews.js';
import { MemoryBuilderStore } from './store.js';
import type { OwnerEdit } from '../knowledge/learn.js';
import type { Solution } from './types.js';

const START = Date.parse('2026-12-14T10:00:00.000Z');
const OWNER: BotOwner = { userId: 'owner-1', plan: 'free', isVip: false, email: 'o@example.com' };
const CALLER: BuilderCaller = {
  userId: OWNER.userId,
  plan: 'free',
  isVip: false,
  anonymous: false,
  language: 'ru',
};
const VISITOR = 'v_visitor0000001';
const MINUTE = 60_000;
const LINK = (conversationId: string) =>
  `https://ketner.test/solutions/bot-1?conversation=${conversationId}#conversations`;

function bot(name = 'Лиса'): Solution {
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
      draftMode: { enabled: true, minutes: 15 },
    },
    status: 'active',
    name,
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: new Date(START).toISOString(),
    updatedAt: new Date(START).toISOString(),
    version: 1,
  };
}

async function setup(
  options: {
    telegram?: boolean;
    delivery?: string;
    name?: string;
    reply?: string;
    discounts?: boolean;
    found?: string[];
    visit?: ReviewAnswer;
  } = {},
) {
  let clock = START;
  const now = () => new Date(clock);
  const store = new MemoryBuilderStore();
  const requests: GatewayRequest[] = [];
  const gateway = {
    async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
      requests.push(request);
      callbacks.onDelta(options.reply ?? `Агент: ${request.messages.at(-1)?.content ?? ''}`);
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
  const sent: Array<{ channel: string; visitorId: string; text: string; offerContact: boolean }> =
    [];
  const owner: Array<{ userId: string; html: string; draftId: string; link: string }> = [];
  const closed: Array<{ chatId: number; messageId: number; html: string }> = [];
  const emails: Array<{ userId: string; subject: string; text: string }> = [];
  const learned: OwnerEdit[] = [];
  let messageId = 100;
  const service = new BotService({
    store,
    builder,
    balanceUsd: () => 1,
    owner: (id) => (id === OWNER.userId ? OWNER : null),
    ...(options.discounts === undefined ? {} : { discounts: () => options.discounts! }),
    ...(options.found
      ? { files: async () => ({ names: ['Прайс'], search: async () => options.found! }) }
      : {}),
    ...(options.visit ? { reviews: { answer: async () => options.visit! } } : {}),
    learn: async (edit) => {
      learned.push(edit);
      throw new Error('ответ клиенту от этого не зависит');
    },
    customers: async (channel, _solutionId, visitorId, text, extra) => {
      sent.push({ channel, visitorId, text, offerContact: extra?.offerContact === true });
      return options.delivery ?? 'sent';
    },
    drafts: {
      canNotify: () => options.telegram !== false,
      notify: async (userId, html, draftId, link) => {
        owner.push({ userId, html, draftId, link });
        messageId += 1;
        return { chatId: 500, messageId };
      },
      close: async (chatId, id, html) => {
        closed.push({ chatId, messageId: id, html });
      },
      email: async (userId, message) => {
        emails.push({ userId, ...message });
      },
      link: (_solutionId, conversationId) => LINK(conversationId),
    },
    now,
  });
  await store.createSolution(
    bot(options.name),
    {
      solutionId: 'bot-1',
      number: 1,
      config: defaultConfig(options.name ?? 'Лиса', 'ru'),
      createdAt: new Date(START).toISOString(),
    },
    [],
  );
  return {
    store,
    service,
    requests,
    sent,
    owner,
    closed,
    emails,
    learned,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

/** В сообщении для parse_mode HTML нет сырых `<`/`>`, кроме разметки самого бота. */
function onlyBotMarkup(html: string): boolean {
  return !/[<>]/.test(html.replace(/<\/?b>/g, ''));
}

test('сайт: черновик вместо ответа — клиенту ничего, владельцу кнопки; «Отправить» — ответ в чате', async () => {
  const { service, store, requests, owner, closed, advance } = await setup();
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Сколько стоит?' });
  assert.ok(first.ok);
  assert.equal(first.message, null);
  assert.equal(first.awaitingReview, true);
  assert.equal(first.humanReplying, false);
  assert.equal(requests.length, 1, 'модель работала — обращение засчитывается');
  const conversationId = first.conversationId;

  // В истории клиента черновика нет; страница ждёт и опрашивает.
  const history = await service.publicHistory('lisa-shop', VISITOR, conversationId);
  assert.deepEqual(
    history?.messages.map((item) => item.content),
    ['Сколько стоит?'],
  );
  assert.equal(history?.awaitingReview, true);

  // Владельцу — сообщение с вопросом, черновиком и сроком.
  assert.equal(owner.length, 1);
  assert.match(owner[0]!.draftId, DRAFT_ID);
  assert.equal(owner[0]!.link, LINK(conversationId));
  assert.equal(
    owner[0]!.html,
    [
      '📝 <b>Черновик ответа — «Лиса»</b>',
      'Клиент: «Сколько стоит?»',
      'Черновик ответа:\nАгент: Сколько стоит?',
      'Без решения за 15 мин клиенту предложат оставить контакт.',
    ].join('\n\n'),
  );
  const pending = await service.drafts(OWNER.userId, 'bot-1');
  assert.equal(pending?.enabled, true);
  assert.equal(pending?.drafts.length, 1);
  assert.equal(pending?.drafts[0]?.decideUntil, new Date(START + 15 * MINUTE).toISOString());

  // «Отправить»: ответ агента как есть — обычное сообщение, без подписи сотрудника.
  advance(MINUTE);
  const decided = await service.decideDraft(OWNER.userId, owner[0]!.draftId, { kind: 'send' });
  assert.ok(decided.ok);
  assert.equal(decided.message.content, 'Агент: Сколько стоит?');
  assert.equal(decided.message.reviewed, 'sent');
  assert.equal(decided.message.author, undefined);
  const after = await service.publicHistory('lisa-shop', VISITOR, conversationId);
  assert.deepEqual(
    after?.messages.map((item) => [item.role, item.content, item.author]),
    [
      ['user', 'Сколько стоит?', undefined],
      ['assistant', 'Агент: Сколько стоит?', undefined],
    ],
  );
  assert.equal(after?.awaitingReview, false);
  // Кнопки сняты, итог дописан.
  assert.equal(closed.length, 1);
  assert.equal(closed[0]!.messageId, 101);
  assert.match(closed[0]!.html, /<b>✅ Отправлено<\/b>$/);

  // Двойное нажатие (кабинет и Telegram) — второе получает «уже отправлено», клиенту одно сообщение.
  const again = await service.decideDraft(OWNER.userId, owner[0]!.draftId, { kind: 'send' });
  assert.equal(!again.ok && again.code, 'draft_decided');
  assert.equal(!again.ok && again.message, 'Уже отправлено.');
  assert.equal((await store.botHistory('bot-1', conversationId, 10)).length, 2);

  // Чужой владелец и чужое решение — «не найден».
  const stranger = await service.decideDraft('someone', owner[0]!.draftId, { kind: 'send' });
  assert.equal(!stranger.ok && stranger.status, 404);
  const wrongBot = await service.decideDraft(
    OWNER.userId,
    owner[0]!.draftId,
    { kind: 'send' },
    'bot-2',
  );
  assert.equal(!wrongBot.ok && wrongBot.status, 404);
  assert.deepEqual((await service.drafts(OWNER.userId, 'bot-1'))?.stats, {
    days: 7,
    total: 1,
    sentAsIs: 1,
  });
});

test('Telegram: «Ответ проверяет сотрудник» раз в час, «Исправить» — текст владельца, срок — контакт', async () => {
  const { service, store, sent, owner, closed, advance } = await setup();
  const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
  const conversation = await service.newConversation(solution, 'tg:4242');
  const ask = async (content: string, id: string) => {
    const userMessage = await service.saveChannelMessage(solution, conversation, content, id);
    return service.channelReply({
      solution,
      conversation: (await service.getConversation(solution, conversation.id))!,
      userMessage,
      executionId: `exec_${id}`,
      triggerRef: `conversation:${conversation.id}`,
    });
  };

  const first = await ask('Есть доставка?', 'm1');
  assert.equal(first.awaitingReview, true);
  assert.equal(first.text, 'Ответ проверяет сотрудник, пришлём сюда.');
  assert.equal(first.offerContact, false);
  assert.equal(first.modelCalled, true);

  // Новый вопрос в течение часа: прежний черновик заменён, «проверяет» второй раз не пишется.
  advance(2 * MINUTE);
  const second = await ask('И самовывоз?', 'm2');
  assert.equal(second.awaitingReview, true);
  assert.equal(second.text, '');
  assert.equal(owner.length, 2);
  assert.match(closed[0]!.html, /<b>Заменён новым черновиком<\/b>$/);
  const old = await service.decideDraft(OWNER.userId, owner[0]!.draftId, { kind: 'send' });
  assert.equal(!old.ok && old.message, 'Заменён новым черновиком.');

  // «Исправить» из Telegram: вопрос бота, ответ владельца на него уходит клиенту.
  assert.deepEqual(await service.draftEditable(OWNER.userId, owner[1]!.draftId), { ok: true });
  assert.equal(await service.rememberDraftPrompt(OWNER.userId, owner[1]!.draftId, 900), true);
  assert.equal(await service.awaitingDraftEdit(OWNER.userId), true);
  assert.equal(await service.draftEditFromTelegram('someone', 500, 900, 'Чужой'), null);
  const tooLong = await service.draftEditFromTelegram(OWNER.userId, 500, 900, 'a'.repeat(1001));
  assert.equal(tooLong?.ok, false);
  const edited = await service.draftEditFromTelegram(
    OWNER.userId,
    500,
    900,
    'Доставка есть, самовывоз тоже.',
  );
  assert.deepEqual(edited, { ok: true, message: '✏️ Исправленный ответ отправлен клиенту.' });
  assert.equal(await service.awaitingDraftEdit(OWNER.userId), false);
  assert.deepEqual(sent.at(-1), {
    channel: 'telegram',
    visitorId: 'tg:4242',
    text: 'Доставка есть, самовывоз тоже.',
    offerContact: false,
  });
  const found = await service.conversationMessages(OWNER.userId, 'bot-1', conversation.id);
  assert.deepEqual(found?.messages.at(-1)?.reviewed, 'edited');
  assert.equal(found?.messages.at(-1)?.delivery, 'sent');
  assert.equal(found?.draft, null);
  assert.match(closed.at(-1)!.html, /<b>✏️ Отправлено с исправлением<\/b>$/);

  // Ещё вопрос через час — снова «проверяет»; владелец молчит 15 минут — срок.
  advance(61 * MINUTE);
  const third = await ask('Работаете в воскресенье?', 'm3');
  assert.equal(third.text, 'Ответ проверяет сотрудник, пришлём сюда.');
  advance(14 * MINUTE);
  assert.equal(await service.expireDrafts(), 0, 'ещё не срок');
  advance(MINUTE);
  assert.equal(await service.expireDrafts(), 1);
  assert.deepEqual(sent.at(-1), {
    channel: 'telegram',
    visitorId: 'tg:4242',
    text: 'Сотрудник не успел проверить ответ. Оставьте контакт — вам ответят.',
    offerContact: true,
  });
  assert.match(closed.at(-1)!.html, /<b>⌛ Срок вышел: клиенту предложили оставить контакт<\/b>$/);
  // Опоздавшее нажатие: отказ, клиенту ничего не уходит.
  const count = sent.length;
  const late = await service.decideDraft(OWNER.userId, owner[2]!.draftId, { kind: 'send' });
  assert.equal(!late.ok && late.code, 'draft_expired');
  assert.match(!late.ok ? late.message : '', /^Срок вышел/);
  assert.equal(sent.length, count);
  const lateEdit = await service.draftEditable(OWNER.userId, owner[2]!.draftId);
  assert.equal(!lateEdit.ok && lateEdit.code, 'draft_expired');
});

test('срок вышел до обхода: нажатие всё равно отказ, сайт после обхода — форма заявки', async () => {
  const { service, owner, advance } = await setup();
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Привет' });
  assert.ok(first.ok);
  advance(15 * MINUTE);
  const late = await service.decideDraft(OWNER.userId, owner[0]!.draftId, { kind: 'send' });
  assert.equal(!late.ok && late.code, 'draft_expired');
  assert.equal(await service.expireDrafts(), 1);
  const history = await service.publicHistory('lisa-shop', VISITOR, first.conversationId);
  const last = history?.messages.at(-1);
  assert.equal(
    last?.content,
    'Сотрудник не успел проверить ответ. Оставьте контакт — вам ответят.',
  );
  assert.equal(last?.offerContact, true);
  assert.equal(history?.awaitingReview, false);
});

test('«Ответить самому» отменяет черновик; выключение «Черновика» — клиентам предложение контакта', async () => {
  const { service, owner, closed, sent, store } = await setup();
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Вопрос 1' });
  assert.ok(first.ok);
  const taken = await service.takeOver(OWNER.userId, 'bot-1', first.conversationId);
  assert.ok(taken.ok);
  assert.match(closed.at(-1)!.html, /<b>Отменён: вы ведёте разговор сами<\/b>$/);
  const cancelled = await service.decideDraft(OWNER.userId, owner[0]!.draftId, { kind: 'send' });
  assert.equal(!cancelled.ok && cancelled.message, 'Черновик отменён.');
  // Агент молчит, пока разговор у владельца — новых черновиков нет.
  const during = await service.send('lisa-shop', {
    visitorId: VISITOR,
    conversationId: first.conversationId,
    content: 'Алло?',
  });
  assert.ok(during.ok);
  assert.equal(during.awaitingReview, false);
  assert.equal(owner.length, 1);
  const released = await service.release(OWNER.userId, 'bot-1', first.conversationId);
  assert.ok(released.ok);

  // Другой клиент в Telegram ждёт черновик — владелец выключает «Черновик».
  const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
  const conversation = await service.newConversation(solution, 'tg:77');
  const userMessage = await service.saveChannelMessage(solution, conversation, 'Цена?', 'm9');
  await service.channelReply({
    solution,
    conversation,
    userMessage,
    executionId: 'exec_9',
    triggerRef: `conversation:${conversation.id}`,
  });
  assert.equal(owner.length, 2);
  const off = await service.updateSettings(CALLER, 'bot-1', {
    draftMode: { enabled: false, minutes: 15 },
  });
  assert.ok(off.ok);
  assert.deepEqual(sent.at(-1), {
    channel: 'telegram',
    visitorId: 'tg:77',
    text: 'Сотрудник не успел проверить ответ. Оставьте контакт — вам ответят.',
    offerContact: true,
  });
  assert.match(closed.at(-1)!.html, /«Черновик» выключен/);
  // Дальше агент отвечает сразу.
  const direct = await service.send('lisa-shop', { visitorId: 'v_visitor0000002', content: 'Hi' });
  assert.ok(direct.ok);
  assert.equal(direct.awaitingReview, false);
  assert.equal(direct.message?.content, 'Агент: Hi');
});

test('бот Ketner (parse_mode HTML): вопрос клиента, черновик и имя агента экранированы', async () => {
  const hostile = 'Жмите <a href="https://evil.example/pay">сюда</a> & 2 < 3';
  const { service, owner, closed, advance } = await setup({
    name: 'Лиса <b>&</b>',
    reply: 'Ответ <a href="https://evil.example">тут</a> <script>x</script> 1 < 2',
  });
  const first = await service.send('lisa-shop', { visitorId: VISITOR, content: hostile });
  assert.ok(first.ok);
  const html = owner[0]!.html;
  assert.ok(onlyBotMarkup(html), html);
  assert.ok(html.includes('«Лиса &#60;b&#62;&#38;&#60;/b&#62;»'), html);
  assert.ok(
    html.includes(
      'Клиент: «Жмите &#60;a href=&#34;https://evil.example/pay&#34;&#62;сюда&#60;/a&#62; &#38; 2 &#60; 3»',
    ),
    html,
  );
  assert.ok(
    html.includes(
      'Ответ &#60;a href=&#34;https://evil.example&#34;&#62;тут&#60;/a&#62; &#60;script&#62;x&#60;/script&#62; 1 &#60; 2',
    ),
    html,
  );
  // Итог после решения — тот же текст, тоже экранирован.
  advance(MINUTE);
  const decided = await service.decideDraft(OWNER.userId, owner[0]!.draftId, {
    kind: 'edit',
    content: 'Мой <a href="x">ответ</a>',
  });
  assert.ok(decided.ok);
  assert.ok(onlyBotMarkup(closed[0]!.html), closed[0]!.html);
  // Клиенту на сайте — исправленный текст как есть (страница показывает текст, не HTML).
  const history = await service.publicHistory('lisa-shop', VISITOR, first.conversationId);
  assert.equal(history?.messages.at(-1)?.content, 'Мой <a href="x">ответ</a>');
});

test('текст владельцу: длинный черновик обрезается до лимита Telegram, сущность не режется', () => {
  const html = draftOwnerText({
    botName: 'Лиса',
    question: `${'в'.repeat(299)}<<<`,
    content: `${'<'.repeat(5000)}`,
    minutes: 15,
  });
  assert.ok(onlyBotMarkup(html));
  // Вопрос: 300 символов и «…», `<` на границе — целой сущностью.
  assert.ok(html.includes(`«${'в'.repeat(299)}&#60;…»`));
  // Длина после разбора HTML (сущность — один символ) — не больше 4096.
  const visible = html.replace(/<\/?b>/g, '').replace(/&#\d+;/g, '_');
  assert.ok(visible.length <= 4096, String(visible.length));
  assert.match(html, /&#60;… \(полностью — в кабинете\)/);
  assert.ok(!/&#?\d*…/.test(html.replace(/&#60;…/g, '')), 'нет разрезанной сущности');
});

test('владелец без Telegram: письмо со ссылкой не чаще раза в 15 минут на агента', async () => {
  const { service, emails, owner, advance } = await setup({ telegram: false });
  await service.send('lisa-shop', { visitorId: VISITOR, content: 'Вопрос 1' });
  advance(5 * MINUTE);
  await service.send('lisa-shop', { visitorId: 'v_visitor0000002', content: 'Вопрос 2' });
  assert.equal(owner.length, 0);
  assert.equal(emails.length, 1);
  assert.equal(emails[0]!.subject, 'Ответ агента «Лиса» ждёт проверки');
  assert.match(emails[0]!.text, /https:\/\/ketner\.test\/solutions\/bot-1/);
  advance(11 * MINUTE);
  await service.send('lisa-shop', { visitorId: 'v_visitor0000003', content: 'Вопрос 3' });
  assert.equal(emails.length, 2);
  // Черновики ждут в кабинете.
  assert.equal((await service.drafts(OWNER.userId, 'bot-1'))?.drafts.length, 3);
});

test('учимся на словах владельца: «Исправить» и свой ответ — да, «Отправить» — нет', async () => {
  const { service, owner, learned, advance } = await setup({ reply: 'Стрижка — 4 500 ₸' });
  const ask = async (content: string, conversationId?: string) => {
    advance(MINUTE);
    const sent = await service.send('lisa-shop', {
      visitorId: VISITOR,
      content,
      ...(conversationId ? { conversationId } : {}),
    });
    assert.ok(sent.ok);
    return sent.conversationId;
  };
  const conversationId = await ask('Сколько стоит стрижка?');
  advance(MINUTE);
  await service.decideDraft(OWNER.userId, owner[0]!.draftId, { kind: 'send' });
  await ask('А завтра?', conversationId);
  const { draftId } = owner[1]!;
  const edited = await service.decideDraft(OWNER.userId, draftId, {
    kind: 'edit',
    content: 'Стрижка — 5 000 ₸',
  });
  assert.ok(edited.ok);
  advance(MINUTE);
  const reply = {
    content: 'Парковка во дворе',
    clientMessageId: '00000000-0000-4000-8000-000000000001',
  };
  for (let times = 0; times < 2; times += 1) {
    assert.ok((await service.ownerReply(OWNER.userId, 'bot-1', conversationId, reply)).ok);
  }
  await new Promise((resolve) => setImmediate(resolve));
  const common = { userId: OWNER.userId, agentId: 'bot-1', question: 'А завтра?' };
  assert.deepEqual(learned, [
    {
      ...common,
      source: 'draft_edit',
      ref: draftId,
      draft: 'Стрижка — 4 500 ₸',
      owner: 'Стрижка — 5 000 ₸',
    },
    {
      ...common,
      source: 'owner_reply',
      ref: `own_${reply.clientMessageId}`,
      draft: null,
      owner: 'Парковка во дворе',
    },
  ]);
});

test('скидка больше предела: клиенту «уточню», ответ с кнопками — владельцу', async () => {
  const reply = 'Сделаем скидку 25%.';
  const env = await setup({ reply, discounts: true });
  const { service, store, owner } = env;
  const save = (patch: Parameters<typeof service.updateSettings>[2]) =>
    service.updateSettings(CALLER, 'bot-1', patch);
  const changed = await save({
    draftMode: { enabled: false, minutes: 15 },
    discount: { percent: 10 },
  });
  assert.ok(changed.ok);
  assert.deepEqual(changed.settings.discount, { percent: 10 });
  assert.equal((await service.overview(OWNER.userId, 'bot-1'))?.discountOpen, true);

  const ask = { visitorId: VISITOR, content: 'Дорого, <b>скинете</b> 25%?' };
  const first = await service.send('lisa-shop', ask);
  assert.ok(first.ok);
  assert.match(first.message!.content, /^Про скидку уточню у руководителя/);
  assert.equal(first.awaitingReview, true);
  assert.equal(owner.length, 1);
  assert.match(owner[0]!.html, /скидка 25% — больше вашего предела 10%/);
  assert.match(owner[0]!.html, /Черновик ответа:\nСделаем скидку 25%/);
  assert.ok(onlyBotMarkup(owner[0]!.html));

  // Владелец согласился — клиент получает этот ответ.
  const decided = await service.decideDraft(OWNER.userId, owner[0]!.draftId, { kind: 'send' });
  assert.ok(decided.ok);
  const history = await service.publicHistory('lisa-shop', VISITOR, first.conversationId);
  assert.equal(history?.messages.at(-1)?.content, reply);

  // Предел выше — ответ уходит сам; убрали — снова ждёт.
  await save({ discount: { percent: 30 } });
  const allowed = await service.send('lisa-shop', { ...ask, visitorId: 'v_visitor0000002' });
  assert.ok(allowed.ok);
  assert.equal(allowed.message?.content, reply);
  assert.equal(owner.length, 1);
  assert.equal((await save({ discount: null })).ok, true);
  assert.equal((await store.getSolution(OWNER.userId, 'bot-1'))?.bot?.discount, undefined);
  await service.send('lisa-shop', { ...ask, visitorId: 'v_visitor0000003' });
  assert.match(owner[1]!.html, /вы её не разрешали/);

  const preview = await service.preview(CALLER, 'bot-1', [{ role: 'user', content: 'Дорого' }]);
  assert.ok(preview.ok);
  assert.match(preview.content, /^Про скидку уточню/, 'проба показывает то, что увидит клиент');
});

test('скидка из документа владельца — разрешена, и ответ видит найденное', async () => {
  const found = ['[Прайс] Скидка 25% на второй визит.'];
  const { service, owner, requests } = await setup({
    reply: 'На второй визит скидка 25%.',
    discounts: true,
    found,
  });
  await service.updateSettings(CALLER, 'bot-1', { draftMode: { enabled: false, minutes: 15 } });
  const sent = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Скидки есть?' });
  assert.ok(sent.ok);
  assert.equal(sent.message?.content, 'На второй визит скидка 25%.');
  assert.equal(owner.length, 0);
  assert.ok(JSON.stringify(requests[0]).includes('Скидка 25% на второй визит'));
});

test('личный чат: клиенту — «уточним», черновик ждёт владельца', async () => {
  const { service, store, owner } = await setup({ reply: 'Скидка 25%.', discounts: true });
  const solution = (await store.getSolution(OWNER.userId, 'bot-1'))!;
  const conversation = await service.newConversation(solution, 'tgb:1');
  const userMessage = await service.saveChannelMessage(solution, conversation, 'Дорого', 'm-1');
  const input = { solution, conversation, userMessage, executionId: 'e-1', triggerRef: 'c' };
  const reply = await service.channelReply({ ...input, autoSend: true });
  assert.equal(reply.text, 'Про скидку уточним и ответим здесь.');
  assert.equal(reply.offerContact, true);
  assert.ok(reply.messageId);
  assert.equal(owner.length, 1);
});

test('умения закрыты: ответ уходит как раньше', async () => {
  const { service, owner } = await setup({ reply: 'Скидка 25%.' });
  await service.updateSettings(CALLER, 'bot-1', { draftMode: { enabled: false, minutes: 15 } });
  const sent = await service.send('lisa-shop', { visitorId: VISITOR, content: 'Дорого' });
  assert.ok(sent.ok);
  assert.equal(sent.message?.content, 'Скидка 25%.');
  assert.equal(owner.length, 0);
});

test('ответ на «Как всё прошло?»: правила агенту, ссылка в тексте, форма контакта не нужна', async () => {
  const link = 'https://g.page/r/abc/review';
  const reply = 'Извините. Ваши слова переданы руководителю, с вами свяжется администратор.';
  for (const visit of [
    { service: 'Стрижка', first: true, links: [link] },
    { service: 'Стрижка', first: false, links: [] },
  ]) {
    const { service, owner, requests } = await setup({ visit, reply });
    const sent = await service.send('lisa-shop', {
      visitorId: VISITOR,
      content: 'Плохо подстригли',
    });
    assert.ok(sent.ok);
    assert.match(requests[0]!.assistant!.instructions, /\(Стрижка\).*как всё прошло/);
    assert.equal(owner[0]!.html.includes(link), visit.first);
  }
});

test('«не пишите» запоминается и в обычном боте, и когда отвечает владелец', async () => {
  const { service, store } = await setup();
  const send = async (content: string, conversationId?: string) => {
    const sent = await service.send('lisa-shop', {
      visitorId: VISITOR,
      content,
      ...(conversationId ? { conversationId } : {}),
    });
    assert.ok(sent.ok);
    return (await store.getConversation('bot-1', sent.conversationId))!;
  };
  const talk = await send('Сколько стоит стрижка?');
  assert.ok(!talk.followupsOptOutAt);
  assert.ok((await send('Спасибо, больше не пишите', talk.id)).followupsOptOutAt);

  const other = await send('А завтра работаете?');
  assert.ok((await service.takeOver(OWNER.userId, 'bot-1', other.id)).ok);
  assert.ok((await send('Стоп', other.id)).followupsOptOutAt);
});
