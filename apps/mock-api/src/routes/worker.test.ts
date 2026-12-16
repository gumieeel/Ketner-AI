/**
 * Агент-работник по HTTP (docs/AGENT_WORKER_V1.md): настройки и «Записи» владельца. Любой отказ —
 * понятный JSON с кодом и текстом, не ошибка 500; чужое — 404.
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../app.js';
import { BuilderService, defaultConfig } from '../builder/service.js';
import { MemoryBuilderStore } from '../builder/store.js';
import { defaultWorkerSettings } from '../builder/worker/settings.js';
import { MemoryBookingStore } from '../builder/worker/store.js';
import { BOOKING_SYNC } from '../builder/worker/sync.js';
import {
  setAgentWorkerKilledForTests,
  setAgentWorkerPilotForTests,
} from '../builder/worker/worker-switch.js';
import { AccountTiers, type AccountTier } from '../billing/account-tiers.js';
import { setTierEnforcedForTests } from '../billing/tier-usage.js';
import { DocStore } from '../store/doc-store.js';
import { MemoryBudgetStore } from '../discovery/budget.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { MemoryDeliveryJournal } from '../google/delivery-journal.js';
import type { MailMessage } from '../services/mailer.js';
import { createConversationStore } from '../store/conversation-store.js';
import { createSubscriptionStore } from '../store/subscription-store.js';
import { createUserStore } from '../store/user-store.js';
import { UsageStore } from '../store/usage-store.js';
import { memoryToolStores } from '../testing/builder-fixtures.js';
import { isCodeMail, rememberCodeMails, signupAndVerify } from '../testing/signup.js';

const HOUR = 3_600_000;
const noGateway = {
  async stream() {
    throw new Error('not used');
  },
};

async function start(options: { accountTiers?: AccountTiers } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-worker-'));
  const mails: MailMessage[] = [];
  const builderStore = new MemoryBuilderStore();
  const bookingJournal = new MemoryDeliveryJournal(Date.now, BOOKING_SYNC);
  const bookings = new MemoryBookingStore(
    Date.now,
    (id, op) => bookingJournal.executions.get(`booking:${id}:${op}`)?.status ?? null,
  );
  const discoveryStore = new MemoryDiscoveryStore();
  const budget = new MemoryBudgetStore();
  const tools = memoryToolStores(builderStore);
  const stores = () => ({
    store: discoveryStore,
    budget,
    builder: builderStore,
    ...tools,
    bookings,
    bookingJournal,
  });
  const app = createApp({
    store: createConversationStore(join(dir, 'c.json')),
    userStore: createUserStore(join(dir, 'u.json')),
    subscriptionStore: createSubscriptionStore(join(dir, 's.json')),
    usageStore: new UsageStore(join(dir, 'usage.json')),
    discoveryEnabled: true,
    discovery: { stores },
    ...(options.accountTiers ? { accountTiers: options.accountTiers } : {}),
    builder: new BuilderService({
      store: builderStore,
      discovery: discoveryStore,
      gateway: noGateway,
    }),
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
  return { base, builderStore, bookings, close: () => server.close() };
}

async function signup(base: string, email: string): Promise<{ token: string; userId: string }> {
  const response = await signupAndVerify(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', name: 'User' }),
  });
  const body = (await response.json()) as { token: string; user: { id: string } };
  return { token: body.token, userId: body.user.id };
}

async function createBot(store: MemoryBuilderStore, ownerId: string, id: string) {
  const now = new Date().toISOString();
  await store.createSolution(
    {
      id,
      ownerId,
      type: 'customer_bot',
      template: 'customer_bot',
      bot: {
        slug: `bot-${id}`,
        greeting: '',
        quickReplies: [],
        dailyCapCredits: 1000,
        corrections: [],
      },
      status: 'active',
      name: 'Салон',
      currentVersion: 1,
      activeVersion: 1,
      source: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
    },
    { solutionId: id, number: 1, config: defaultConfig('Салон', 'ru'), createdAt: now },
    [],
  );
}

test('агент-работник по HTTP: настройки, «Записи», отмена и удаление с понятными отказами', async (t) => {
  const app = await start();
  t.after(() => {
    setAgentWorkerPilotForTests(null);
    app.close();
  });
  const owner = await signup(app.base, 'worker-owner@example.com');
  const stranger = await signup(app.base, 'worker-stranger@example.com');
  setAgentWorkerPilotForTests([owner.userId]);
  await createBot(app.builderStore, owner.userId, 'sol-salon');
  const call = (who: { token: string } | null, method: string, path: string, body?: unknown) =>
    fetch(`${app.base}/api/solutions/sol-salon${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Guest-Id': 'guest_workertest',
        ...(who ? { Authorization: `Bearer ${who.token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // Ответы разбираются по полям в проверках ниже.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = async (response: Response) => (await response.json()) as Record<string, any>;

  assert.equal((await call(null, 'GET', '/worker')).status, 401);
  assert.equal((await call(stranger, 'GET', '/worker')).status, 404);

  const view = await call(owner, 'GET', '/worker');
  assert.equal(view.status, 200);
  const worker = (await json(view)).worker;
  assert.equal(worker.available, true);
  assert.equal(worker.google, 'not_connected');
  assert.equal(worker.settings.enabled, false);
  assert.deepEqual(worker.problems, ['not_platform', 'google_not_connected', 'no_services']);

  const { calendar: _calendar, ...body } = {
    ...defaultWorkerSettings(),
    services: [{ key: 'cut', name: 'Стрижка', minutes: 60 }],
  };
  const invalid = await call(owner, 'PUT', '/worker', { ...body, slotStepMinutes: 7 });
  assert.equal(invalid.status, 400);
  assert.equal((await json(invalid)).error.code, 'validation_failed');
  const cannot = await call(owner, 'PUT', '/worker', { ...body, enabled: true });
  assert.equal(cannot.status, 409);
  const cannotBody = await json(cannot);
  assert.equal(cannotBody.error.code, 'cannot_enable');
  assert.deepEqual(cannotBody.error.details.problems, ['not_platform', 'google_not_connected']);
  const saved = await call(owner, 'PUT', '/worker', body);
  assert.equal(saved.status, 200);
  assert.deepEqual((await json(saved)).worker.settings.services, body.services);
  assert.equal((await call(stranger, 'PUT', '/worker', body)).status, 404);

  // Записи: будущая подтверждённая (как от инструмента book).
  const startsAt = Math.ceil(Date.now() / HOUR) * HOUR + 48 * HOUR;
  const made = await app.bookings.create(
    {
      userId: owner.userId,
      solutionId: 'sol-salon',
      conversationId: 'conv-1',
      visitorId: 'tg:1',
      channel: 'telegram',
      serviceKey: 'cut',
      serviceName: 'Стрижка',
      startsAt,
      endsAt: startsAt + HOUR,
      customerName: 'Анна',
      customerContact: '+79161234567',
    },
    {
      bufferMinutes: 0,
      perCustomerActive: 2,
      autoPerDay: 20,
      dayStart: Date.now() - HOUR,
      now: Date.now(),
      owner: { always: false, until: null },
    },
  );
  assert.ok(made.ok);
  const id = made.booking.id;
  const list = await json(await call(owner, 'GET', '/bookings'));
  assert.deepEqual(
    list.bookings.map((b: Record<string, unknown>) => [
      b.id,
      b.customerName,
      b.status,
      b.conversationId,
      b.conversationDeleted,
      b.calendar,
    ]),
    [[id, 'Анна', 'confirmed', 'conv-1', false, 'pending']],
  );
  // «Записать в календарь» без подключения Google — понятный отказ.
  const sync = await call(owner, 'POST', `/bookings/${id}/sync`);
  assert.equal(sync.status, 409);
  assert.equal((await json(sync)).error.code, 'google_reconnect');
  assert.equal((await call(stranger, 'POST', `/bookings/${id}/sync`)).status, 404);
  assert.ok(!('visitorId' in list.bookings[0]));
  assert.equal((await call(stranger, 'GET', '/bookings')).status, 404);

  const upcoming = await call(owner, 'DELETE', `/bookings/${id}`);
  assert.equal(upcoming.status, 409);
  const upcomingBody = await json(upcoming);
  assert.equal(upcomingBody.error.code, 'cancel_first');
  assert.match(upcomingBody.error.message, /Сначала отмените/);
  assert.equal((await call(stranger, 'DELETE', `/bookings/${id}`)).status, 404);
  assert.equal((await call(stranger, 'POST', `/bookings/${id}/cancel`)).status, 404);

  const cancelled = await call(owner, 'POST', `/bookings/${id}/cancel`);
  assert.equal(cancelled.status, 200);
  const cancelledBody = await json(cancelled);
  assert.equal(cancelledBody.booking.status, 'cancelled');
  assert.equal(cancelledBody.clientNotified, false);
  const again = await call(owner, 'POST', `/bookings/${id}/cancel`);
  assert.equal(again.status, 409);
  assert.equal((await json(again)).error.code, 'not_cancellable');

  // Google не подключён: событие не создавалось — ждать нечего, запись удаляется.
  const deleted = await call(owner, 'DELETE', `/bookings/${id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await json(deleted), {
    deleted: true,
    declinedReschedule: false,
    message: 'Запись удалена.',
  });
  const missing = await call(owner, 'DELETE', `/bookings/${id}`);
  assert.equal(missing.status, 404);
  assert.equal((await json(missing)).error.code, 'not_found');
  assert.equal((await call(owner, 'DELETE', '/bookings/not-an-id')).status, 404);

  // «Ждёт владельца» (6.1): решение из «Записей».
  const asked = await app.bookings.create(
    {
      userId: owner.userId,
      solutionId: 'sol-salon',
      conversationId: 'conv-2',
      visitorId: 'tg:2',
      channel: 'telegram',
      serviceKey: 'cut',
      serviceName: 'Стрижка',
      startsAt,
      endsAt: startsAt + HOUR,
      customerName: 'Борис',
      customerContact: null,
    },
    {
      bufferMinutes: 0,
      perCustomerActive: 2,
      autoPerDay: 20,
      dayStart: Date.now() - HOUR,
      now: Date.now(),
      owner: { always: true, until: Date.now() + HOUR },
    },
  );
  assert.ok(asked.ok);
  const askedId = asked.booking.id;
  const pendingList = await json(await call(owner, 'GET', '/bookings'));
  const pendingRow = pendingList.bookings.find((b: Record<string, unknown>) => b.id === askedId);
  assert.equal(pendingRow.status, 'awaiting_owner');
  assert.equal(pendingRow.pendingChange, 'create');
  assert.equal(pendingRow.decisionUntil, asked.booking.decisionUntil);
  assert.equal(pendingRow.calendar, null, 'в Google до решения ничего');
  // Удалить, пока клиент ждёт решения, нельзя: он не получил бы ответа.
  const early = await call(owner, 'DELETE', `/bookings/${askedId}`);
  assert.equal(early.status, 409);
  const earlyBody = await json(early);
  assert.equal(earlyBody.error.code, 'decide_first');
  assert.match(earlyBody.error.message, /Сначала подтвердите или отклоните/);
  const bad = await call(owner, 'POST', `/bookings/${askedId}/decision`, { decision: 'maybe' });
  assert.equal(bad.status, 400);
  assert.equal((await json(bad)).error.code, 'validation_failed');
  assert.equal(
    (await call(stranger, 'POST', `/bookings/${askedId}/decision`, { decision: 'confirm' })).status,
    404,
  );
  const decided = await call(owner, 'POST', `/bookings/${askedId}/decision`, {
    decision: 'confirm',
  });
  assert.equal(decided.status, 200);
  const decidedBody = await json(decided);
  assert.equal(decidedBody.outcome, 'confirmed');
  assert.equal(decidedBody.booking.status, 'confirmed');
  assert.equal(decidedBody.booking.confirmedBy, 'owner');
  assert.equal(decidedBody.booking.pendingChange, null);
  assert.equal(decidedBody.delivery, 'no_conversation');
  assert.match(decidedBody.message, /^Подтверждено\. Диалог с клиентом удалён/);
  const twice = await call(owner, 'POST', `/bookings/${askedId}/decision`, { decision: 'decline' });
  assert.equal(twice.status, 409);
  const twiceBody = await json(twice);
  assert.equal(twiceBody.error.code, 'not_pending');
  assert.match(twiceBody.error.message, /Решение уже принято: запись подтверждена/);
});

type View = { worker: { available: boolean; access: string; problems: string[] } };

test('агент-работник по HTTP: доступ по тарифу — Start и Growth да, без тарифа и Business нет', async (t) => {
  setTierEnforcedForTests(true);
  const tiers = new AccountTiers(
    new DocStore<AccountTier>(`account_tiers_worker_${Math.random()}`),
  );
  const app = await start({ accountTiers: tiers });
  t.after(() => {
    setAgentWorkerPilotForTests(null);
    setTierEnforcedForTests(null);
    app.close();
  });
  const owner = await signup(app.base, 'worker-nonpilot@example.com');
  setAgentWorkerPilotForTests([]);
  await createBot(app.builderStore, owner.userId, 'sol-salon');
  const view = async () =>
    (
      (await (
        await fetch(`${app.base}/api/solutions/sol-salon/worker`, {
          headers: { Authorization: `Bearer ${owner.token}`, 'X-Guest-Id': 'guest_workertest' },
        })
      ).json()) as View
    ).worker;

  // Без тарифа: карточка «входит в тарифы Start и Growth», включить нельзя.
  let worker = await view();
  assert.equal(worker.available, false);
  assert.equal(worker.access, 'tier_required');
  assert.ok(worker.problems.includes('tier_required'));
  assert.ok(!worker.problems.includes('not_available'));

  for (const tier of ['start', 'growth'] as const) {
    await tiers.set(owner.userId, tier, 'admin');
    worker = await view();
    assert.equal(worker.access, 'open', tier);
    assert.equal(worker.available, true, tier);
    assert.ok(!worker.problems.includes('tier_required'), tier);
  }
  for (const tier of ['business', 'scale'] as const) {
    await tiers.set(owner.userId, tier, 'admin');
    worker = await view();
    assert.equal(worker.access, 'tier_required', tier);
  }

  // Тарифы выключены — открыто всем.
  setTierEnforcedForTests(false);
  await tiers.remove(owner.userId);
  assert.equal((await view()).access, 'open');
});

test('агент-работник по HTTP: AGENT_WORKER=off — раздела нет даже у пилота, «Записи» видны', async (t) => {
  const app = await start();
  t.after(() => {
    setAgentWorkerPilotForTests(null);
    setAgentWorkerKilledForTests(null);
    app.close();
  });
  const owner = await signup(app.base, 'worker-killed@example.com');
  setAgentWorkerPilotForTests([owner.userId]);
  setAgentWorkerKilledForTests(true);
  await createBot(app.builderStore, owner.userId, 'sol-salon');
  const headers = { Authorization: `Bearer ${owner.token}`, 'X-Guest-Id': 'guest_workertest' };
  const worker = (
    (await (await fetch(`${app.base}/api/solutions/sol-salon/worker`, { headers })).json()) as View
  ).worker;
  assert.equal(worker.access, 'off');
  assert.equal(worker.available, false);
  assert.ok(worker.problems.includes('not_available'));
  const list = await fetch(`${app.base}/api/solutions/sol-salon/bookings`, { headers });
  assert.equal(list.status, 200);
});

test('таблица цен по HTTP: Google Таблица не подключена — понятный отказ; чужое — 404', async (t) => {
  const app = await start();
  t.after(() => {
    setAgentWorkerPilotForTests(null);
    app.close();
  });
  const owner = await signup(app.base, 'catalog-owner@example.com');
  const stranger = await signup(app.base, 'catalog-stranger@example.com');
  setAgentWorkerPilotForTests([owner.userId]);
  await createBot(app.builderStore, owner.userId, 'sol-shop');
  const call = (who: { token: string } | null, method: string, path: string, body?: unknown) =>
    fetch(`${app.base}/api/solutions/sol-shop${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Guest-Id': 'guest_workertest',
        ...(who ? { Authorization: `Bearer ${who.token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const code = async (response: Response) =>
    ((await response.json()) as { error: { code: string } }).error.code;
  const file = { fileId: '1PriceFileId_abcdefghijklmnop' };

  assert.equal((await call(null, 'POST', '/worker/catalog/preview', file)).status, 401);
  assert.equal((await call(stranger, 'POST', '/worker/catalog/preview', file)).status, 404);
  const view = await call(owner, 'GET', '/worker');
  assert.equal(((await view.json()) as { worker: { prices: boolean } }).worker.prices, true);

  const bad = await call(owner, 'POST', '/worker/catalog/preview', { fileId: 'x' });
  assert.equal(bad.status, 400);
  assert.equal(await code(bad), 'validation_failed');
  const preview = await call(owner, 'POST', '/worker/catalog/preview', file);
  assert.equal(preview.status, 409);
  assert.equal(await code(preview), 'sheets_reconnect');
  const save = await call(owner, 'PUT', '/worker/catalog', {
    ...file,
    sheet: 'Товары',
    columns: { name: 0 },
  });
  assert.equal(save.status, 409);
  assert.equal(await code(save), 'sheets_reconnect');

  const refresh = await call(owner, 'POST', '/worker/catalog/refresh');
  assert.equal(refresh.status, 409);
  assert.equal(await code(refresh), 'no_catalog');
  assert.equal((await call(stranger, 'DELETE', '/worker/catalog')).status, 404);
  const removed = await call(owner, 'DELETE', '/worker/catalog');
  assert.equal(removed.status, 200);
  const settings = ((await removed.json()) as { worker: { settings: Record<string, unknown> } })
    .worker.settings;
  assert.equal(settings.catalog, undefined);
});
