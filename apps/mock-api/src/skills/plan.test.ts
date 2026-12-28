import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { siteLink } from '../owner-commands/run.js';
import { openTestSql } from '../testing/sql.js';
import { DealCommands } from './deal-commands.js';
import { DealStore } from './deal-store.js';
import { DealSync } from './deal-sync.js';
import { newDeal } from './deals.js';
import { LedgerCommands } from './ledger-commands.js';
import { LedgerStore } from './ledger-store.js';
import { createSkillsPlanRouter, FREE_LEDGER_MONTH, FREE_OPEN_DEALS, SkillsPlan } from './plan.js';

/** Умения и тариф: пределы воронки и учёта, что закрыто без тарифа и что остаётся открытым. */

const NOW = Date.UTC(2027, 0, 20, 12);
const TODAY = '2027-01-20';

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const user of ['u-a', 'u-paid']) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
      [`sol-${user}`, user],
    );
  }
  const clock = { now: NOW };
  const deals = new DealStore(sql.runner, () => clock.now);
  const ledger = new LedgerStore(sql.runner, () => clock.now);
  const claimed = new Set<string>();
  const told: string[] = [];
  const state = { reached: true };
  const plan = new SkillsPlan({
    tierOf: (userId) => (userId === 'u-paid' ? 'start' : null),
    deals: () => deals,
    ledger: () => ledger,
    claims: () => ({
      claim: async (key) => !claimed.has(key) && Boolean(claimed.add(key)),
      release: async (key) => void claimed.delete(key),
    }),
    tellOwner: async (userId) => {
      told.push(userId);
      return state.reached;
    },
    pilot: ['u-pilot'],
    now: () => clock.now,
  });
  const deal = (userId: string, sourceKey: string | null = null) =>
    newDeal(
      userId,
      {
        at: new Date(NOW).toISOString(),
        agentId: null,
        conversationId: null,
        sourceKey,
        source: 'manual',
        title: 'Кухня',
        name: null,
        contact: null,
      },
      'new',
      'owner',
    );
  const fillDeals = async (userId: string, count: number) => {
    const all = Array.from({ length: count }, () => deal(userId));
    for (const item of all) await deals.create(item);
    return all;
  };
  const record = (userId: string, sourceKey: string) =>
    ledger.add(userId, {
      kind: 'expense',
      amount: 100,
      currency: 'KZT',
      category: 'materials',
      note: null,
      occurredOn: TODAY,
      source: 'text',
      sourceKey,
    });
  const fillLedger = async (userId: string, count: number) => {
    for (let at = 0; at < count; at += 1) await record(userId, `fill:${at}`);
  };
  return { clock, deals, ledger, plan, told, state, fillDeals, fillLedger, record };
}

test('считаем открытые сделки и записи этого месяца, только свои', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const { plan } = h;
  const [first] = await h.fillDeals('u-a', 3);
  await h.fillLedger('u-a', 2);
  await h.fillDeals('u-b', 1);
  assert.deepEqual(await plan.view('u-a'), {
    full: false,
    deals: { used: 3, limit: 20 },
    ledger: { used: 2, limit: 50 },
  });
  for (const user of ['u-paid', 'u-pilot']) {
    assert.deepEqual(await plan.view(user), { full: true });
    assert.equal(await plan.dealRoom(user), Infinity);
    assert.equal(await plan.ledgerRoom(user), Infinity);
  }

  // Закрыли сделку и убрали запись — место вернулось; повтор сообщения места не занимает.
  await h.deals.edit('u-a', first!.id, { stage: 'won' });
  const again = await h.record('u-a', 'fill:0');
  assert.equal(await plan.ledgerRoom('u-a'), 48);
  await h.ledger.edit('u-a', again.id, { voided: true });
  assert.equal(await plan.dealRoom('u-a'), 18);
  assert.equal(await plan.ledgerRoom('u-a'), 49);

  h.clock.now = Date.UTC(2027, 1, 1);
  assert.equal(await plan.ledgerRoom('u-a'), 50, 'с 1-го числа счёт новый');
  assert.equal(await plan.dealRoom('u-a'), 18, 'открытые сделки от месяца не зависят');
});

test('бот: место кончилось — сделка и запись не заводятся, ссылка на тарифы', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const link = (path: string) => siteLink('https://example.com', path);
  const dealBot = new DealCommands({
    enabledFor: () => true,
    store: () => h.deals,
    link,
    dealRoom: h.plan.dealRoom,
    now: () => NOW,
  });
  const ledgerBot = new LedgerCommands({
    enabledFor: () => true,
    store: () => h.ledger,
    deals: () => h.deals,
    link,
    ledgerRoom: h.plan.ledgerRoom,
  });
  for (const user of ['u-a', 'u-paid']) {
    await h.deals.saveSettings(user, { enabled: true });
    await h.fillDeals(user, FREE_OPEN_DEALS - 1);
    await h.fillLedger(user, FREE_LEDGER_MONTH - 1);
  }
  const add = (user: string) =>
    dealBot.add(user, { title: 'Шкаф', customer: 'Марат', amount: null, currency: null });
  assert.match((await add('u-a'))!.html, /Новая сделка/);
  const refused = (await add('u-a'))!;
  assert.match(refused.html, /до 20 открытых сделок/);
  assert.deepEqual(refused.buttons, [
    [{ text: 'Открыть в Ketner', url: 'https://example.com/pricing' }],
  ]);
  assert.equal(await h.deals.openCount('u-a'), 20);
  await add('u-paid');
  await add('u-paid');
  assert.equal(await h.deals.openCount('u-paid'), 21);

  const entry = {
    kind: 'expense' as const,
    amount: 5,
    currency: null,
    category: 'materials' as const,
    note: null,
    occurredOn: TODAY,
    customer: null,
  };
  const write = async (user: string, key: string, count: number) =>
    (await ledgerBot.run(
      user,
      { do: 'entries', entries: Array.from({ length: count }, () => entry) },
      TODAY,
      key,
    ))!.html;
  // Две записи в одном сообщении, а место одно: половину не пишем.
  assert.match(await write('u-a', 'tg:1', 2), /Осталось 1/);
  assert.equal(await h.ledger.addedThisMonth('u-a'), 49);
  assert.match(await write('u-a', 'tg:2', 1), /✅ Расход/);
  assert.match(await write('u-a', 'tg:3', 1), /закончились/);
  assert.equal(await h.ledger.addedThisMonth('u-a'), 50);
  await write('u-paid', 'tg:1', 2);
  assert.equal(await h.ledger.addedThisMonth('u-paid'), 51);
});

test('заявка сверх предела сделкой не становится: владельцу — раз в месяц', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const sync = new DealSync({
    store: () => h.deals,
    enabledFor: () => true,
    plan: h.plan,
    now: () => h.clock.now,
  });
  const form = (userId: string, key: string) =>
    sync.form({ userId, agentId: `sol-${userId}`, key, previous: null, event: { name: 'Марат' } });
  for (const user of ['u-a', 'u-paid']) {
    await h.deals.saveSettings(user, { enabled: true });
    await h.fillDeals(user, FREE_OPEN_DEALS);
  }
  h.state.reached = false;
  await form('u-a', 'form:1');
  assert.deepEqual(h.told, ['u-a']);
  h.state.reached = true;
  await form('u-a', 'form:2');
  await form('u-a', 'form:3');
  assert.deepEqual(h.told, ['u-a', 'u-a'], 'не дошло — ещё раз, дошло — больше не пишем');
  assert.equal(await h.deals.openCount('u-a'), 20);
  await form('u-paid', 'form:1');
  assert.equal(await h.deals.openCount('u-paid'), 21);
  assert.equal(h.told.length, 2);
});

test('HTTP: без тарифа новое закрыто, своё видно, закрывается и удаляется', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.get('x-user');
    if (id) Object.assign(request, { user: { id } });
    next();
  });
  app.use(createSkillsPlanRouter({ plan: h.plan, enabledFor: (userId) => userId !== 'u-closed' }));
  // Дальше — маршруты умений.
  app.use((_request, response) => response.json({ passed: true }));
  const server = app.listen(0);
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (user: string | null, method: string, path: string, body?: unknown) => {
    const response = await fetch(origin + path, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = (await response.json()) as { error?: { code: string } };
    return answer.error?.code ?? response.status;
  };
  const closed = [
    ['POST', '/documents/d1/approve'],
    ['PUT', '/document-templates/contract'],
    ['PUT', '/business-card'],
    ['POST', '/business-files'],
    ['POST', '/papers'],
    ['PUT', '/reviews'],
    ['PUT', '/winback'],
    ['POST', '/stock'],
    ['POST', '/staff'],
    ['POST', '/staff/tasks'],
    ['POST', '/staff/sf1/invite'],
  ] as const;
  for (const [method, path] of closed) {
    assert.equal(await call('u-a', method, path, { enabled: true }), 'tier_required', path);
    assert.equal(await call('u-paid', method, path, {}), 200, path);
    assert.equal(await call(null, method, path, {}), 'unauthorized', path);
    // О закрытых умениях отвечает сам маршрут.
    assert.equal(await call('u-closed', method, path, {}), 200, path);
  }
  for (const [method, path, body] of [
    ['GET', '/documents'],
    ['GET', '/documents/d1/pdf'],
    ['DELETE', '/documents/d1'],
    ['PUT', '/winback', { enabled: false }],
    ['POST', '/staff/sf1/remove', {}],
    ['PATCH', '/staff/tasks/st1', { status: 'done' }],
    ['PATCH', '/staff/settings', { evening: false }],
    ['POST', '/deals', { title: 'Кухня' }],
    ['PATCH', '/deals/d1', {}],
    ['POST', '/ledger', {}],
    ['POST', '/debts/k1/paid', {}],
  ] as const) {
    assert.equal(await call('u-a', method, path, body), 200, `${method} ${path}`);
  }

  await h.fillDeals('u-a', FREE_OPEN_DEALS);
  await h.fillLedger('u-a', FREE_LEDGER_MONTH);
  for (const [method, path, body] of [
    ['POST', '/deals', {}],
    ['POST', '/ledger', {}],
    ['POST', '/debts/k1/paid', {}],
    ['PATCH', '/ledger/e1', { voided: false }],
  ] as const) {
    assert.equal(await call('u-a', method, path, body), 'plan_limit', path);
  }
  assert.equal(await call('u-a', 'PATCH', '/ledger/e1', { voided: true }), 200);
  assert.equal(await call('u-a', 'PATCH', '/deals/d1', { stage: 'won' }), 200);

  assert.equal(await call('u-closed', 'GET', '/skills/plan'), 'feature_unavailable');
  assert.equal(await call(null, 'GET', '/skills/plan'), 'unauthorized');
});
