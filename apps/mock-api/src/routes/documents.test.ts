import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { CustomerErase } from '../skills/customer-erase.js';
import { DealStore } from '../skills/deal-store.js';
import { newDeal } from '../skills/deals.js';
import { OfferCommands } from '../skills/offer-commands.js';
import {
  OutgoingStore,
  type OutgoingContent,
  type OutgoingKind,
} from '../skills/outgoing-store.js';
import { openTestSql } from '../testing/sql.js';
import { createDocumentsRouter } from './documents.js';

/** Исходящие документы в кабинете по HTTP: правка, «Готово», ссылка, чужой аккаунт. Модель не нужна. */

const NOW = Date.UTC(2027, 0, 13, 12);
const TODAY = '2027-01-13';
const LINE = { title: 'Окно', qty: 3, unit: 'шт', price: 45_000 as number | null, discount: 0 };
interface View {
  id: string;
  number: string;
  customer: string | null;
  ready: boolean;
  amount: number | null;
  dueOn: string | null;
  link: string | null;
  fields: Array<{ key: string; name: string; value: string }>;
}

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new OutgoingStore(sql.runner, 'test-key', () => NOW);
  const deals = new DealStore(sql.runner, () => NOW);
  const state = { open: true };
  const url = (path: string) => `https://ketner.test${path}`;
  const offers = new OfferCommands({
    enabledFor: () => state.open,
    store: () => store,
    deals: () => deals,
    factsOf: async () => assert.fail('модель не нужна'),
    gateway: { stream: async () => assert.fail('модель не нужна') },
    callerOf: () => null,
    url,
    now: () => NOW,
  });
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createDocumentsRouter({
      offers,
      store: () => store,
      today: async () => TODAY,
      url,
      erase: () =>
        new CustomerErase({
          sql: sql.runner,
          dropConversation: async () => undefined,
          now: () => NOW,
        }),
      now: () => NOW,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const raw = (user: string | null, method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/documents${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const call = async (...args: Parameters<typeof raw>) => {
    const response = await raw(...args);
    const json = (await response.json()) as {
      document: View;
      documents: View[];
      error: { code: string };
    };
    return { status: response.status, json };
  };
  const add = (
    kind: OutgoingKind,
    change: Partial<OutgoingContent> & { dealId?: string } = {},
    user = 'u-a',
  ) =>
    store.add(user, {
      kind,
      dealId: null,
      sourceKey: null,
      customer: 'Марат',
      lines: [LINE],
      body: '{{lines}}',
      amount: 135_000,
      currency: 'KZT',
      words: ['Сделай'],
      ...change,
    });
  return { store, deals, state, raw, call, add };
}
const edit = (change: object = {}) => ({ customer: 'Марат', lines: [LINE], fields: {}, ...change });

test('правка без модели, «Готово», ссылка и файл; сделка двигается', async (t) => {
  const h = await setup(t);
  if (!h) return;
  await h.deals.saveSettings('u-a', { enabled: true });
  const deal = newDeal(
    'u-a',
    {
      at: new Date(NOW).toISOString(),
      agentId: null,
      conversationId: null,
      sourceKey: null,
      source: 'manual',
      title: 'Окна',
      name: 'Марат',
      contact: null,
    },
    'talking',
    'owner',
  );
  await h.deals.create(deal);
  const { id } = await h.add('invoice', { dealId: deal.id });
  const at = (path = '') => `/${id}${path}`;

  const lines = [
    { ...LINE, qty: 2, discount: 10 },
    { title: ' Монтаж\n окон ', qty: 1, unit: null, price: null, discount: 0 },
  ];
  const noPrice = await h.call('u-a', 'PATCH', at(), edit({ lines }));
  assert.equal(noPrice.json.document.amount, null);
  assert.equal((await h.call('u-a', 'POST', at('/approve'))).json.error.code, 'no_business');
  await h.store.saveBusiness('u-a', { name: 'Окна Плюс', details: 'KZ12' });
  assert.equal((await h.call('u-a', 'POST', at('/approve'))).json.error.code, 'not_filled');
  lines[1]!.price = 20_000.004;
  const priced = await h.call('u-a', 'PATCH', at(), edit({ lines, customer: 'Марат Ж.' }));
  assert.equal(priced.json.document.amount, 101_000);
  assert.equal((await h.store.get('u-a', id))!.lines[1]!.title, 'Монтаж окон');

  const ready = await h.call('u-a', 'POST', at('/approve'));
  const { document } = ready.json;
  assert.deepEqual([document.ready, document.dueOn], [true, '2027-01-18']);
  assert.match(document.link!, /^https:\/\/ketner\.test\/d\/[\w-]{43}$/);
  const moved = (await h.deals.get('u-a', deal.id))!;
  assert.deepEqual([moved.stage, moved.amount], ['agreed', 101_000]);
  const again = await h.call('u-a', 'POST', at('/approve'));
  assert.equal(again.json.document.link, document.link, 'второе нажатие ссылку не меняет');

  assert.equal((await h.call('u-a', 'DELETE', at('/link'))).json.document.link, null);
  const other = (await h.call('u-a', 'POST', at('/link'))).json.document.link;
  assert.ok(other && other !== document.link);
  const file = await h.raw('u-a', 'GET', at('/pdf'));
  assert.equal(file.headers.get('content-type'), 'application/pdf');
  assert.match(file.headers.get('content-disposition')!, /filename="Schet-1\.pdf"/);
  assert.equal(
    Buffer.from(await file.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    '%PDF-',
  );

  assert.equal((await h.call('u-a', 'DELETE', at())).status, 409, 'готовый не убрать');
  const back = await h.call('u-a', 'PATCH', at(), edit());
  assert.deepEqual([back.json.document.ready, back.json.document.link], [false, null]);
  assert.equal((await h.call('u-a', 'POST', at('/link'))).status, 404, 'у черновика ссылки нет');
  assert.equal((await h.call('u-a', 'DELETE', at())).status, 200);
  assert.deepEqual((await h.call('u-a', 'GET', '')).json.documents, []);
  assert.equal((await h.call('u-a', 'POST', at('/approve'))).status, 404);
});

test('поля шаблона: спрашиваем только незаполненные кодом; лишнее не сохраняется', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const body = '{{номер}} {{клиент}} {{Адрес объекта}}';
  const { id } = await h.add('contract', {
    own: true,
    body,
    lines: [],
    amount: null,
    customer: null,
  });
  const { documents } = (await h.call('u-a', 'GET', '')).json;
  assert.deepEqual(documents[0]!.fields, [
    { key: 'адрес объекта', name: 'Адрес объекта', value: '' },
  ]);
  await h.store.saveBusiness('u-a', { name: 'Окна Плюс', details: '' });
  assert.equal((await h.call('u-a', 'POST', `/${id}/approve`)).json.error.code, 'not_filled');
  const fields = { 'адрес объекта': 'Абая 1', номер: '999', чужое: 'x' };
  await h.call('u-a', 'PATCH', `/${id}`, edit({ lines: [], fields }));
  const saved = (await h.store.get('u-a', id))!;
  assert.deepEqual(saved.fields, { 'адрес объекта': 'Абая 1' });
  assert.equal((await h.call('u-a', 'POST', `/${id}/approve`)).status, 200);
});

test('стереть клиента: чужой документ — 404; документ сделки стирает клиента и в ней', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const deal = newDeal(
    'u-a',
    {
      at: new Date(NOW).toISOString(),
      agentId: null,
      conversationId: null,
      sourceKey: null,
      source: 'manual',
      title: 'Окна',
      name: 'Марат',
      contact: null,
    },
    'talking',
    'owner',
  );
  await h.deals.create(deal);
  await h.add('offer');
  await h.add('invoice', { dealId: deal.id });
  const [first, second] = await h.store.list('u-a');
  const loose = [first!, second!].find(({ dealId }) => dealId === null)!;
  const linked = [first!, second!].find(({ dealId }) => dealId !== null)!;
  assert.equal((await h.call('u-b', 'DELETE', `/${loose.id}/customer`)).status, 404);
  assert.equal((await h.store.list('u-a')).length, 2);
  assert.equal((await h.call('u-a', 'DELETE', `/${loose.id}/customer`)).status, 200);
  assert.equal((await h.deals.get('u-a', deal.id))!.customerName, 'Марат');
  assert.equal((await h.call('u-a', 'DELETE', `/${linked.id}/customer`)).status, 200);
  assert.equal((await h.deals.get('u-a', deal.id))!.customerName, null);
  assert.deepEqual(await h.store.list('u-a'), []);
});

test('чужое, закрытое и неверное', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const { id } = await h.add('offer');
  assert.deepEqual((await h.call('u-b', 'GET', '')).json.documents, []);
  for (const [method, path, body] of [
    ['PATCH', '', edit()],
    ['DELETE', ''],
    ['POST', '/approve'],
    ['POST', '/link'],
    ['DELETE', '/link'],
    ['GET', '/pdf'],
  ] as const) {
    assert.equal((await h.call('u-b', method, `/${id}${path}`, body)).status, 404, method + path);
  }
  for (const bad of [
    edit({ lines: [] }),
    edit({ lines: [{ ...LINE, price: -5 }] }),
    edit({ lines: [{ ...LINE, qty: 0.0001 }] }),
    edit({ lines: [{ ...LINE, discount: 101 }] }),
    edit({ amount: 1 }),
  ]) {
    assert.equal((await h.call('u-a', 'PATCH', `/${id}`, bad)).status, 400);
  }
  assert.equal((await h.store.get('u-a', id))!.amount, 135_000);
  assert.equal((await h.call(null, 'GET', '')).status, 401);
  h.state.open = false;
  assert.equal((await h.call('u-a', 'GET', '')).status, 503);
});
