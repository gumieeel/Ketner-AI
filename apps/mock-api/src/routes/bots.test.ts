/**
 * Бот для клиентов по HTTP (этап B): публичная страница без входа, кабинет владельца, чужие — 404,
 * лимиты, страница встраивается в чужие сайты, а кабинет — нет.
 */

import { MemoryMailStore } from '../mail/mail-store.js';
import { setMailInboxPilotForTests } from '../mail/switch.js';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import express from 'express';
import { createApp } from '../app.js';
import { createBotsRouter, HISTORY_PER_VISITOR } from './bots.js';
import type { BotService } from '../builder/bot-service.js';
import { BuilderService, defaultConfig } from '../builder/service.js';
import { MemoryBuilderStore } from '../builder/store.js';
import { memoryToolStores } from '../testing/builder-fixtures.js';
import { MemoryBudgetStore } from '../discovery/budget.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import type { MailMessage } from '../services/mailer.js';
import { createConversationStore } from '../store/conversation-store.js';
import { createSubscriptionStore } from '../store/subscription-store.js';
import { createUserStore } from '../store/user-store.js';
import { UsageStore } from '../store/usage-store.js';
import { DocStore } from '../store/doc-store.js';
import { WidgetInstalls, type WidgetInstall } from '../store/widget-install-store.js';
import { telegramBotService, type TelegramBotService } from '../telegram/bot.js';
import { isCodeMail, rememberCodeMails, signupAndVerify } from '../testing/signup.js';

const gateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(`Бот: ${request.messages.at(-1)?.content ?? ''}`);
    callbacks.onDone({
      inputTokens: 1,
      outputTokens: 1,
      source: 'provider',
      finishReason: 'stop',
      canContinue: false,
      selectedModel: { id: 'ketner-pro', name: 'auto' },
      costUsd: 0.001,
      creditsUsd: 0.001,
    });
  },
};

async function start({
  mail,
  ...extra
}: { botService?: TelegramBotService; mail?: MemoryMailStore } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-bots-'));
  const codeMails: MailMessage[] = [];
  const otherMails: MailMessage[] = [];
  const builderStore = new MemoryBuilderStore();
  const discoveryStore = new MemoryDiscoveryStore();
  const tools = memoryToolStores(builderStore);
  const stores = () => ({
    store: discoveryStore,
    budget: new MemoryBudgetStore(),
    builder: builderStore,
    ...tools,
    ...(mail ? { mail } : {}),
  });
  const builder = new BuilderService({
    store: builderStore,
    discovery: discoveryStore,
    gateway,
  });
  const widgetInstalls = new WidgetInstalls(new DocStore<WidgetInstall>('widget_installs'));
  const app = createApp({
    widgetInstalls,
    store: createConversationStore(join(dir, 'c.json')),
    userStore: createUserStore(join(dir, 'u.json')),
    subscriptionStore: createSubscriptionStore(join(dir, 's.json')),
    usageStore: new UsageStore(join(dir, 'usage.json')),
    discoveryEnabled: true,
    discovery: { stores },
    ...extra,
    builder,
    chatGateway: gateway as never,
    mailer: {
      kind: 'smtp',
      async send(message) {
        if (isCodeMail(message)) codeMails.push(message);
        else otherMails.push(message);
      },
    },
  });
  const server: Server = app.listen(0);
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  rememberCodeMails(base, codeMails);
  return { base, builderStore, otherMails, widgetInstalls, close: () => server.close() };
}

async function signup(base: string, email: string) {
  const response = await signupAndVerify(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', name: 'User' }),
  });
  const token = ((await response.json()) as { token: string }).token;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const me = (await (await fetch(`${base}/api/auth/me`, { headers })).json()) as {
    user: { id: string };
  };
  return { headers, userId: me.user.id };
}

const json = { 'Content-Type': 'application/json' };
const VISITOR = 'v_httpvisitor0001';

test('бот по HTTP: страница без входа, заявка владельцу, кабинет только у владельца', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'bot-owner@example.com');
    const now = new Date().toISOString();
    await app.builderStore.createSolution(
      {
        id: 'http-bot',
        ownerId: owner.userId,
        type: 'customer_bot',
        template: 'customer_bot',
        bot: {
          slug: 'lisa-http',
          greeting: 'Здравствуйте!',
          quickReplies: ['Доставка'],
          dailyCapCredits: 1000,
          corrections: [],
        },
        status: 'active',
        name: 'Лиса',
        currentVersion: 1,
        activeVersion: 1,
        source: null,
        createdAt: now,
        updatedAt: now,
        version: 1,
      },
      { solutionId: 'http-bot', number: 1, config: defaultConfig('Лиса', 'ru'), createdAt: now },
      [],
    );

    // Публичная сторона.
    const info = await fetch(`${app.base}/api/b/lisa-http`);
    assert.equal(info.status, 200);
    const bot = ((await info.json()) as { bot: Record<string, unknown> }).bot;
    assert.equal(bot.greeting, 'Здравствуйте!');
    assert.ok(!('ownerId' in bot) && !('id' in bot), 'владелец и id наружу не отдаются');
    assert.equal((await fetch(`${app.base}/api/b/nobody-here`)).status, 404);

    const bad = await fetch(`${app.base}/api/b/lisa-http/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ visitorId: 'not-a-visitor', content: 'Привет' }),
    });
    assert.equal(bad.status, 400);

    const sent = await fetch(`${app.base}/api/b/lisa-http/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ visitorId: VISITOR, content: 'Есть доставка?' }),
    });
    assert.equal(sent.status, 200);
    const reply = (await sent.json()) as {
      conversationId: string;
      message: { role: string; content: string; offerContact: boolean };
    };
    assert.equal(reply.message.role, 'assistant');
    assert.ok(reply.message.content.length > 0);

    const history = await fetch(
      `${app.base}/api/b/lisa-http/conversations/${reply.conversationId}?visitorId=${VISITOR}`,
    );
    assert.equal(history.status, 200);
    assert.equal(((await history.json()) as { messages: unknown[] }).messages.length, 2);
    const foreignHistory = await fetch(
      `${app.base}/api/b/lisa-http/conversations/${reply.conversationId}?visitorId=v_strangervisitor1`,
    );
    assert.equal(foreignHistory.status, 404);

    const lead = await fetch(`${app.base}/api/b/lisa-http/leads`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        visitorId: VISITOR,
        conversationId: reply.conversationId,
        name: 'Анна\nBcc: x@evil.test',
        contact: '+7 700 000 00 00',
        question: 'Букет на завтра',
      }),
    });
    assert.equal(lead.status, 201);
    const mail = app.otherMails.find((item) => item.subject.startsWith('Новая заявка'));
    assert.equal(mail?.to, 'bot-owner@example.com');
    assert.ok(!/[\r\n]/.test(mail?.subject ?? ''), 'перенос строки из имени не попадает в тему');

    // Кабинет владельца.
    const call = (path: string, init: RequestInit = {}, headers = owner.headers) =>
      fetch(`${app.base}/api/solutions${path}`, { ...init, headers });
    const overview = (await (await call('/http-bot/bot')).json()) as {
      settings: { slug: string };
      today: { replies: number; newLeads: number };
      publicUrl: string;
    };
    assert.match(overview.publicUrl, /\/b\/lisa-http$/);
    assert.equal(overview.today.replies, 1);
    assert.equal(overview.today.newLeads, 1);
    const leads = (await (await call('/http-bot/leads')).json()) as {
      leads: Array<{ id: string; name: string; conversationId: string | null }>;
    };
    assert.equal(leads.leads[0]?.conversationId, reply.conversationId);
    const conversations = (await (await call('/http-bot/conversations')).json()) as {
      conversations: Array<Record<string, unknown>>;
    };
    assert.equal(conversations.conversations.length, 1);
    assert.ok(
      !('visitorId' in conversations.conversations[0]!),
      'id посетителя владельцу не нужен',
    );
    const list = (await (await call('')).json()) as {
      solutions: Array<{ id: string; type: string; today?: { replies: number } }>;
    };
    assert.equal(list.solutions[0]?.type, 'customer_bot');
    assert.equal(list.solutions[0]?.today?.replies, 1);
    // Автопроверка: без тарифа по умолчанию выключена; явный выбор владельца — итог.
    const autoOn = async () =>
      ((await (await call('/http-bot')).json()) as { autoCheck: { on: boolean } }).autoCheck.on;
    assert.equal(await autoOn(), false);
    const enabled = await call('/http-bot/bot', {
      method: 'PUT',
      body: JSON.stringify({ autoCheck: { enabled: true } }),
    });
    assert.equal(enabled.status, 200);
    assert.equal(await autoOn(), true);
    // У бота нет чатов владельца: он отвечает на своей странице.
    assert.equal((await call('/http-bot/threads', { method: 'POST' })).status, 409);

    const renamed = await call('/http-bot/bot', {
      method: 'PUT',
      body: JSON.stringify({ slug: 'lisa-new', dailyCapCredits: 200 }),
    });
    assert.equal(renamed.status, 200);
    assert.equal((await fetch(`${app.base}/api/b/lisa-new`)).status, 200);
    assert.equal((await fetch(`${app.base}/api/b/lisa-http`)).status, 404);
    const tooSmall = await call('/http-bot/bot', {
      method: 'PUT',
      body: JSON.stringify({ dailyCapCredits: 1 }),
    });
    assert.equal(tooSmall.status, 400);

    // Чужой пользователь ничего не видит и не меняет.
    const stranger = await signup(app.base, 'bot-stranger@example.com');
    for (const [method, path, body] of [
      ['GET', '/http-bot/bot', undefined],
      ['PUT', '/http-bot/bot', '{"greeting":"x"}'],
      ['POST', '/http-bot/bot/preview', '{"messages":[{"role":"user","content":"Привет"}]}'],
      ['GET', '/http-bot/conversations', undefined],
      ['GET', `/http-bot/conversations/${reply.conversationId}`, undefined],
      ['GET', '/http-bot/leads', undefined],
      ['PATCH', `/http-bot/leads/${leads.leads[0]!.id}`, '{"status":"done"}'],
    ] as const) {
      const response = await call(path, { method, ...(body ? { body } : {}) }, stranger.headers);
      assert.equal(response.status, 404, `${method} ${path}`);
    }
    const done = await call(`/http-bot/leads/${leads.leads[0]!.id}`, {
      method: 'PATCH',
      body: '{"status":"done"}',
    });
    assert.equal(done.status, 200);

    // Страница бота встраивается в чужие сайты; кабинет — нет; обе закрыты от поиска.
    const page = await fetch(`${app.base}/b/lisa-new`);
    const pageHtml = await page.clone().text();
    assert.ok(!pageHtml.includes('googletagmanager'), 'рекламного тега на странице бота нет');
    // Документ клиенту: секрет в адресе не должен уйти ни рекламе, ни поисковику.
    const paper = await fetch(`${app.base}/d/${'a'.repeat(43)}`);
    if (paper.headers.get('content-type')?.includes('text/html')) {
      assert.equal(paper.status, 200);
      assert.ok(!(await paper.text()).includes('googletagmanager'));
      assert.match(paper.headers.get('x-robots-tag')!, /noindex/);
      assert.equal(paper.headers.get('referrer-policy'), 'no-referrer');
    }
    const cabinet = await fetch(`${app.base}/solutions/http-bot`);
    if (page.headers.get('content-security-policy')) {
      assert.match(page.headers.get('content-security-policy')!, /frame-ancestors \*/);
      assert.match(cabinet.headers.get('content-security-policy')!, /frame-ancestors 'self'/);
    }
  } finally {
    app.close();
  }
});

test('лимит сообщений посетителя: 21-е за 10 минут — 429', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'bot-limit@example.com');
    const now = new Date().toISOString();
    await app.builderStore.createSolution(
      {
        id: 'limit-bot',
        ownerId: owner.userId,
        type: 'customer_bot',
        template: 'customer_bot',
        bot: {
          slug: 'limit-bot',
          greeting: 'Привет',
          quickReplies: [],
          dailyCapCredits: 1000,
          corrections: [],
        },
        status: 'active',
        name: 'Лимит',
        currentVersion: 1,
        activeVersion: 1,
        source: null,
        createdAt: now,
        updatedAt: now,
        version: 1,
      },
      { solutionId: 'limit-bot', number: 1, config: defaultConfig('Лимит', 'ru'), createdAt: now },
      [],
    );
    const send = () =>
      fetch(`${app.base}/api/b/limit-bot/messages`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ visitorId: 'v_limitvisitor001', content: 'Привет' }),
      });
    for (let index = 0; index < 20; index += 1) assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 429);
  } finally {
    app.close();
  }
});

test('виджет на сайте: отметка с Origin видна владельцу, чужое и своё не записывается', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'widget-owner@example.com');
    const now = new Date().toISOString();
    await app.builderStore.createSolution(
      {
        id: 'widget-bot',
        ownerId: owner.userId,
        type: 'customer_bot',
        template: 'customer_bot',
        bot: {
          slug: 'lisa-widget',
          greeting: 'Здравствуйте!',
          quickReplies: [],
          dailyCapCredits: 1000,
          corrections: [],
        },
        status: 'active',
        name: 'Лиса',
        currentVersion: 1,
        activeVersion: 1,
        source: null,
        createdAt: now,
        updatedAt: now,
        version: 1,
      },
      { solutionId: 'widget-bot', number: 1, config: defaultConfig('Лиса', 'ru'), createdAt: now },
      [],
    );
    const seen = (slug: string, origin?: string) =>
      fetch(`${app.base}/api/b/${slug}/seen`, {
        method: 'POST',
        headers: origin ? { Origin: origin } : {},
      });
    const sites = async () => {
      const response = await fetch(`${app.base}/api/solutions/widget-bot/bot`, {
        headers: owner.headers,
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        publicUrl: string;
        install: { sites: Array<{ origin: string; lastSeenAt: string }> };
      };
      assert.match(body.publicUrl, /\/b\/lisa-widget$/);
      return body.install.sites.map((site) => site.origin);
    };

    assert.deepEqual(await sites(), [], 'пока виджет не открывали');

    // Без Origin, со своим сайтом и для несуществующего бота — 204, но ничего не пишется.
    for (const response of [
      await seen('lisa-widget'),
      await seen('lisa-widget', 'https://ketner.org'),
      await seen('nobody-here', 'https://shop.example'),
    ]) {
      assert.equal(response.status, 204);
      assert.equal(await response.text(), '');
    }
    assert.deepEqual(await sites(), []);
    assert.deepEqual(app.widgetInstalls.sitesFor('nobody-here'), [], 'чужой адрес не заводится');

    const response = await seen('lisa-widget', 'https://shop.example');
    assert.equal(response.status, 204);
    // Ответ отдаётся до записи: ждём, пока отметка появится.
    for (let i = 0; i < 20 && (await sites()).length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(await sites(), ['https://shop.example']);

    // Кабинет чужого бота недоступен — и сайты его тоже.
    const stranger = await signup(app.base, 'widget-stranger@example.com');
    const foreign = await fetch(`${app.base}/api/solutions/widget-bot/bot`, {
      headers: stranger.headers,
    });
    assert.equal(foreign.status, 404);
  } finally {
    app.close();
  }
});

test('отметка виджета: сбой после ответа 204 не доходит до обработчика ошибок', async (t) => {
  const handled: unknown[] = [];
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  t.after(() => {
    console.error = original;
  });
  let calls = 0;
  const bots = {
    async publicInfo() {
      calls += 1;
      throw new Error('база недоступна');
    },
  } as unknown as BotService;
  const app = express();
  app.use(
    '/api/b',
    createBotsRouter({
      bots: () => bots,
      enabled: true,
      widgetInstalls: new WidgetInstalls(new DocStore<WidgetInstall>('widget_installs')),
    }),
  );
  app.use(
    (error: unknown, _request: express.Request, response: express.Response, _next: unknown) => {
      handled.push(error);
      response.status(500).end();
    },
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as { port: number }).port}`;

  const response = await fetch(`${base}/api/b/lisa-widget/seen`, {
    method: 'POST',
    headers: { Origin: 'https://shop.example' },
  });
  assert.equal(response.status, 204);
  for (let i = 0; i < 50 && logged.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(calls, 1, 'бот искали');
  assert.deepEqual(handled, [], 'обработчик ошибок не вызывался');
  assert.match(String(logged[0]?.[0]), /отметка виджета не записана/);

  // Сервер жив: следующий запрос обрабатывается как обычно.
  const again = await fetch(`${base}/api/b/lisa-widget/seen`, {
    method: 'POST',
    headers: { Origin: 'https://other.example' },
  });
  assert.equal(again.status, 204);
});

test('«Удалить разговор»: только владелец; сообщения и заявки из разговора уходят, остальное — нет', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'delete-owner@example.com');
    const now = new Date().toISOString();
    await app.builderStore.createSolution(
      {
        id: 'del-bot',
        ownerId: owner.userId,
        type: 'customer_bot',
        template: 'customer_bot',
        bot: {
          slug: 'del-shop',
          greeting: 'Здравствуйте!',
          quickReplies: [],
          dailyCapCredits: 1000,
          corrections: [],
        },
        status: 'active',
        name: 'Лиса',
        currentVersion: 1,
        activeVersion: 1,
        source: null,
        createdAt: now,
        updatedAt: now,
        version: 1,
      },
      { solutionId: 'del-bot', number: 1, config: defaultConfig('Лиса', 'ru'), createdAt: now },
      [],
    );
    const say = async (visitorId: string, content: string, conversationId?: string) =>
      (await (
        await fetch(`${app.base}/api/b/del-shop/messages`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({
            visitorId,
            content,
            ...(conversationId ? { conversationId } : {}),
          }),
        })
      ).json()) as { conversationId: string };
    const leave = async (visitorId: string, conversationId: string | null, name: string) => {
      const response = await fetch(`${app.base}/api/b/del-shop/leads`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({
          visitorId,
          ...(conversationId ? { conversationId } : {}),
          name,
          contact: '+7 700 000 00 00',
          question: '',
        }),
      });
      assert.equal(response.status, 201);
    };
    const first = await say('v_deletevisitor01', 'Есть доставка?');
    const second = await say('v_deletevisitor02', 'Сколько стоит?');
    await leave('v_deletevisitor01', first.conversationId, 'Анна');
    await leave('v_deletevisitor02', second.conversationId, 'Иван');
    await leave('v_deletevisitor03', null, 'Мария');

    const call = (path: string, method = 'GET', headers = owner.headers) =>
      fetch(`${app.base}/api/solutions/del-bot${path}`, { method, headers });
    const stranger = await signup(app.base, 'delete-stranger@example.com');
    assert.equal(
      (await call(`/conversations/${first.conversationId}`, 'DELETE', stranger.headers)).status,
      404,
    );
    assert.equal((await call('/conversations/nope', 'DELETE')).status, 404);

    const removed = await call(`/conversations/${first.conversationId}`, 'DELETE');
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { deleted: true, leads: 1 });
    assert.equal((await call(`/conversations/${first.conversationId}`)).status, 404);
    assert.equal((await call(`/conversations/${first.conversationId}`, 'DELETE')).status, 404);
    const conversations = (await (await call('/conversations')).json()) as {
      conversations: Array<{ id: string }>;
    };
    assert.deepEqual(
      conversations.conversations.map((item) => item.id),
      [second.conversationId],
    );
    const leads = (await (await call('/leads')).json()) as { leads: Array<{ name: string }> };
    assert.deepEqual(leads.leads.map((item) => item.name).sort(), ['Иван', 'Мария']);

    // Посетитель удалённого разговора: история — 404, новое сообщение начинает новый разговор.
    assert.equal(
      (
        await fetch(
          `${app.base}/api/b/del-shop/conversations/${first.conversationId}?visitorId=v_deletevisitor01`,
        )
      ).status,
      404,
    );
    const again = await say('v_deletevisitor01', 'А самовывоз?', first.conversationId);
    assert.notEqual(again.conversationId, first.conversationId);
  } finally {
    app.close();
  }
});

test('👍/👎 в «Диалогах»: оценка ответа агента — только владелец и только ответ агента', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'rate-owner@example.com');
    const now = new Date().toISOString();
    await app.builderStore.createSolution(
      {
        id: 'rate-bot',
        ownerId: owner.userId,
        type: 'customer_bot',
        template: 'customer_bot',
        bot: {
          slug: 'rate-shop',
          greeting: 'Здравствуйте!',
          quickReplies: [],
          dailyCapCredits: 1000,
          corrections: [],
        },
        status: 'active',
        name: 'Лиса',
        currentVersion: 1,
        activeVersion: 1,
        source: null,
        createdAt: now,
        updatedAt: now,
        version: 1,
      },
      { solutionId: 'rate-bot', number: 1, config: defaultConfig('Лиса', 'ru'), createdAt: now },
      [],
    );
    const sent = (await (
      await fetch(`${app.base}/api/b/rate-shop/messages`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ visitorId: 'v_ratevisitor0001', content: 'Есть доставка?' }),
      })
    ).json()) as { conversationId: string; message: { id: string } };
    const call = (path: string, method = 'GET', body?: unknown, headers = owner.headers) =>
      fetch(`${app.base}/api/solutions/rate-bot${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const messages = async () =>
      (
        (await (await call(`/conversations/${sent.conversationId}`)).json()) as {
          messages: Array<{ id: string; role: string; rating?: string }>;
        }
      ).messages;
    const [question, answer] = await messages();
    assert.equal(answer?.id, sent.message.id);
    const rate = (messageId: string, body: unknown, headers = owner.headers) =>
      call(
        `/conversations/${sent.conversationId}/messages/${messageId}/rating`,
        'PUT',
        body,
        headers,
      );

    const good = await rate(answer!.id, { rating: 'good' });
    assert.equal(good.status, 200);
    assert.equal(((await good.json()) as { message: { rating?: string } }).message.rating, 'good');
    assert.equal((await messages())[1]?.rating, 'good');
    assert.equal((await rate(answer!.id, { rating: 'bad' })).status, 200);
    assert.equal((await messages())[1]?.rating, 'bad');
    // Снять оценку.
    assert.equal((await rate(answer!.id, { rating: null })).status, 200);
    assert.equal((await messages())[1]?.rating, undefined);

    // Не тот ввод, сообщение клиента, чужой владелец, чужой разговор — нельзя.
    assert.equal((await rate(answer!.id, { rating: 'meh' })).status, 400);
    assert.equal((await rate(answer!.id, {})).status, 400);
    assert.equal((await rate(question!.id, { rating: 'good' })).status, 404);
    const stranger = await signup(app.base, 'rate-stranger@example.com');
    assert.equal((await rate(answer!.id, { rating: 'good' }, stranger.headers)).status, 404);
    assert.equal(
      (await call(`/conversations/other/messages/${answer!.id}/rating`, 'PUT', { rating: 'good' }))
        .status,
      404,
    );
    assert.equal((await messages())[1]?.rating, undefined);

    // Посетителю оценка не отдаётся.
    const visitor = (await (
      await fetch(
        `${app.base}/api/b/rate-shop/conversations/${sent.conversationId}?visitorId=v_ratevisitor0001`,
      )
    ).json()) as { messages: Array<Record<string, unknown>> };
    await rate(answer!.id, { rating: 'bad' });
    const again = (await (
      await fetch(
        `${app.base}/api/b/rate-shop/conversations/${sent.conversationId}?visitorId=v_ratevisitor0001`,
      )
    ).json()) as { messages: Array<Record<string, unknown>> };
    assert.ok(visitor.messages.every((item) => !('rating' in item)));
    assert.ok(again.messages.every((item) => !('rating' in item)));
  } finally {
    app.close();
  }
});

async function takeoverBot(app: Awaited<ReturnType<typeof start>>, ownerId: string, slug: string) {
  const now = new Date().toISOString();
  await app.builderStore.createSolution(
    {
      id: slug,
      ownerId,
      type: 'customer_bot',
      template: 'customer_bot',
      bot: { slug, greeting: 'Привет', quickReplies: [], dailyCapCredits: 1000, corrections: [] },
      status: 'active',
      name: 'Лиса',
      currentVersion: 1,
      activeVersion: 1,
      source: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
    },
    { solutionId: slug, number: 1, config: defaultConfig('Лиса', 'ru'), createdAt: now },
    [],
  );
}

test('«Ответить самому» по HTTP: опрос истории раз в 5 с не упирается в лимит (docs/OWNER_TAKEOVER.md, 5)', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'takeover-poll@example.com');
    await takeoverBot(app, owner.userId, 'poll-bot');
    const visitorId = 'v_pollvisitor0001';
    const first = (await (
      await fetch(`${app.base}/api/b/poll-bot/messages`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ visitorId, content: 'Привет' }),
      })
    ).json()) as { conversationId: string };
    const conversationId = first.conversationId;
    const taken = await fetch(
      `${app.base}/api/solutions/poll-bot/conversations/${conversationId}/takeover`,
      { method: 'POST', headers: owner.headers },
    );
    assert.equal(taken.status, 200);

    // 10 минут опроса раз в 5 секунд — 120 запросов истории, все без 429.
    const poll = () =>
      fetch(`${app.base}/api/b/poll-bot/conversations/${conversationId}?visitorId=${visitorId}`);
    for (let index = 0; index < 120; index += 1) {
      const response = await poll();
      assert.equal(response.status, 200, `опрос ${index + 1}`);
      const body = (await response.json()) as { humanReplying: boolean };
      assert.equal(body.humanReplying, true);
    }
    // Опрос не тратит лимит сообщений: клиент по-прежнему может писать.
    for (let index = 0; index < 19; index += 1) {
      const sent = await fetch(`${app.base}/api/b/poll-bot/messages`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ visitorId, conversationId, content: `Вопрос ${index}` }),
      });
      assert.equal(sent.status, 200);
      const body = (await sent.json()) as { message: unknown; humanReplying: boolean };
      assert.deepEqual([body.message, body.humanReplying], [null, true]);
    }
    // У истории свой предел: запас вдвое на перезагрузки, дальше — 429.
    for (let index = 120; index < HISTORY_PER_VISITOR; index += 1) {
      assert.equal((await poll()).status, 200, `опрос ${index + 1}`);
    }
    assert.equal((await poll()).status, 429);
  } finally {
    app.close();
  }
});

test('«Ответить самому» по HTTP: взять, ответить, вернуть — только владелец', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'takeover-owner@example.com');
    const stranger = await signup(app.base, 'takeover-stranger@example.com');
    await takeoverBot(app, owner.userId, 'own-bot');
    const visitorId = 'v_ownvisitor00001';
    const first = (await (
      await fetch(`${app.base}/api/b/own-bot/messages`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ visitorId, content: 'Привет' }),
      })
    ).json()) as { conversationId: string };
    const path = `${app.base}/api/solutions/own-bot/conversations/${first.conversationId}`;

    // Чужой — 404 на всё.
    for (const [method, suffix] of [
      ['POST', '/takeover'],
      ['DELETE', '/takeover'],
    ] as const) {
      assert.equal(
        (await fetch(`${path}${suffix}`, { method, headers: stranger.headers })).status,
        404,
      );
    }
    const replyBody = (content: string, id: string) =>
      JSON.stringify({ content, clientMessageId: id });
    assert.equal(
      (
        await fetch(`${path}/replies`, {
          method: 'POST',
          headers: stranger.headers,
          body: replyBody('Привет', '00000000-0000-4000-8000-000000000001'),
        })
      ).status,
      404,
    );
    // Без id или пустой ответ — 400.
    assert.equal(
      (
        await fetch(`${path}/replies`, {
          method: 'POST',
          headers: owner.headers,
          body: JSON.stringify({ content: 'Привет' }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${path}/replies`, {
          method: 'POST',
          headers: owner.headers,
          body: replyBody('   ', '00000000-0000-4000-8000-000000000001'),
        })
      ).status,
      400,
    );

    // Ответ владельца сам берёт разговор.
    const replied = await fetch(`${path}/replies`, {
      method: 'POST',
      headers: owner.headers,
      body: replyBody('Здравствуйте, это Алиса.', '00000000-0000-4000-8000-000000000002'),
    });
    assert.equal(replied.status, 200);
    const repliedBody = (await replied.json()) as {
      message: { author: string; content: string; ownerId?: string };
      notice: { author: string } | null;
      takeover: { since: string; until: string };
    };
    assert.equal(repliedBody.message.author, 'owner');
    assert.equal(repliedBody.message.ownerId, undefined);
    assert.equal(repliedBody.notice?.author, 'notice');

    const list = (await (
      await fetch(`${app.base}/api/solutions/own-bot/conversations`, { headers: owner.headers })
    ).json()) as {
      conversations: Array<{ id: string; takeover: unknown; channel: string; visitorId?: string }>;
    };
    const row = list.conversations.find((item) => item.id === first.conversationId)!;
    assert.ok(row.takeover);
    assert.equal(row.channel, 'web');
    assert.equal(row.visitorId, undefined);
    const opened = (await (await fetch(path, { headers: owner.headers })).json()) as {
      messages: Array<{ author?: string }>;
      takeover: unknown;
      channel: string;
    };
    assert.deepEqual(
      opened.messages.map((item) => item.author ?? 'agent'),
      ['agent', 'agent', 'notice', 'owner'],
    );
    assert.ok(opened.takeover);

    // Клиент видит ответ сотрудника с подписью.
    const history = (await (
      await fetch(
        `${app.base}/api/b/own-bot/conversations/${first.conversationId}?visitorId=${visitorId}`,
      )
    ).json()) as { messages: Array<{ author?: string; content: string }>; humanReplying: boolean };
    assert.equal(history.humanReplying, true);
    assert.equal(history.messages.at(-1)?.author, 'owner');

    // Вернуть агенту.
    const released = await fetch(`${path}/takeover`, { method: 'DELETE', headers: owner.headers });
    assert.equal(released.status, 200);
    const back = (await (
      await fetch(`${app.base}/api/b/own-bot/messages`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({
          visitorId,
          conversationId: first.conversationId,
          content: 'Спасибо',
        }),
      })
    ).json()) as { message: { content: string } | null; humanReplying: boolean };
    assert.equal(back.humanReplying, false);
    assert.match(back.message?.content ?? '', /Спасибо/);
  } finally {
    app.close();
  }
});

test('«Черновик» по HTTP: включить, клиент ждёт, «Отправить» и «Исправить» — только владелец', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'draft-owner@example.com');
    const stranger = await signup(app.base, 'draft-stranger@example.com');
    await takeoverBot(app, owner.userId, 'draft-bot');
    const settings = `${app.base}/api/solutions/draft-bot/bot`;
    // Срок — 5–120 минут.
    for (const minutes of [4, 121, 7.5]) {
      const refused = await fetch(settings, {
        method: 'PUT',
        headers: owner.headers,
        body: JSON.stringify({ draftMode: { enabled: true, minutes } }),
      });
      assert.equal(refused.status, 400, String(minutes));
    }
    const on = await fetch(settings, {
      method: 'PUT',
      headers: owner.headers,
      body: JSON.stringify({ draftMode: { enabled: true, minutes: 5 } }),
    });
    assert.equal(on.status, 200);

    const ask = async (visitorId: string, content: string) =>
      (await (
        await fetch(`${app.base}/api/b/draft-bot/messages`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ visitorId, content }),
        })
      ).json()) as { conversationId: string; message: unknown; awaitingReview: boolean };
    const first = await ask('v_draftvisitor0001', 'Сколько стоит?');
    assert.equal(first.message, null);
    assert.equal(first.awaitingReview, true);
    const history = (await (
      await fetch(
        `${app.base}/api/b/draft-bot/conversations/${first.conversationId}?visitorId=v_draftvisitor0001`,
      )
    ).json()) as { messages: Array<{ content: string }>; awaitingReview: boolean };
    assert.equal(history.awaitingReview, true);
    assert.deepEqual(
      history.messages.map((item) => item.content),
      ['Сколько стоит?'],
    );

    // Кабинет: ждущий черновик в списке и в разговоре; чужому — 404.
    const drafts = `${app.base}/api/solutions/draft-bot/drafts`;
    assert.equal((await fetch(drafts, { headers: stranger.headers })).status, 404);
    const listed = (await (await fetch(drafts, { headers: owner.headers })).json()) as {
      enabled: boolean;
      drafts: Array<{ id: string; content: string; conversationId: string }>;
      stats: { days: number; total: number; sentAsIs: number };
    };
    assert.equal(listed.enabled, true);
    assert.equal(listed.drafts.length, 1);
    assert.deepEqual(listed.stats, { days: 7, total: 1, sentAsIs: 0 });
    const draftId = listed.drafts[0]!.id;
    const opened = (await (
      await fetch(`${app.base}/api/solutions/draft-bot/conversations/${first.conversationId}`, {
        headers: owner.headers,
      })
    ).json()) as { draft: { id: string } | null };
    assert.equal(opened.draft?.id, draftId);

    const decide = (
      who: { headers: Record<string, string> },
      id: string,
      kind: string,
      body = {},
    ) =>
      fetch(`${drafts}/${id}/${kind}`, {
        method: 'POST',
        headers: who.headers,
        body: JSON.stringify(body),
      });
    assert.equal((await decide(stranger, draftId, 'send')).status, 404);
    assert.equal((await decide(owner, draftId, 'edit', { content: '' })).status, 400);
    assert.equal((await decide(owner, draftId, 'edit', { content: 'a'.repeat(1001) })).status, 400);
    assert.equal((await decide(owner, draftId, 'edit', { content: 'x', addCase: 1 })).status, 400);
    const edited = await decide(owner, draftId, 'edit', { content: 'Цена — 500 ₽.' });
    assert.equal(edited.status, 200);
    const editedBody = (await edited.json()) as {
      message: { content: string; reviewed: string; ownerId?: string };
      draft: { status: string };
    };
    assert.equal(editedBody.message.content, 'Цена — 500 ₽.');
    assert.equal(editedBody.message.reviewed, 'edited');
    assert.equal(editedBody.message.ownerId, undefined);
    assert.equal(editedBody.draft.status, 'edited');
    // Повтор — 409 «уже решено».
    const again = await decide(owner, draftId, 'send');
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as { error: { code: string } }).error.code, 'draft_decided');

    // Клиент видит исправленный ответ без подписи сотрудника.
    const after = (await (
      await fetch(
        `${app.base}/api/b/draft-bot/conversations/${first.conversationId}?visitorId=v_draftvisitor0001`,
      )
    ).json()) as {
      messages: Array<{ content: string; author?: string; reviewed?: string }>;
      awaitingReview: boolean;
    };
    assert.equal(after.awaitingReview, false);
    assert.equal(after.messages.at(-1)?.content, 'Цена — 500 ₽.');
    assert.equal(after.messages.at(-1)?.author, undefined);
    assert.equal(after.messages.at(-1)?.reviewed, undefined, 'публично без пометки');

    // «Отправить» как есть.
    const second = await ask('v_draftvisitor0002', 'Где вы?');
    const pending = (await (await fetch(drafts, { headers: owner.headers })).json()) as {
      drafts: Array<{ id: string; conversationId: string }>;
    };
    const next = pending.drafts.find((item) => item.conversationId === second.conversationId)!;
    const sent = await decide(owner, next.id, 'send');
    assert.equal(sent.status, 200);
    assert.equal(
      ((await sent.json()) as { message: { reviewed: string } }).message.reviewed,
      'sent',
    );
  } finally {
    await app.close();
  }
});

test('«Ответить самому» из Telegram по HTTP: уведомление с кнопками, ответ владельца уходит клиенту на сайт', async () => {
  // Бот Ketner сервера, но уведомление записывается, а не уходит в Telegram (как lead-notify-wiring).
  const alerts: Array<{ userId: string; html: string; link: string }> = [];
  const overrides: Record<string, unknown> = {
    canNotifyUser: () => true,
    notifyTakeover: async (userId: string, html: string, link: string) => {
      alerts.push({ userId, html, link });
    },
  };
  const botService = new Proxy(telegramBotService, {
    get(target, property, receiver) {
      if (typeof property === 'string' && property in overrides) return overrides[property];
      const member = Reflect.get(target, property, receiver) as unknown;
      return typeof member === 'function'
        ? (member as (...args: unknown[]) => unknown).bind(target)
        : member;
    },
  }) as TelegramBotService;
  const app = await start({ botService });
  try {
    const owner = await signup(app.base, 'takeover-telegram@example.com');
    await takeoverBot(app, owner.userId, 'tg-reply-bot');
    const visitorId = 'v_tgreplyvisitor01';
    const say = async (content: string, conversationId?: string) =>
      (await (
        await fetch(`${app.base}/api/b/tg-reply-bot/messages`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({
            visitorId,
            content,
            ...(conversationId ? { conversationId } : {}),
          }),
        })
      ).json()) as { conversationId: string };
    const { conversationId } = await say('Привет');
    const path = `${app.base}/api/solutions/tg-reply-bot/conversations/${conversationId}`;
    assert.equal(
      (await fetch(`${path}/takeover`, { method: 'POST', headers: owner.headers })).status,
      200,
    );
    await say('Есть <a href="https://evil.example">доставка</a> < 3 дней?', conversationId);
    const deadline = Date.now() + 2000;
    while (alerts.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(alerts.length, 1);
    const alert = alerts[0]!;
    assert.equal(alert.userId, owner.userId);
    assert.ok(!/<(?!\/?b>)/.test(alert.html), alert.html);
    assert.ok(
      alert.link.endsWith(`/solutions/tg-reply-bot?conversation=${conversationId}#conversations`),
    );

    // Владелец отвечает на уведомление в Telegram: текст, каким его вернёт Telegram.
    const text = alert.html.replace(/&#(\d+);/g, (_, code: string) =>
      String.fromCharCode(Number(code)),
    );
    const port = (
      telegramBotService as unknown as {
        takeoverReplies: {
          reply(
            userId: string,
            botText: string,
            content: string,
            key: { chatId: number; messageId: number },
          ): Promise<{ ok: boolean; message: string } | null>;
        };
      }
    ).takeoverReplies;
    const result = await port.reply(owner.userId, text, 'Да, завтра.', { chatId: 5, messageId: 7 });
    assert.deepEqual(result, { ok: true, message: '✅ Отправлено клиенту.' });
    const history = (await (
      await fetch(
        `${app.base}/api/b/tg-reply-bot/conversations/${conversationId}?visitorId=${visitorId}`,
      )
    ).json()) as { messages: Array<{ content: string; author?: string }>; humanReplying: boolean };
    assert.deepEqual(history.messages.at(-1), {
      ...history.messages.at(-1),
      content: 'Да, завтра.',
      author: 'owner',
    });
    assert.equal(history.humanReplying, true);
  } finally {
    app.close();
  }
});

test('«Входящие» по HTTP: черновик, «ждёт вашего ответа» и заявка — только владельцу; после решения карточка уходит', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'inbox-owner@example.com');
    const stranger = await signup(app.base, 'inbox-stranger@example.com');
    await takeoverBot(app, owner.userId, 'inbox-bot');
    const inbox = `${app.base}/api/solutions/inbox`;
    assert.equal((await fetch(inbox)).status, 401);
    const empty = (await (await fetch(inbox, { headers: owner.headers })).json()) as {
      items: unknown[];
    };
    assert.deepEqual(empty.items, []);

    const ask = async (visitorId: string, content: string, conversationId?: string) =>
      (await (
        await fetch(`${app.base}/api/b/inbox-bot/messages`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({
            visitorId,
            content,
            ...(conversationId ? { conversationId } : {}),
          }),
        })
      ).json()) as { conversationId: string };

    // «Ждёт вашего ответа»: владелец взял разговор, клиент написал ещё.
    const taken = await ask('v_inboxvisitor0001', 'Привет');
    const path = `${app.base}/api/solutions/inbox-bot/conversations/${taken.conversationId}`;
    assert.equal(
      (await fetch(`${path}/takeover`, { method: 'POST', headers: owner.headers })).status,
      200,
    );
    await ask('v_inboxvisitor0001', '<b>Вы тут?</b>', taken.conversationId);

    // Черновик: режим «Черновик» включён, клиент спросил.
    const on = await fetch(`${app.base}/api/solutions/inbox-bot/bot`, {
      method: 'PUT',
      headers: owner.headers,
      body: JSON.stringify({ draftMode: { enabled: true, minutes: 5 } }),
    });
    assert.equal(on.status, 200);
    const asked = await ask('v_inboxvisitor0002', 'Сколько стоит?');

    // Заявка, оставленная клиентом.
    const now = new Date().toISOString();
    await app.builderStore.createLead({
      id: 'lead-inbox-1',
      solutionId: 'inbox-bot',
      ownerId: owner.userId,
      conversationId: null,
      name: 'Иван',
      contact: '+7 700 000 00 00',
      question: 'Перезвоните',
      status: 'new',
      createdAt: now,
      updatedAt: now,
    });

    type Item = {
      kind: string;
      id?: string;
      conversationId: string | null;
      question?: string;
      proposal?: string;
      lastMessage?: string;
      solutionName: string;
    };
    const read = async (headers: Record<string, string>) =>
      (await (await fetch(inbox, { headers })).json()) as {
        items: Item[];
        counts: Record<string, number>;
      };
    const listed = await read(owner.headers);
    // Черновик со сроком — первым; «ждёт ответа» и заявка — по времени (новые первыми).
    assert.equal(listed.items[0]?.kind, 'draft');
    assert.deepEqual(
      listed.items
        .slice(1)
        .map((item) => item.kind)
        .sort(),
      ['lead', 'reply'],
    );
    assert.deepEqual(listed.counts, {
      draft: 1,
      booking: 0,
      followup: 0,
      reply: 1,
      lead: 1,
      mail: 0,
    });
    const draftItem = listed.items[0]!;
    assert.equal(draftItem.conversationId, asked.conversationId);
    assert.equal(draftItem.question, 'Сколько стоит?');
    assert.equal(draftItem.solutionName, 'Лиса');
    assert.ok(draftItem.proposal);
    // Текст клиента — как есть (простой текст), кабинет не вставляет его как HTML.
    assert.equal(listed.items.find((item) => item.kind === 'reply')?.lastMessage, '<b>Вы тут?</b>');

    // Чужой видит пустую ленту.
    const foreign = await read(stranger.headers);
    assert.deepEqual(foreign.items, []);

    // «Отправить» черновик существующим адресом — карточка уходит из ленты.
    const sent = await fetch(`${app.base}/api/solutions/inbox-bot/drafts/${draftItem.id}/send`, {
      method: 'POST',
      headers: owner.headers,
    });
    assert.equal(sent.status, 200);
    assert.deepEqual((await read(owner.headers)).items.map((item) => item.kind).sort(), [
      'lead',
      'reply',
    ]);
  } finally {
    await app.close();
  }
});

test('письмо во «Входящих» по HTTP: только при открытой почте; закрывает владелец, один раз', async (t) => {
  const mail = new MemoryMailStore('bots-mail-test-secret-at-least-32-chars');
  const app = await start({ mail });
  t.after(() => {
    app.close();
    delete process.env.MAIL_INBOX_ENABLED;
    setMailInboxPilotForTests(null);
  });
  const owner = await signup(app.base, 'letters-owner@example.com');
  const stranger = await signup(app.base, 'letters-stranger@example.com');
  const account = await mail.connect({
    userId: owner.userId,
    provider: 'gmail',
    address: 'owner@gmail.com',
    password: 'app-password-1',
  });
  await mail.add(account.id, {
    letter: {
      fromAddress: 'daria@example.com',
      fromName: 'Дарья',
      subject: 'Вопрос',
      text: 'Сколько стоит стрижка?',
      headers: {},
      receivedAt: new Date().toISOString(),
    },
    messageId: '<1@x>',
    replyTo: null,
    triage: null,
  });
  const [queued] = await mail.queued(1, 1);
  await mail.fail(queued!.id);

  const inbox = `${app.base}/api/solutions/inbox`;
  const letters = async (headers: Record<string, string>) =>
    ((await (await fetch(inbox, { headers })).json()) as { items: Array<{ kind: string }> }).items;
  const close = async (headers: Record<string, string>, action = 'replied') =>
    (await fetch(`${inbox}/mail/${queued!.id}/${action}`, { method: 'POST', headers })).status;

  assert.deepEqual(await letters(owner.headers), [], 'почта закрыта');
  assert.equal(await close(owner.headers), 503);
  process.env.MAIL_INBOX_ENABLED = 'on';
  setMailInboxPilotForTests([owner.userId, stranger.userId]);
  assert.deepEqual(
    (await letters(owner.headers)).map((item) => item.kind),
    ['mail'],
  );
  assert.deepEqual(await letters(stranger.headers), []);
  assert.equal(
    (await fetch(`${inbox}/mail/${queued!.id}/replied`, { method: 'POST' })).status,
    401,
  );
  assert.equal(await close(stranger.headers), 404);
  assert.equal(await close(owner.headers, 'send'), 404);
  assert.equal(await close(owner.headers, 'dismiss'), 200);
  assert.equal(await close(owner.headers), 404, 'уже закрыто');
  assert.deepEqual(await letters(owner.headers), []);
});
