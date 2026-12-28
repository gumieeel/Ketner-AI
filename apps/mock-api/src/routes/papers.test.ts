import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { acceptsPaperBody } from '../app.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { DealStore } from '../skills/deal-store.js';
import { LedgerStore } from '../skills/ledger-store.js';
import { PAPERS_PER_DAY, PaperCommands } from '../skills/paper-commands.js';
import { PaperStore } from '../skills/paper-store.js';
import { openTestSql } from '../testing/sql.js';
import { createPapersRouter } from './papers.js';

/** Документы в кабинете по HTTP: загрузка, сверка, расход, чужой аккаунт. База настоящая, модели нет. */

const NOW = Date.UTC(2027, 0, 13, 12);
const TODAY = '2027-01-13';
const jpeg = (name: string) =>
  `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(name)]).toString('base64')}`;
const FIELDS = {
  kind: 'invoice',
  counterparty: 'ТОО «Пример»',
  number: '118',
  docDate: '2027-01-12',
  dueOn: '2027-01-20',
  amount: 9_000,
  currency: 'KZT',
  category: 'goods',
};
type View = typeof FIELDS & {
  id: string;
  unsure: string[];
  recorded: boolean;
  dismissed: boolean;
  twin: boolean;
};

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new PaperStore(sql.runner, () => NOW);
  const ledger = new LedgerStore(sql.runner, () => NOW);
  const deals = new DealStore(sql.runner, () => NOW);
  const state = { open: true, answer: {} as object, asked: [] as GatewayRequest[] };
  const papers = new PaperCommands({
    enabledFor: () => state.open,
    store: () => store,
    ledger: () => ledger,
    deals: () => deals,
    gateway: {
      async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
        state.asked.push(request);
        const answer = {
          kind: 'invoice',
          from: 'Example',
          number: '118',
          date: '2027-01-12',
          due: '2027-01-20',
          total: 8450,
          currency: null,
          items: [],
          all_items: false,
          discount: null,
          added: null,
          category: 'goods',
          unsure: ['amount'],
          ...state.answer,
        };
        callbacks.onDelta(JSON.stringify(answer));
        callbacks.onDone({ costUsd: 0.0002, creditsUsd: 0 } as never);
      },
    },
    callerOf: (userId) => ({ userId, planId: 'free', credits: null, tasksPerDay: 100 }) as never,
    now: () => NOW,
  });
  const app = express();
  app.use(express.json({ limit: '6mb' }));
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createPapersRouter({
      papers,
      store: () => store,
      deals: () => deals,
      today: async () => TODAY,
      now: () => NOW,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const call = async (user: string | null, method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await response.json()) as {
      paper: View;
      papers: View[];
      currency: string;
      error?: { code: string };
    };
    return { status: response.status, code: json.error?.code, ...json };
  };
  const spent = async (user: string) =>
    (await ledger.list(user, { from: '2027-01-01', to: TODAY })).map(
      ({ amount, category, occurredOn, source }) => ({ amount, category, occurredOn, source }),
    );
  return { state, call, spent };
}

test('загрузить, сверить, записать расход: один раз и с полями владельца', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const up = await h.call('u-a', 'POST', '/papers', { images: [jpeg('1'), jpeg('2')] });
  assert.equal(up.status, 201);
  assert.deepEqual([up.paper.amount, up.paper.currency], [8450, 'KZT']);
  assert.deepEqual(up.paper.unsure, ['amount']);
  assert.equal(h.state.asked[0]!.task!.images!.length, 2);
  assert.match(h.state.asked[0]!.messages[0]!.content, /2 pictures are the pages of one paper/);

  const again = await h.call('u-a', 'POST', '/papers', { images: [jpeg('1'), jpeg('2')] });
  assert.equal(again.paper.id, up.paper.id);
  assert.equal(h.state.asked.length, 1, 'тот же документ второй раз не читаем');

  const path = `/papers/${up.paper.id}`;
  const filled = await h.call('u-a', 'PATCH', path, { fields: FIELDS });
  assert.equal(filled.status, 200);
  assert.deepEqual([filled.paper.amount, filled.paper.unsure], [9_000, []]);

  for (let i = 0; i < 2; i += 1) {
    const spent = await h.call('u-a', 'POST', `${path}/expense`, {});
    assert.deepEqual([spent.status, spent.paper.recorded], [200, true]);
  }
  assert.deepEqual(await h.spent('u-a'), [
    { amount: 9_000, category: 'goods', occurredOn: TODAY, source: 'document' },
  ]);
  for (const change of [{ fields: FIELDS }, { dismissed: true }]) {
    assert.equal((await h.call('u-a', 'PATCH', path, change)).code, 'already_recorded');
  }

  const second = await h.call('u-a', 'POST', '/papers', { text: 'Счёт № 118', cut: false });
  await h.call('u-a', 'PATCH', `/papers/${second.paper.id}`, { fields: FIELDS });
  const { papers } = await h.call('u-a', 'GET', '/papers');
  assert.equal(papers.length, 2);
  const twin = await h.call('u-a', 'PATCH', `/papers/${second.paper.id}`, { fields: FIELDS });
  assert.equal(twin.paper.twin, true);
  const gone = await h.call('u-a', 'PATCH', `/papers/${second.paper.id}`, { dismissed: true });
  assert.equal(gone.paper.dismissed, true);
  assert.equal((await h.call('u-a', 'GET', '/papers')).papers.length, 1);
});

test('чужой документ не виден и не меняется; без входа и без доступа — отказ', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const { paper } = await h.call('u-a', 'POST', '/papers', { images: [jpeg('1')] });
  const path = `/papers/${paper.id}`;
  assert.deepEqual((await h.call('u-b', 'GET', '/papers')).papers, []);
  assert.equal((await h.call('u-b', 'PATCH', path, { fields: FIELDS })).status, 404);
  assert.equal((await h.call('u-b', 'PATCH', path, { dismissed: true })).status, 404);
  assert.equal((await h.call('u-b', 'POST', `${path}/expense`, {})).status, 404);
  assert.deepEqual([await h.spent('u-a'), await h.spent('u-b')], [[], []]);
  assert.equal((await h.call('u-a', 'GET', '/papers')).papers[0]!.amount, 8450);

  assert.equal((await h.call(null, 'GET', '/papers')).status, 401);
  h.state.open = false;
  assert.equal((await h.call('u-a', 'GET', '/papers')).code, 'feature_unavailable');
});

test('не картинка, лишние страницы, плохие поля — отказ до модели; предел в сутки', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const png = `data:image/png;base64,${Buffer.from('png').toString('base64')}`;
  for (const body of [
    {},
    { images: [] },
    { images: [png] },
    { images: ['https://evil.example/a.jpg'] },
    { images: Array.from({ length: 6 }, (_, at) => jpeg(String(at))) },
    { text: 'x'.repeat(20_001), cut: true },
    { images: [jpeg('1')], userId: 'u-b' },
  ]) {
    assert.equal((await h.call('u-a', 'POST', '/papers', body)).status, 400);
  }
  assert.equal(h.state.asked.length, 0);

  h.state.answer = { total: null };
  const { paper } = await h.call('u-a', 'POST', '/papers', { images: [jpeg('без суммы')] });
  const path = `/papers/${paper.id}`;
  assert.equal((await h.call('u-a', 'POST', `${path}/expense`, {})).code, 'no_amount');
  for (const change of [{ amount: -5 }, { docDate: '2027-02-01' }, { dueOn: '0227-01-01' }]) {
    const { status } = await h.call('u-a', 'PATCH', path, { fields: { ...FIELDS, ...change } });
    assert.equal(status, 400, JSON.stringify(change));
  }
  h.state.answer = { kind: 'none' };
  const cat = await h.call('u-a', 'POST', '/papers', { images: [jpeg('кот')] });
  assert.deepEqual([cat.status, cat.code], [422, 'not_a_paper']);

  let last = cat;
  // Две загрузки уже были; следующая сверх предела до модели не доходит.
  for (let at = 0; at < PAPERS_PER_DAY - 1; at += 1) {
    last = await h.call('u-a', 'POST', '/papers', { text: `Лист ${at}`, cut: false });
  }
  assert.deepEqual([last.status, last.code], [429, 'papers_limit']);
  assert.equal(h.state.asked.length, PAPERS_PER_DAY);
});

test('большое тело — только у загрузки документа', () => {
  assert.equal(acceptsPaperBody('POST', '/api/papers'), true);
  assert.equal(acceptsPaperBody('POST', '/api/papers/bd1/expense'), false);
  assert.equal(acceptsPaperBody('PATCH', '/api/papers'), false);
});
