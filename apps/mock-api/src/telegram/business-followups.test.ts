import assert from 'node:assert/strict';
import test from 'node:test';
import { BotService } from '../builder/bot-service.js';
import type { FollowupTurn } from '../builder/followup-writer.js';
import { BuilderService, defaultConfig } from '../builder/service.js';
import { MemoryBuilderStore, PostgresBuilderStore } from '../builder/store.js';
import type { Solution } from '../builder/types.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { openTestSql } from '../testing/sql.js';
import { MemoryBusinessChatStore } from './business-chat-store.js';
import {
  BOT_DRAFT_TTL_MS,
  BusinessFollowups,
  followupLanguage,
  followupText,
  planSteps,
} from './business-followups.js';
import type { BusinessDelivery } from './business-replies.js';
import { MemoryBusinessConnectionStore } from './business-store.js';
import { followupAnswer, followupOwnerText, type FollowupNotice } from './followup-notice.js';
import {
  MemoryFollowupStore,
  PostgresFollowupStore,
  type Followup,
  type FollowupStore,
} from './followup-store.js';

/**
 * Шаг 1e-2 (docs/PRODUCT_V2.md, 1.4): напоминания замолчавшему клиенту. Бот сам пишет не больше
 * одного раза и только в окне 24 часа; остальное готовится владельцу; «не пишите» — стоп сразу.
 */

const OWNER = 'owner-1';
const CUSTOMER = 777;
const CONNECTION = 'biz-1';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Среда, 14:00 в Алматы (UTC+5): через 22 часа — 12:00 следующего дня. */
const NOW = Date.parse('2026-12-23T09:00:00Z');
const TZ = 'Asia/Almaty';

function solution(): Solution {
  return {
    id: 'bot-1',
    ownerId: OWNER,
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: 'lotos',
      greeting: '',
      quickReplies: [],
      dailyCapCredits: 1000,
      corrections: [],
      followups: { enabled: true },
    },
    status: 'active',
    name: 'Салон',
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    version: 1,
  };
}

async function setup(mode: 'draft' | 'auto' = 'auto') {
  const clock = { now: NOW };
  const switches = { enabled: true, auto: true, listed: false };
  const store = new MemoryBuilderStore();
  const item = solution();
  await store.createSolution(
    item,
    {
      solutionId: item.id,
      number: 1,
      config: defaultConfig(item.name, 'ru'),
      createdAt: item.createdAt,
    },
    [],
  );
  const connections = new MemoryBusinessConnectionStore(() => clock.now);
  await connections.save({
    id: CONNECTION,
    userId: OWNER,
    tgUserId: 501,
    userChatId: 501,
    canReply: true,
    canReadMessages: false,
    isEnabled: true,
  });
  await connections.setSolution(OWNER, CONNECTION, item.id);
  await connections.setMode(OWNER, CONNECTION, mode);
  const chats = new MemoryBusinessChatStore();
  const rows = new MemoryFollowupStore();
  const sent: string[] = [];
  const delivery = { value: 'sent' as BusinessDelivery };
  const notices: FollowupNotice[] = [];
  const telegram = { up: true };
  /** Фраза модели (1e-3b): по умолчанию её нет — шаблон. */
  const writer = {
    turns: [] as Array<readonly FollowupTurn[]>,
    write: async (): Promise<{ line: string | null; code: string | null }> => ({
      line: null,
      code: 'rejected',
    }),
  };
  const followups = new BusinessFollowups({
    followups: () => rows,
    solutions: () => store,
    connections: () => connections,
    chats: () => chats,
    send: async (_solution, visitorId, text) => {
      assert.equal(visitorId, `tgb:${CUSTOMER}`);
      if (delivery.value === 'sent') sent.push(text);
      return delivery.value;
    },
    write: async (_solution, _taskId, _language, turns) => {
      writer.turns.push(turns);
      return writer.write();
    },
    notify: async (userId, notice) => {
      assert.equal(userId, OWNER);
      if (!telegram.up) throw new Error('Telegram не принял сообщение');
      notices.push(notice);
    },
    enabled: () => switches.enabled,
    inMorningList: async () => switches.listed,
    autoEnabled: () => switches.auto,
    timeZoneOf: () => TZ,
    now: () => clock.now,
    log: () => {},
  });
  const bots = new BotService({
    store,
    builder: new BuilderService({
      store,
      discovery: new MemoryDiscoveryStore(),
      gateway: { stream: async () => assert.fail('модель не вызывается') },
    }),
    balanceUsd: () => 1,
    owner: () => ({ userId: OWNER, plan: 'free', isVip: false }),
    now: () => new Date(clock.now),
    followups: () => followups,
  });
  const conversation = await bots.newConversation(item, `tgb:${CUSTOMER}`);
  await chats.setConversation(CONNECTION, CUSTOMER, conversation.id);
  let messages = 0;
  /** Клиент написал — как в BusinessReplies.receive. */
  const customer = async (text: string) => {
    await chats.noteInbound(CONNECTION, CUSTOMER, new Date(clock.now).toISOString());
    await bots.noteSalesInbound(item.id, conversation.id, text);
    await bots.saveChannelMessage(item, conversation, text, `m-${(messages += 1)}`);
  };
  /** Ответ агента ушёл клиенту. */
  const agent = (text = 'Стрижка — 2000 ₸. Записать вас?') =>
    bots.noteSalesReply(item, conversation.id, text, false);
  const list = () =>
    [...rows.rows.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.step - b.step)
      .map((row) => `${row.step}:${row.delivery}:${row.skipReason ?? row.status}`);
  const step = (number: number) =>
    [...rows.rows.values()].filter((row) => row.step === number).at(-1)!;
  return {
    clock,
    switches,
    store,
    item,
    connections,
    chats,
    rows,
    sent,
    delivery,
    notices,
    telegram,
    writer,
    followups,
    bots,
    conversation,
    customer,
    agent,
    list,
    step,
    after: async (ms: number) => {
      clock.now = NOW + ms;
      await followups.sweep();
    },
  };
}

const hourIn = (ms: number) =>
  Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(
      ms,
    ),
  );

test('сроки: 22 часа, 3 и 7 дней; ночь сдвигается, шаг бота не выходит из окна', () => {
  for (let quarter = 0; quarter < 96; quarter += 1) {
    const inbound = NOW + quarter * 15 * 60_000;
    const steps = planSteps(inbound, TZ);
    assert.deepEqual(
      steps.map((item) => item.step),
      [1, 2, 3],
    );
    for (const item of steps) {
      const hour = hourIn(item.dueMs);
      assert.ok(hour >= 9 && hour < 20, `шаг ${item.step} в ${hour} ч`);
      if (item.delivery === 'bot') {
        assert.equal(item.step, 1);
        const after = item.dueMs - inbound;
        assert.ok(after >= 12 * HOUR && after <= 23.5 * HOUR, `через ${after / HOUR} ч`);
      }
    }
    assert.ok(steps[1]!.dueMs - inbound >= 3 * DAY && steps[2]!.dueMs - inbound >= 7 * DAY);
  }
  assert.equal(planSteps(NOW, TZ)[0]!.dueMs, NOW + 22 * HOUR);
  // Клиент написал в 9:15 утра: через 22 часа ночь, утром окно почти закрыто, вечером рано.
  const early = planSteps(Date.parse('2026-12-23T04:15:00Z'), TZ)[0]!;
  assert.equal(early.delivery, 'owner');
});

test('текст: язык клиента, этап, без цен; первый — с отказом, последний — «больше не будем»', () => {
  assert.equal(followupLanguage('How much?', 'ru'), 'en');
  assert.equal(followupLanguage('Сколько стоит?', 'en'), 'ru');
  assert.equal(followupLanguage('???', 'en'), 'en');
  assert.match(followupText(1, true, 'ru'), /подумать.*не актуально/);
  assert.match(followupText(3, false, 'ru'), /актуален.*не будем/);
  assert.match(followupText(1, true, 'en'), /not interested/);
  for (const step of [1, 2, 3] as const)
    for (const priced of [true, false])
      for (const language of ['ru', 'en'] as const)
        assert.doesNotMatch(followupText(step, priced, language), /\d|[<>]/);
});

test('«Сам»: шаг 1 уходит один раз и виден в разговоре; шаги 2 и 3 ждут владельца', async () => {
  const h = await setup();
  await h.customer('Сколько стоит стрижка?');
  await h.agent();
  await h.agent('Ещё есть укладка');
  assert.deepEqual(h.list(), ['1:bot:scheduled', '2:owner:scheduled', '3:owner:scheduled']);
  await h.after(21 * HOUR);
  assert.equal(h.sent.length, 0);
  await h.after(22 * HOUR);
  await h.after(22 * HOUR + 60_000);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0], followupText(1, true, 'ru'), 'цена уже названа');
  const history = await h.store.botHistory('bot-1', h.conversation.id, 10);
  assert.equal(history.at(-1)?.id, h.step(1).sentMessageId);
  assert.equal(history.at(-1)?.model, null);

  await h.after(3 * DAY);
  await h.after(7 * DAY);
  assert.equal(h.sent.length, 1, 'бот сам больше не пишет');
  assert.deepEqual(h.list(), ['1:bot:sent', '2:owner:drafted', '3:owner:drafted']);
  assert.match(h.step(3).content!, /не будем/);
  // Владельцу — только его шаги: по одному сообщению на готовый текст.
  assert.deepEqual(
    h.notices.map((notice) => [notice.id, notice.delivery]),
    [
      [h.step(2).id, 'owner'],
      [h.step(3).id, 'owner'],
    ],
  );
  assert.ok(h.notices[0]!.html.includes(h.step(2).content!));
  assert.match(h.notices[0]!.html, /tg:\/\/user\?id=777.*Сколько стоит стрижка\?/);
});

test('утренний список «Кому написать сегодня» забирает шаги 2 и 3, первый остаётся', async () => {
  const h = await setup();
  h.switches.listed = true;
  await h.customer('Сколько стоит стрижка?');
  await h.agent();
  assert.deepEqual(h.list(), ['1:bot:scheduled']);
  await h.after(22 * HOUR);
  assert.equal(h.sent.length, 1);

  // Список включили, когда шаги уже ждали: владелец не получает об одном клиенте два сообщения.
  const later = await setup();
  await later.customer('Сколько стоит стрижка?');
  await later.agent();
  await later.after(22 * HOUR);
  later.switches.listed = true;
  await later.after(3 * DAY);
  await later.after(7 * DAY);
  assert.deepEqual(later.list(), ['1:bot:sent', '2:owner:disabled', '3:owner:disabled']);
  assert.deepEqual(later.notices, []);
});

test('1e-3b: фраза модели — внутри шаблона; один вызов на шаг; сбой модели — шаблон в срок', async () => {
  const h = await setup();
  await h.customer('Сколько стоит стрижка?');
  await h.agent();
  h.writer.write = async () => ({ line: 'Подобрать вам день для стрижки?', code: null });
  await h.after(22 * HOUR);
  await h.after(22 * HOUR + 60_000);
  assert.deepEqual(h.sent, [
    'Здравствуйте! Подобрать вам день для стрижки? Если уже не нужно, просто ответьте «не актуально».',
  ]);
  assert.equal(h.writer.turns.length, 1);
  assert.deepEqual(h.writer.turns[0], [{ role: 'customer', text: 'Сколько стоит стрижка?' }]);

  h.writer.write = async () => {
    throw new Error('шлюз недоступен');
  };
  await h.after(3 * DAY);
  assert.equal(h.step(2).content, followupText(2, true, 'ru'));
  assert.equal(h.writer.turns[1]!.at(-1)!.role, 'business', 'прошлое напоминание модель видит');
});

test('1e-3b: пока модель писала, всё изменилось — клиенту ничего не уходит', async () => {
  // Клиент ответил, владелец взял разговор, вернул «Черновик».
  const cases: Array<[string, (h: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, string]> =
    [
      ['клиент ответил', (h) => h.customer('Я ещё думаю'), '1:bot:cancelled'],
      [
        'владелец взял разговор',
        (h) => h.bots.noteSalesHandover(h.item.id, h.conversation.id),
        '1:bot:handed_over',
      ],
      [
        'вернул «Черновик»',
        (h) => h.connections.setMode(OWNER, CONNECTION, 'draft'),
        '1:bot:drafted',
      ],
    ];
  for (const [name, change, expected] of cases) {
    const h = await setup();
    await h.customer('Сколько стоит стрижка?');
    await h.agent();
    h.writer.write = async () => {
      await change(h);
      return { line: 'Подобрать вам день для стрижки?', code: null };
    };
    await h.after(22 * HOUR);
    assert.equal(h.sent.length, 0, name);
    assert.equal(h.list()[0], expected, name);
  }
});

test('клиент ответил: ждущие шаги отменены, ответ отмечен; новая цепочка — без шага бота', async () => {
  const h = await setup();
  await h.customer('Сколько стоит?');
  await h.agent();
  await h.after(22 * HOUR);
  h.clock.now += HOUR;
  await h.customer('Да, думаю');
  assert.deepEqual(h.list(), ['1:bot:sent', '2:owner:cancelled', '3:owner:cancelled']);
  assert.equal(h.step(1).repliedAt, new Date(h.clock.now).toISOString());
  await h.agent();
  assert.deepEqual(h.list().slice(3), ['2:owner:scheduled', '3:owner:scheduled']);
});

test('«не пишите» — стоп сразу и навсегда, даже при выключенном выключателе', async () => {
  const h = await setup();
  await h.customer('Сколько стоит?');
  await h.agent();
  h.switches.enabled = false;
  await h.customer('Не пишите мне больше');
  assert.deepEqual(h.list(), ['1:bot:opt_out', '2:owner:opt_out', '3:owner:opt_out']);
  h.switches.enabled = true;
  await h.customer('А во сколько вы открываетесь?');
  await h.agent('С девяти утра');
  assert.equal(h.rows.rows.size, 3, 'новой цепочки нет');
  await h.after(8 * DAY);
  assert.equal(h.sent.length, 0);
});

test('цепочки нет: выключатель, настройка агента, запись, передача человеку, исключённый чат', async () => {
  const off = await setup();
  off.switches.enabled = false;
  await off.customer('Сколько?');
  await off.agent();
  assert.equal(off.rows.rows.size, 0);

  const unset = await setup();
  const saved = (await unset.store.getSolution(OWNER, 'bot-1'))!;
  const { followups: _followups, ...bot } = saved.bot!;
  await unset.store.updateSolution({ ...saved, bot }, saved.version);
  await unset.customer('Сколько?');
  await unset.agent();
  assert.equal(unset.rows.rows.size, 0, 'без настройки агент не напоминает');

  const handed = await setup();
  await handed.customer('Сколько?');
  await handed.agent('Точную цену уточнит мастер.');
  assert.equal(handed.rows.rows.size, 0);

  const booked = await setup();
  await booked.customer('Запишите');
  const { id } = booked.conversation;
  await booked.store.setSalesStage('bot-1', id, 'booked', [null], new Date(NOW).toISOString());
  await booked.agent();
  assert.equal(booked.rows.rows.size, 0);

  const ignored = await setup();
  await ignored.customer('Сколько?');
  await ignored.chats.ignore(CONNECTION, CUSTOMER, 'owner', new Date(NOW).toISOString());
  await ignored.agent();
  assert.equal(ignored.rows.rows.size, 0);
});

test('перед отправкой условия проверяются снова: запись, настройка, подключение, окно, ночь', async () => {
  const cases: Array<
    [string, (h: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, number?]
  > = [
    [
      'booked',
      (h) =>
        h.store.setSalesStage('bot-1', h.conversation.id, 'booked', ['price'], h.item.createdAt),
    ],
    ['disabled', (h) => h.connections.setMode(OWNER, CONNECTION, 'off')],
    ['taken_over', (h) => takeOver(h)],
    ['window_closed', async () => {}, 24 * HOUR],
    ['quiet_hours', async () => {}, 7 * HOUR],
  ];
  const takeOver = (h: Awaited<ReturnType<typeof setup>>) =>
    h.store.takeOverConversation(
      OWNER,
      'bot-1',
      h.conversation.id,
      new Date(NOW + 22 * HOUR).toISOString(),
      new Date(NOW).toISOString(),
    );
  for (const [reason, change, at] of cases) {
    const h = await setup();
    await h.customer('Сколько?');
    await h.agent();
    if (reason === 'quiet_hours') h.step(1).dueAt = new Date(NOW).toISOString();
    await change(h);
    await h.after(at ?? 22 * HOUR);
    assert.equal(h.sent.length, 0, reason);
    assert.equal(h.step(1).skipReason, reason);
  }
});

test('Telegram не принял — без повтора; точный отказ — снято с причиной', async () => {
  const h = await setup();
  await h.customer('Сколько?');
  await h.agent();
  h.delivery.value = 'error';
  await h.after(22 * HOUR);
  h.delivery.value = 'sent';
  await h.after(22 * HOUR + 60_000);
  assert.equal(h.sent.length, 0);
  assert.equal(h.step(1).status, 'failed');

  const closed = await setup();
  await closed.customer('Сколько?');
  await closed.agent();
  closed.delivery.value = 'outside_window';
  await closed.after(22 * HOUR);
  assert.equal(closed.step(1).skipReason, 'window_closed');
});

test('«Черновик»: шаг 1 ждёт владельца; «Отправить» — один раз; чужой не видит; срок 2 часа', async () => {
  const h = await setup('draft');
  await h.customer('Сколько?');
  await h.agent();
  await h.after(22 * HOUR);
  assert.equal(h.sent.length, 0);
  const { id } = h.step(1);
  assert.equal(h.step(1).status, 'drafted');
  // Срок — 12:00 по Алматы, ждёт 2 часа.
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0]!.html, /Отправить можно до 14:00/);
  assert.deepEqual(await h.followups.send('other', id), { ok: false, code: 'not_found' });
  assert.deepEqual(await h.followups.send(OWNER, id, 'bot-2'), { ok: false, code: 'not_found' });
  const [first, second] = await Promise.all([
    h.followups.send(OWNER, id),
    h.followups.send(OWNER, id),
  ]);
  assert.equal([first, second].filter((item) => item.ok).length, 1);
  assert.equal(h.sent.length, 1);

  const late = await setup('draft');
  await late.customer('Сколько?');
  await late.agent();
  await late.after(22 * HOUR);
  await late.after(22 * HOUR + BOT_DRAFT_TTL_MS + 60_000);
  assert.equal(late.step(1).skipReason, 'expired');
  assert.deepEqual(await late.followups.send(OWNER, late.step(1).id), {
    ok: false,
    code: 'decided',
    status: 'skipped',
  });

  // Окно закрылось, пока текст ждал владельца.
  const shut = await setup('draft');
  await shut.customer('Сколько?');
  await shut.agent();
  await shut.after(23.9 * HOUR);
  shut.clock.now = NOW + 24 * HOUR;
  assert.deepEqual(await shut.followups.send(OWNER, shut.step(1).id), {
    ok: false,
    code: 'not_sent',
    reason: 'window_closed',
  });
});

test('шаги владельца: «Отправил сам» кнопкой или из Telegram; иначе разговор передан; «Не напоминать»', async () => {
  const h = await setup();
  await h.customer('Сколько?');
  await h.agent();
  await h.after(3 * DAY);
  const ready = h.step(2);
  assert.equal(ready.status, 'drafted');
  assert.equal((await h.followups.send(OWNER, ready.id)).ok, false, 'бот шаг 2 не отправляет');
  // Владелец отправил текст клиенту сам — Ketner увидел его сообщение.
  await h.bots.noteOwnerWrote('bot-1', h.conversation.id);
  assert.equal(h.step(2).status, 'owner_sent');
  assert.equal(h.step(3).status, 'scheduled', 'цепочка идёт дальше');
  await h.after(7 * DAY);
  assert.deepEqual(await h.followups.ownerSent('other', h.step(3).id), {
    ok: false,
    code: 'not_found',
  });
  assert.deepEqual(await h.followups.ownerSent(OWNER, h.step(3).id), { ok: true });
  assert.deepEqual(await h.followups.ownerSent(OWNER, h.step(3).id), {
    ok: false,
    code: 'decided',
    status: 'owner_sent',
  });

  const own = await setup();
  await own.customer('Сколько?');
  await own.agent();
  await own.bots.noteOwnerWrote('bot-1', own.conversation.id);
  assert.deepEqual(own.list(), ['1:bot:handed_over', '2:owner:handed_over', '3:owner:handed_over']);

  const dismissed = await setup('draft');
  await dismissed.customer('Сколько?');
  await dismissed.agent();
  await dismissed.after(22 * HOUR);
  assert.deepEqual(await dismissed.followups.dismiss(OWNER, dismissed.step(1).id), { ok: true });
  assert.deepEqual(dismissed.list(), ['1:bot:closed', '2:owner:closed', '3:owner:closed']);
});

test('сообщение владельцу не ушло — текст готов и решается; второго сообщения нет', async () => {
  const h = await setup('draft');
  await h.customer('Сколько?');
  await h.agent();
  h.telegram.up = false;
  await h.after(22 * HOUR);
  h.telegram.up = true;
  await h.after(22 * HOUR + 60_000);
  assert.equal(h.notices.length, 0);
  assert.deepEqual(await h.followups.send(OWNER, h.step(1).id), { ok: true });
});

test('уведомление: текст клиента и название экранированы, ответы на нажатия понятны', () => {
  const html = followupOwnerText({
    agentName: 'Лотос <b>',
    delivery: 'owner',
    chatId: 777,
    question: `<a href="https://evil.test">1 < 2</a>${'я'.repeat(400)}`,
    content: 'Текст & <i>',
  });
  assert.doesNotMatch(html, /<a href="https|<i>|«Лотос <b>/);
  assert.equal(html.match(/<a /g)?.length, 1);
  assert.ok(html.length < 4096);

  const refused = (decision: Parameters<typeof followupAnswer>[1]) => followupAnswer('s', decision);
  assert.deepEqual(followupAnswer('x', { ok: true }).closed, true);
  assert.equal(refused({ ok: false, code: 'not_found' }).closed, false);
  assert.match(refused({ ok: false, code: 'decided', status: 'cancelled' }).message, /уже написал/);
  assert.match(refused({ ok: false, code: 'decided', status: 'failed' }).message, /проверьте чат/);
  assert.match(
    refused({ ok: false, code: 'not_sent', reason: 'window_closed' }).message,
    /24 часа/,
  );
  assert.match(refused({ ok: false, code: 'not_sent', reason: 'opt_out' }).message, /не писать/);
});

async function storeContract(
  store: FollowupStore,
  /** «Не пишите» в разговоре — отметка вне таблицы напоминаний. */
  optOut: (conversationId: string, at: string) => Promise<unknown>,
): Promise<void> {
  const at = (hours: number) => new Date(NOW + hours * HOUR).toISOString();
  const chain = (conversationId: string, anchorMessageId = 'm-1') =>
    ([1, 2, 3] as const).map((step) => ({
      userId: OWNER,
      solutionId: 'bot-1',
      conversationId,
      anchorMessageId,
      step,
      dueAt: at(step),
      delivery: step === 1 ? ('bot' as const) : ('owner' as const),
    }));
  await store.plan(chain('c1'), at(0));
  await store.plan(chain('c1'), at(0));
  assert.deepEqual(await store.due(at(0), 10), []);
  const due = await store.due(at(3), 10);
  assert.deepEqual(
    due.map((row) => row.step),
    [1, 2, 3],
  );
  assert.equal((await store.due(at(3), 2)).length, 2);
  const [one, two, three] = due as [Followup, Followup, Followup];
  assert.match(one.id, /^fu[0-9a-v]{24}$/);
  assert.equal(await store.get('other', one.id), null);
  assert.deepEqual(await store.get(OWNER, one.id), one);

  // Шаг бота: взять один раз, затем «отправлено».
  assert.equal(await store.botSentSince('c1', at(0)), false);
  assert.equal(await store.claim(one.id, 'drafted', 'Текст', at(3)), false);
  assert.equal(await store.claim(one.id, 'scheduled', 'Текст', at(3)), true);
  assert.equal(await store.claim(one.id, 'scheduled', 'Текст', at(3)), false);
  assert.equal((await store.get(OWNER, one.id))?.status, 'failed');
  assert.equal(await store.skip(one.id, 'expired', at(3)), false);
  await store.sent(one.id, 'msg-1', at(4));
  const sent = await store.get(OWNER, one.id);
  assert.equal(sent?.status, 'sent');
  assert.equal(sent?.sentMessageId, 'msg-1');
  assert.equal(sent?.content, 'Текст');
  assert.equal(await store.botSentSince('c1', at(3)), true);
  assert.equal(await store.botSentSince('c1', at(5)), false);

  // Шаги владельца.
  assert.equal(await store.ownerWrote('c1', at(5)), false);
  assert.equal(await store.ownerSent(OWNER, two.id, at(5)), false, 'текст ещё не готов');
  assert.equal(await store.draft(two.id, 'Напомню', at(5)), true);
  assert.equal(await store.draft(two.id, 'Ещё раз', at(5)), false);
  assert.deepEqual(
    (await store.listReady(OWNER, 10)).map((row) => [row.id, row.content]),
    [[two.id, 'Напомню']],
  );
  assert.deepEqual(await store.listReady('other', 10), []);
  assert.equal(await store.ownerSent('other', two.id, at(5)), false);
  assert.equal(await store.ownerSent(OWNER, two.id, at(6)), true);
  await store.inbound('c1', at(7));
  assert.equal((await store.get(OWNER, three.id))?.status, 'cancelled');
  assert.equal((await store.get(OWNER, two.id))?.repliedAt, at(7), 'ответ — на последнее');
  assert.equal((await store.get(OWNER, one.id))?.repliedAt, null);
  await store.inbound('c1', at(8));
  assert.equal((await store.get(OWNER, two.id))?.repliedAt, at(7));

  // Отчёт о пользе (4b): бот отправил в 4, клиент вернулся в 7; отправленное владельцем — не «бот».
  const count = (sent: number, returned: number) => [
    { ownerId: OWNER, solutionId: 'bot-1', sent, returned },
  ];
  assert.deepEqual(await store.followupCountsBetween(at(0), at(20)), count(1, 1));
  assert.deepEqual(await store.followupCountsBetween(at(4), at(7)), count(1, 0));
  assert.deepEqual(await store.followupCountsBetween(at(5), at(20)), count(0, 1));
  assert.deepEqual(await store.followupCountsBetween(at(8), at(20)), []);

  // Точный отказ, сроки готовых текстов, владелец написал сам, стоп.
  await store.plan(chain('c2'), at(0));
  const second = await store.due(at(3), 10);
  assert.equal(second.length, 3);
  await store.claim(second[0]!.id, 'scheduled', 'Текст', at(3));
  await store.notSent(second[0]!.id, 'window_closed', at(3));
  assert.equal((await store.get(OWNER, second[0]!.id))?.skipReason, 'window_closed');
  await store.draft(second[1]!.id, 'Напомню', at(3));
  assert.equal(await store.expire(at(9), at(1), at(9)), 0);
  assert.equal(await store.expire(at(0), at(2.5), at(9)), 1);
  assert.equal((await store.get(OWNER, second[1]!.id))?.skipReason, 'expired');
  await store.draft(second[2]!.id, 'Напомню', at(3));
  assert.equal(await store.ownerWrote('c2', at(9)), true);
  assert.equal((await store.get(OWNER, second[2]!.id))?.status, 'owner_sent');
  await store.plan(chain('c2', 'm-2'), at(9));
  assert.equal(await store.stop('c2', 'opt_out', at(9)), 3);
  assert.equal(await store.stop('c2', 'opt_out', at(9)), 0);
  // Ответ на напоминание — «не пишите»: клиент не вернулся.
  await optOut('c2', at(9));
  await store.inbound('c2', at(9));
  assert.equal((await store.get(OWNER, second[2]!.id))?.repliedAt, at(9));
  assert.deepEqual(await store.followupCountsBetween(at(8), at(20)), []);
}

test('хранилище напоминаний в памяти', async () => {
  await storeContract(new MemoryFollowupStore(), async () => {});
});

test('хранилище напоминаний в Postgres (0027): та же логика; уходит вместе с разговором', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const builder = new PostgresBuilderStore(sql.runner);
  const item = solution();
  await builder.createSolution(
    item,
    {
      solutionId: item.id,
      number: 1,
      config: defaultConfig(item.name, 'ru'),
      createdAt: item.createdAt,
    },
    [],
  );
  for (const id of ['c1', 'c2']) {
    await builder.createConversation({
      id,
      solutionId: item.id,
      ownerId: OWNER,
      visitorId: `tgb:${id}`,
      messageCount: 0,
      createdAt: item.createdAt,
      updatedAt: item.createdAt,
    });
  }
  await storeContract(new PostgresFollowupStore(sql.runner), (id, at) =>
    builder.optOutFollowups(item.id, id, at),
  );
  await builder.deleteConversation(OWNER, item.id, 'c1');
  await builder.deleteConversation(OWNER, item.id, 'c2');
  assert.equal((await sql.runner.query(`SELECT 1 FROM conversation_followups`, [])).length, 0);
});
