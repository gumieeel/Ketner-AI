import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { createApp } from '../app.js';
import { MemoryBudgetStore } from '../discovery/budget.js';
import { DiscoveryService } from '../discovery/service.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { contextTemplate, discoveryTemplate } from '../discovery/templates.js';
import { createWaitlistStore, waitlistCapabilityOf } from '../discovery/waitlist.js';
import { AccountErasure } from '../platform/account-erasure.js';
import { registerAccountErasure } from '../platform/account-erasure-setup.js';
import type { MailMessage } from '../services/mailer.js';
import { createConversationStore } from '../store/conversation-store.js';
import { createSubscriptionStore } from '../store/subscription-store.js';
import { createUserStore } from '../store/user-store.js';
import { UsageStore } from '../store/usage-store.js';
import { isCodeMail, rememberCodeMails, signupAndVerify } from '../testing/signup.js';
import { createGoogleConnectionStore } from '../google/connection-store.js';

const TEXT = 'Салон красоты: клиенты записываются по телефону, напоминаний о записи нет.';

/**
 * Поиск возможностей на демо-шаблоне: «скоро» с записью в календарь и CRM, «скоро» вне листа
 * ожидания (разбор изображений) и одна возможность из шаблона.
 */
const DISCOVERY = (() => {
  const template = JSON.parse(discoveryTemplate('ru')) as {
    opportunities: Array<Record<string, unknown>>;
  };
  const base = { ...template.opportunities[0]!, recipe: null, solutionType: 'workflow' };
  template.opportunities = [
    { ...base, title: 'Напоминания о записи', requires: ['calendar_booking', 'crm'] },
    { ...base, title: 'Разбор фото работ', requires: ['vision'] },
    // Поиск возможностей требует хотя бы три.
    template.opportunities[0]!,
  ];
  return JSON.stringify(template);
})();

const gateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    const stage = request.task?.id.split(':')[1];
    const input = request.messages[0]?.content ?? '';
    callbacks.onDelta(stage === 'context' ? contextTemplate(input, 'ru') : DISCOVERY);
    callbacks.onDone({
      inputTokens: 1,
      outputTokens: 1,
      source: 'provider',
      finishReason: 'stop',
      canContinue: false,
      selectedModel: { id: request.modelId, name: request.modelId },
      costUsd: 0.001,
      creditsUsd: 0,
    });
  },
};

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-waitlist-'));
  const mails: MailMessage[] = [];
  const waitlist = createWaitlistStore();
  const service = new DiscoveryService({
    store: new MemoryDiscoveryStore(),
    budget: new MemoryBudgetStore(),
    gateway,
    userCapabilities: () => ({ hasPurchasedCredits: false, githubConnected: false }),
    freeDailyUsd: 5,
    budgetTimeZone: 'UTC',
  });
  const app = createApp({
    store: createConversationStore(join(dir, 'c.json')),
    userStore: createUserStore(join(dir, 'u.json')),
    subscriptionStore: createSubscriptionStore(join(dir, 's.json')),
    usageStore: new UsageStore(join(dir, 'usage.json')),
    discoveryEnabled: true,
    discovery: { service },
    waitlist,
    mailer: {
      kind: 'smtp',
      async send(message) {
        if (isCodeMail(message)) mails.push(message);
      },
    },
  });
  const server: Server = app.listen(0);
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  rememberCodeMails(base, mails);
  return { base, service, waitlist, close: () => server.close() };
}

async function signup(base: string, email: string) {
  const response = await signupAndVerify(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', name: 'Owner' }),
  });
  const body = (await response.json()) as { token: string; user: { id: string } };
  return { token: body.token, userId: body.user.id };
}

/** Анализ до отчёта: создать, ответить на первый вопрос, дождаться поиска возможностей. */
async function analyze(app: { base: string; service: DiscoveryService }, token: string) {
  const created = await fetch(`${app.base}/api/analyses`, {
    method: 'POST',
    headers: json(token),
    body: JSON.stringify({ text: TEXT }),
  });
  const id = ((await created.json()) as { analysis: { id: string } }).analysis.id;
  await app.service.whenIdle();
  const continued = await fetch(`${app.base}/api/analyses/${id}/continue`, {
    method: 'POST',
    headers: json(token),
    body: JSON.stringify({ answers: { q1: { value: 'Сайт' } } }),
  });
  assert.equal(continued.status, 202);
  await app.service.whenIdle();
  return id;
}

const json = (token: string | null) => ({
  'Content-Type': 'application/json',
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
});

interface Item {
  id: string;
  title: string;
  launch: string;
  waitlist: string | null;
  wanted: boolean;
}

test('возможность листа ожидания: первая из списка в requires; вне списка — нет', () => {
  assert.equal(waitlistCapabilityOf(['text_generation', 'crm', 'calendar_booking']), 'crm');
  assert.equal(waitlistCapabilityOf(['auto_posting']), 'auto_posting');
  assert.equal(waitlistCapabilityOf(['follow_ups', 'messengers']), 'follow_ups');
  assert.equal(waitlistCapabilityOf(['vision', 'scheduled_runs']), null);
});

test('«Хочу это»: вход обязателен, одна запись на пару, флаг wanted в отчёте, снятие', async () => {
  const app = await start();
  try {
    const { token, userId } = await signup(app.base, 'waitlist-owner@example.com');
    const analysisId = await analyze(app, token);

    const read = async () => {
      const response = await fetch(`${app.base}/api/analyses/${analysisId}`, {
        headers: json(token),
      });
      return ((await response.json()) as { analysis: { opportunities: Item[] } }).analysis
        .opportunities;
    };
    const before = await read();
    const reminders = before.find((item) => item.title === 'Напоминания о записи')!;
    const photos = before.find((item) => item.title === 'Разбор фото работ')!;
    assert.equal(reminders.launch, 'soon');
    // CRM человек не назвал — ждать подключения к ней незачем, у Ketner есть своя (own-services.ts);
    // кнопка относится к следующей возможности из списка.
    assert.equal(reminders.waitlist, 'calendar_booking');
    assert.equal(reminders.wanted, false);
    // Вне списка ожидания — без кнопки.
    assert.equal(photos.waitlist, null);

    // Гость — 401.
    const guest = await fetch(`${app.base}/api/waitlist`, {
      method: 'POST',
      headers: json(null),
      body: JSON.stringify({ capability: 'calendar_booking' }),
    });
    assert.equal(guest.status, 401);
    // Чего нет в списке — 400.
    const unknown = await fetch(`${app.base}/api/waitlist`, {
      method: 'POST',
      headers: json(token),
      body: JSON.stringify({ capability: 'vision' }),
    });
    assert.equal(unknown.status, 400);

    const body = { capability: 'calendar_booking', analysisId, opportunityId: reminders.id };
    const first = await fetch(`${app.base}/api/waitlist`, {
      method: 'POST',
      headers: json(token),
      body: JSON.stringify(body),
    });
    assert.equal(first.status, 201);
    const again = await fetch(`${app.base}/api/waitlist`, {
      method: 'POST',
      headers: json(token),
      body: JSON.stringify(body),
    });
    assert.equal(again.status, 200);
    const docs = app.waitlist.ofUser(userId);
    assert.equal(docs.length, 1);
    assert.equal(docs[0]!.analysisId, analysisId);
    assert.equal(docs[0]!.opportunityId, reminders.id);

    assert.equal((await read()).find((item) => item.id === reminders.id)!.wanted, true);

    const removed = await fetch(`${app.base}/api/waitlist/calendar_booking`, {
      method: 'DELETE',
      headers: json(token),
    });
    assert.equal(removed.status, 200);
    assert.equal(app.waitlist.ofUser(userId).length, 0);
    assert.equal((await read()).find((item) => item.id === reminders.id)!.wanted, false);
  } finally {
    app.close();
  }
});

test('чужой анализ не запоминается: отметка есть, анализа и возможности в ней нет', async () => {
  const app = await start();
  try {
    const owner = await signup(app.base, 'waitlist-a@example.com');
    const other = await signup(app.base, 'waitlist-b@example.com');
    const analysisId = await analyze(app, owner.token);
    const response = await fetch(`${app.base}/api/waitlist`, {
      method: 'POST',
      headers: json(other.token),
      body: JSON.stringify({ capability: 'email', analysisId, opportunityId: 'o1' }),
    });
    assert.equal(response.status, 201);
    const [doc] = app.waitlist.ofUser(other.userId);
    assert.equal(doc!.analysisId, null);
    assert.equal(doc!.opportunityId, null);
    assert.equal(doc!.industry, null);
  } finally {
    app.close();
  }
});

test('«Спрос»: только администратор; всего, за 30 и 7 дней, последние записи с почтой', async () => {
  const app = await start();
  try {
    const user = await signup(app.base, 'waitlist-user@example.com');
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    await app.waitlist.add({
      capability: 'crm',
      userId: user.userId,
      now: new Date(now - 40 * day),
    });
    await app.waitlist.add({ capability: 'crm', userId: 'u-2', now: new Date(now - 10 * day) });
    await app.waitlist.add({ capability: 'crm', userId: 'u-3', now: new Date(now - day) });
    await app.waitlist.add({
      capability: 'auto_posting',
      userId: user.userId,
      industry: 'beauty',
      now: new Date(now),
    });

    const denied = await fetch(`${app.base}/api/admin/waitlist`, { headers: json(user.token) });
    assert.equal(denied.status, 403);

    const admin = await signup(app.base, 'test-admin@example.com');
    const response = await fetch(`${app.base}/api/admin/waitlist`, { headers: json(admin.token) });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      demand: Array<{ capability: string; total: number; last30Days: number; last7Days: number }>;
      recent: Array<{ capability: string; email: string | null; industry: string | null }>;
    };
    assert.deepEqual(
      body.demand.find((row) => row.capability === 'crm'),
      { capability: 'crm', total: 3, last30Days: 2, last7Days: 1 },
    );
    assert.equal(body.demand.length, 6);
    const { createdAt: _at, ...latest } = body.recent[0]! as (typeof body.recent)[0] & {
      createdAt: string;
    };
    assert.deepEqual(latest, {
      capability: 'auto_posting',
      email: 'waitlist-user@example.com',
      industry: 'beauty',
    });
    assert.equal(body.recent.length, 4);
  } finally {
    app.close();
  }
});

test('удаление аккаунта стирает его отметки, чужие остаются', async () => {
  const waitlist = createWaitlistStore();
  await waitlist.add({ capability: 'crm', userId: 'user-1' });
  await waitlist.add({ capability: 'email', userId: 'user-1' });
  await waitlist.add({ capability: 'crm', userId: 'user-2' });
  const registry = new AccountErasure();
  registerAccountErasure(registry, {
    google: {
      store: createGoogleConnectionStore({ secret: 'test-secret-for-ci-at-least-32-chars-long' }),
    },
    waitlist,
    trials: null,
    telegramChannels: null,
    whatsappChannels: null,
    n8n: null,
    solutions: null,
    implementationRequests: null,
    payments: null,
    mail: null,
    scenarios: null,
    bitrix24: null,
    skills: null,
  });
  assert.ok(registry.registered().includes('waitlist'));
  const preview = await registry.preview('user-1');
  assert.equal(preview.steps.find((step) => step.name === 'waitlist')!.items[0]!.count, 2);
  const report = await registry.erase('user-1');
  assert.equal(report.steps.find((step) => step.name === 'waitlist')!.items[0]!.count, 2);
  assert.equal(waitlist.ofUser('user-1').length, 0);
  assert.equal(waitlist.ofUser('user-2').length, 1);
});
