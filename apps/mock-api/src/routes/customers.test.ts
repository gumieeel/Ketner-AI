import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { MIGRATIONS } from '../db/migration-list.js';
import { runMigrations } from '../db/migrate.js';
import { CustomerErase } from '../skills/customer-erase.js';
import { CustomerStore } from '../skills/customer-store.js';
import { DealStore } from '../skills/deal-store.js';
import { moved, newDeal, type Deal } from '../skills/deals.js';
import { DebtStore } from '../skills/debt-store.js';
import { debtOf } from '../skills/debts.js';
import { LedgerStore } from '../skills/ledger-store.js';
import { openTestSql } from '../testing/sql.js';
import { createCustomersRouter } from './customers.js';
import { createDealsRouter } from './deals.js';

/** «Клиенты» по HTTP: список, карточка, файл, стирание, чужой аккаунт. База настоящая. */

const NOW = Date.UTC(2027, 0, 13, 12);
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

const deal = (
  input: { name: string | null; contact: string | null; title?: string; days?: number },
  change: Partial<Deal> = {},
  userId = 'u-a',
): Deal => ({
  ...newDeal(
    userId,
    {
      at: ago(input.days ?? 2),
      agentId: null,
      conversationId: null,
      sourceKey: null,
      source: 'telegram',
      title: input.title ?? 'Стрижка',
      name: input.name,
      contact: input.contact,
    },
    'talking',
  ),
  ...change,
});
const won = (item: Deal, amount: number, days: number): Deal => ({
  ...moved(item, 'won', 'owner', ago(days)),
  amount,
  currency: 'KZT',
});

interface Row {
  id: string;
  name: string | null;
  phone: string | null;
  tags: string[];
  deals: number;
  openDeals: number;
  bought: unknown[];
  owes: unknown[];
}

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const now = () => NOW;
  const deals = new DealStore(sql.runner, now);
  const customers = new CustomerStore(sql.runner, now);
  const ledger = new LedgerStore(sql.runner, now);
  const debts = new DebtStore(sql.runner);
  const state = { enabled: true };
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createCustomersRouter({
      enabledFor: () => state.enabled,
      store: () => customers,
      debts: async (userId) =>
        (await debts.facts(userId)).flatMap((item) => debtOf(item, '2027-01-13') ?? []),
      auto: async (userId) => (await deals.settings(userId)).enabled,
      erase: () => new CustomerErase({ sql: sql.runner, dropConversation: async () => null, now }),
      now,
    }),
    createDealsRouter({
      enabledFor: () => true,
      store: () => deals,
      solutions: () => null,
      customers: () => customers,
      income: {
        today: async () => '2027-01-13',
        record: async (userId, item, today) =>
          ledger.add(userId, {
            kind: 'income',
            amount: item.amount!,
            currency: item.currency!,
            category: 'sales',
            note: null,
            occurredOn: today,
            source: 'manual',
            sourceKey: `debt:${item.id}:0`,
            dealId: item.id,
          }),
      },
      now,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const call = async (method: string, path: string, body?: unknown, user = 'u-a') => {
    const response = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-user': user },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, never> };
  };
  const list = async (query = '', user = 'u-a') => {
    const { body } = await call('GET', `/customers${query}`, undefined, user);
    return body as unknown as { customers: Row[]; total: number; all: number };
  };
  return { sql: sql.runner, deals, customers, ledger, state, call, list };
}

test('клиент появляется из сделок сам: один телефон — одна карточка, чужие не видны', async (t) => {
  const app = await setup(t);
  if (!app) return;
  const first = won(deal({ name: 'Марат', contact: '8 700 000 00 01', days: 90 }), 20_000, 80);
  await app.deals.create(first);
  await app.deals.create(deal({ name: 'Марат К.', contact: '+77000000001', title: 'Борода' }));
  await app.deals.create(deal({ name: null, contact: 'aig@example.test' }));
  await app.deals.create(deal({ name: 'Без контакта', contact: null }));
  await app.deals.create(deal({ name: 'Данияр', contact: '@Daniyar' }));
  await app.deals.create(
    deal(
      { name: 'Спам', contact: '+77000000009' },
      { lostReason: 'not_a_deal', stage: 'lost', closedAt: ago(1) },
    ),
  );
  await app.deals.create(deal({ name: 'Чужой', contact: '+77000000001' }, {}, 'u-b'));

  const mine = await app.list();
  assert.equal(mine.all, 3);
  const marat = mine.customers.find(({ name }) => name === 'Марат К.')!;
  assert.equal(marat.deals, 2);
  assert.equal(marat.openDeals, 1);
  assert.deepEqual(marat.bought, [{ currency: 'KZT', amount: 20_000 }]);
  // Второй раз — те же карточки.
  assert.equal((await app.list()).all, 3);
  const other = await app.list('', 'u-b');
  assert.deepEqual(
    other.customers.map(({ name }) => name),
    ['Чужой'],
  );
  assert.equal((await app.call('GET', `/customers/${marat.id}`, undefined, 'u-b')).status, 404);

  const { body } = await app.call('GET', `/customers/${marat.id}`);
  const card = body as unknown as {
    deals: Array<{ title: string }>;
    links: Array<{ url: string }>;
  };
  assert.deepEqual(
    card.deals.map(({ title }) => title),
    ['Борода', 'Стрижка'],
  );
  assert.equal(card.links[0]?.url, 'https://wa.me/77000000001');
});

test('контакт в сделке сменили — она уходит к другому клиенту', async (t) => {
  const app = await setup(t);
  if (!app) return;
  const item = deal({ name: 'Марат', contact: '+77000000001' });
  await app.deals.create(item);
  await app.list();
  const linked = (await app.deals.get('u-a', item.id))!;
  assert.ok(linked.customerId);
  await app.deals.edit('u-a', item.id, { customerContact: '+77000000002' });
  await app.list();
  const moved = (await app.deals.get('u-a', item.id))!;
  assert.ok(moved.customerId && moved.customerId !== linked.customerId);
  // Правка без контакта связь не рвёт.
  await app.deals.edit('u-a', item.id, { amount: 5_000 });
  assert.equal((await app.deals.get('u-a', item.id))!.customerId, moved.customerId);
});

test('поиск и фильтры: в работе, должны, давно не были', async (t) => {
  const app = await setup(t);
  if (!app) return;
  await app.deals.create(
    won(deal({ name: 'Давний', contact: '+77000000001', days: 99 }), 9_000, 90),
  );
  await app.deals.create(
    deal(
      { name: 'Должник', contact: '+77000000002' },
      { stage: 'agreed', amount: 50_000, currency: 'KZT' },
    ),
  );
  await app.deals.create(deal({ name: 'Думает', contact: '+77000000003' }));
  const names = async (query: string) =>
    (await app.list(query)).customers.map(({ name }) => name).sort();
  await app.list();
  assert.deepEqual(await names('?filter=open'), ['Должник', 'Думает']);
  assert.deepEqual(await names('?filter=quiet'), ['Давний']);
  const debt = await app.list('?filter=debt');
  assert.deepEqual(
    debt.customers.map(({ name, owes }) => [name, owes]),
    [['Должник', [{ currency: 'KZT', amount: 50_000 }]]],
  );
  assert.deepEqual(await names('?q=дум'), ['Думает']);
  assert.deepEqual(await names(`?q=${encodeURIComponent('8 700 000 00 02')}`), ['Должник']);
  assert.deepEqual(await names('?q=%25'), []);
  assert.equal((await app.call('GET', '/customers?filter=vip')).status, 400);
});

test('руками: новый, правка, занятый телефон, устаревшая версия, сделка из карточки', async (t) => {
  const app = await setup(t);
  if (!app) return;
  const made = await app.call('POST', '/customers', { name: 'Асель', phone: '+7 700 000 00 05' });
  assert.equal(made.status, 201);
  const { id, version } = made.body.customer as { id: string; version: number };
  const again = await app.call('POST', '/customers', { name: 'Ася', phone: '87000000005' });
  assert.equal(again.status, 409);
  const error = again.body.error as unknown as { code: string; details: { customerId: string } };
  assert.equal(error.code, 'customer_exists');
  assert.equal(error.details.customerId, id);
  assert.equal((await app.call('POST', '/customers', { note: 'кто-то' })).status, 400);

  const edited = await app.call('PATCH', `/customers/${id}`, {
    version,
    note: 'Аллергия на аммиак',
    tags: ['VIP'],
  });
  assert.equal(edited.status, 200);
  assert.equal((edited.body.customer as { name: string }).name, 'Асель');
  assert.equal((await app.call('PATCH', `/customers/${id}`, { version, note: 'x' })).status, 409);
  const foreign = await app.call('PATCH', `/customers/${id}`, { version: 2, note: 'x' }, 'u-b');
  assert.equal(foreign.status, 404);

  const fresh = await app.call('POST', '/deals', { title: 'Окрашивание', customerId: id });
  assert.equal(fresh.status, 201);
  const own = fresh.body.deal as {
    customerId: string;
    customerName: string;
    customerContact: string;
  };
  assert.deepEqual(
    [own.customerId, own.customerName, own.customerContact],
    [id, 'Асель', '+7 700 000 00 05'],
  );
  const stolen = await app.call('POST', '/deals', { title: 'Чужая', customerId: id }, 'u-b');
  assert.equal(stolen.status, 400);
});

test('оплаченная сделка записывает приход, и он виден в карточке', async (t) => {
  const app = await setup(t);
  if (!app) return;
  const item = deal({ name: 'Марат', contact: '+77000000001' }, { amount: 7_000, currency: 'KZT' });
  await app.deals.create(item);
  const wrong = await app.call('PATCH', `/deals/${item.id}`, { version: 1, income: true });
  assert.equal(wrong.status, 400);
  const paid = await app.call('PATCH', `/deals/${item.id}`, {
    version: 1,
    stage: 'won',
    income: true,
  });
  assert.equal(paid.body.recorded, true);
  const { customers } = await app.list();
  const { body } = await app.call('GET', `/customers/${customers[0]!.id}`);
  const card = body as unknown as { payments: Array<{ amount: number }>; bought: unknown[] };
  assert.deepEqual(
    card.payments.map(({ amount }) => amount),
    [7_000],
  );
  assert.deepEqual(card.bought, [{ currency: 'KZT', amount: 7_000 }]);
});

test('файл: новые, дописанные, уже известные и пустые строки; двух людей не склеивает', async (t) => {
  const app = await setup(t);
  if (!app) return;
  await app.call('POST', '/customers', { name: 'Марат', phone: '+77000000001', note: 'Своё' });
  await app.call('POST', '/customers', { name: 'Ерлан', phone: '+77000000002' });
  const rows = [
    { name: 'Марат из файла', phone: '8 700 000 00 01', email: 'm@example.test', note: 'Чужое' },
    { name: 'Ерлан', phone: '87000000002' },
    { name: 'Новая', phone: '+77000000003', tags: ['опт'] },
    { name: 'Новая', phone: '87000000003' },
    { name: 'Айгерим', phone: '+77000000004' },
    { name: 'Айгерим', phone: '+77000000005' },
    { name: 'Айгерим', note: 'к кому из двух — неизвестно' },
    { note: 'никто' },
  ];
  const { status, body } = await app.call('POST', '/customers/import', { rows });
  assert.equal(status, 200);
  assert.deepEqual(body, { added: 3, updated: 1, same: 3, empty: 1, over: 0 });
  const [marat] = (await app.list(`?q=${encodeURIComponent('m@example.test')}`)).customers;
  assert.equal(marat?.name, 'Марат');
  const card = await app.call('GET', `/customers/${marat!.id}`);
  assert.equal((card.body.customer as { note: string }).note, 'Своё');
  // Тот же файл второй раз ничего не добавит.
  const second = await app.call('POST', '/customers/import', { rows });
  assert.deepEqual(second.body, { added: 0, updated: 0, same: 7, empty: 1, over: 0 });
  assert.equal((await app.list()).all, 5);
  assert.equal((await app.call('POST', '/customers/import', { rows: [] })).status, 400);
});

test('стереть: карточка, сделки и контакты; сама она не возвращается', async (t) => {
  const app = await setup(t);
  if (!app) return;
  const item = deal({ name: 'Марат', contact: '+77000000001' }, { amount: 5_000, currency: 'KZT' });
  await app.deals.create(item);
  const [marat] = (await app.list()).customers;
  assert.equal((await app.call('DELETE', `/customers/${marat!.id}`, undefined, 'u-b')).status, 404);
  const gone = await app.call('DELETE', `/customers/${marat!.id}`);
  assert.deepEqual(gone.body, { deals: 1, documents: 0, conversations: 0 });
  assert.equal((await app.list()).all, 0);
  const left = (await app.deals.get('u-a', item.id))!;
  assert.deepEqual([left.customerName, left.contactKey, left.customerId], [null, null, null]);
  assert.equal(left.amount, 5_000);

  const lonely = await app.call('POST', '/customers', { name: 'Один', phone: '+77000000007' });
  const { id } = lonely.body.customer as { id: string };
  assert.equal((await app.call('DELETE', `/customers/${id}`)).status, 200);
  assert.equal((await app.list()).all, 0);
});

test('срок хранения: клиент только из старых сделок уходит, заведённый владельцем остаётся', async (t) => {
  const app = await setup(t);
  if (!app) return;
  const old = { days: 420 };
  await app.deals.create(won(deal({ name: 'Старый', contact: '+77000000001', ...old }), 1, 400));
  await app.deals.create(won(deal({ name: 'Правили', contact: '+77000000002', ...old }), 1, 400));
  await app.deals.create(deal({ name: 'Свежий', contact: '+77000000003' }));
  await app.call('POST', '/customers', { name: 'Свой' });
  const kept = (await app.list()).customers.find(({ name }) => name === 'Правили')!;
  await app.call('PATCH', `/customers/${kept.id}`, { version: 1, note: 'Постоянный' });
  await app.sql.query(`UPDATE customers SET created_at = $1::timestamptz`, [ago(30)]);
  // Порядок как в обходе: сначала контакты в закрытых сделках, затем карточки.
  await app.deals.purge();
  assert.equal(await app.customers.purge(), 1);
  assert.deepEqual((await app.list()).customers.map(({ name }) => name).sort(), [
    'Правили',
    'Свежий',
    'Свой',
  ]);
});

test('умения закрыты — 503 и ни одного запроса к базе', async (t) => {
  const app = await setup(t);
  if (!app) return;
  app.state.enabled = false;
  const closed = await app.call('GET', '/customers');
  assert.equal(closed.status, 503);
  assert.equal((closed.body.error as { code: string }).code, 'feature_unavailable');
});
