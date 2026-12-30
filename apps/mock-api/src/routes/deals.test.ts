import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { ScenarioStore } from '../scenarios/store.js';
import { CustomerErase, ERASED_TITLE } from '../skills/customer-erase.js';
import { DealStore } from '../skills/deal-store.js';
import { moved, newDeal, ownerEdited, type Deal } from '../skills/deals.js';
import { SalesSummary } from '../skills/sales-totals.js';
import { openTestSql } from '../testing/sql.js';
import { DEAL_EDITS_PER_MINUTE, createDealsRouter } from './deals.js';

/** «Продажи» по HTTP: доска, правка, своя сделка, чужой аккаунт. База настоящая. */

const NOW = Date.UTC(2027, 0, 13, 12);
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

const deal = (change: Partial<Deal> = {}): Deal => ({
  ...newDeal(
    'u-a',
    {
      at: ago(48),
      agentId: 'sol-a',
      conversationId: null,
      sourceKey: null,
      source: 'telegram',
      title: 'Ремонт ванной',
      name: 'Марат',
      contact: null,
    },
    'talking',
  ),
  ...change,
});

type View = Record<string, unknown> & { id: string; version: number };

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const letter of ['a', 'b']) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
      [`sol-${letter}`, `u-${letter}`],
    );
  }
  const store = new DealStore(sql.runner, () => NOW);
  const state = { enabled: true, store: true, crm: [] as unknown[], erase: true };
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createDealsRouter({
      enabledFor: () => state.enabled,
      store: () => (state.store ? store : null),
      solutions: () => ({
        getSolution: async (userId, id) =>
          (id === `sol-${userId.slice(2)}` ? { id } : null) as never,
      }),
      crm: {
        view: async (userId) => ({
          crm: 'amocrm',
          account: `${userId}.amocrm.ru`,
          enabled: state.crm.length > 0,
          problem: null,
        }),
        stages: async () => ({ ok: false, code: 'unavailable' }),
        save: async (userId, choice) => {
          if (choice.enabled && choice.pipelineId === 9) return { ok: false, code: 'template_on' };
          state.crm.push([userId, choice]);
          return { ok: true };
        },
      },
      totals: new SalesSummary({
        enabledFor: () => state.enabled,
        store: () => store,
        timeZoneOf: async () => 'Asia/Almaty',
        link: () => [],
        now: () => NOW,
      }),
      erase: () =>
        state.erase
          ? new CustomerErase({
              sql: sql.runner,
              dropConversation: async () => undefined,
              now: () => NOW,
            })
          : null,
      now: () => NOW,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    user: string | null = 'u-a',
  ) => {
    const response = await fetch(`http://127.0.0.1:${port}/deals${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await response.json()) as {
      deal: View;
      deals: View[];
      error?: { code: string };
      [key: string]: unknown;
    };
    return { status: response.status, code: json.error?.code, json };
  };
  return { q: sql.runner.query, runner: sql.runner, store, state, call };
}

test('вход, выключатель, включение и валюта', async (t) => {
  const h = await setup(t);
  if (!h) return;
  assert.equal((await h.call('GET', '', undefined, null)).status, 401);
  h.state.enabled = false;
  assert.deepEqual(
    [(await h.call('GET', '')).status, (await h.call('GET', '')).code],
    [503, 'feature_unavailable'],
  );
  h.state.enabled = true;
  h.state.store = false;
  assert.equal((await h.call('GET', '')).code, 'deals_unavailable');
  h.state.store = true;
  const first = (await h.call('GET', '')).json;
  assert.deepEqual([first.enabled, first.currency, first.ready], [false, 'KZT', false]);
  assert.equal(first.digest, true, 'утренний список — сразу');
  for (const body of [
    {},
    { enabled: 'yes' },
    { currency: 'XXX' },
    { digest: 1 },
    { enabled: true, more: 1 },
  ]) {
    assert.equal((await h.call('PUT', '/settings', body)).status, 400, JSON.stringify(body));
  }
  await h.call('PUT', '/settings', { currency: 'RUB' });
  const on = (await h.call('PUT', '/settings', { enabled: true })).json;
  assert.deepEqual([on.enabled, on.currency], [true, 'RUB'], 'валюта от включения не меняется');
  const quiet = (await h.call('PUT', '/settings', { digest: false })).json;
  assert.deepEqual([quiet.enabled, quiet.digest, quiet.currency], [true, false, 'RUB']);
  const off = (await h.call('PUT', '/settings', { enabled: false })).json;
  assert.deepEqual([off.enabled, off.currency], [false, 'RUB']);
  assert.equal((await h.call('GET', '', undefined, 'u-b')).json.enabled, false);
});

test('доска: своё, без «не сделок» и давно закрытых; суммы по этапам и валютам', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const at = ago(1);
  const old = moved(deal(), 'lost', 'owner', ago(31 * 24), 'price');
  const saved = [
    deal({ amount: 450_000, currency: 'KZT' }),
    deal({ amount: 50_000.5, currency: 'KZT', stageAt: ago(2) }),
    deal({ amount: 100, currency: 'USD' }),
    deal(),
    moved(deal({ amount: 7_000, currency: 'KZT' }), 'won', 'owner', at),
    moved(deal(), 'lost', 'owner', at, 'not_a_deal'),
    old,
    deal({ userId: 'u-b', agentId: 'sol-b' }),
  ];
  for (const one of saved) assert.ok(await h.store.create(one));
  const { json } = await h.call('GET', '');
  assert.equal(json.deals.length, 5);
  assert.deepEqual([json.deals[0]!.id, json.deals[4]!.stage], [saved[1]!.id, 'won']);
  assert.deepEqual(json.totals, [
    { stage: 'talking', currency: 'KZT', count: 2, amount: 500_000.5 },
    { stage: 'talking', currency: 'USD', count: 1, amount: 100 },
    { stage: 'talking', currency: null, count: 1, amount: 0 },
    { stage: 'won', currency: 'KZT', count: 1, amount: 7_000 },
  ]);
  for (const key of ['userId', 'contactKey', 'readUntil', 'ownerFields', 'sourceKey', 'crmRef']) {
    assert.ok(!(key in json.deals[0]!), key);
  }
});

test('правка владельца: поля закреплены, этап в обе стороны, устаревшая версия не проходит', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const one = moved(deal(), 'offered', 'ai', ago(5));
  await h.store.create(one);
  await h.store.log(one, { from: 'talking' });
  const opened = (await h.call('GET', `/${one.id}`)).json;
  assert.deepEqual(opened.history, [
    { stage: 'talking', at: ago(48), ai: false },
    { stage: 'offered', at: ago(5), ai: true },
  ]);
  const edit = (body: unknown, user = 'u-a') => h.call('PATCH', `/${one.id}`, body, user);
  assert.equal((await edit({ version: 1, title: 'x' }, 'u-b')).status, 404);
  assert.equal((await h.call('GET', `/${one.id}`, undefined, 'u-b')).status, 404);
  for (const body of [
    { title: 'без версии' },
    { version: 1, title: ' ' },
    { version: 1, amount: -5 },
    { version: 1, nextStepOn: '2027-02-30' },
    { version: 1, stage: 'paid' },
    { version: 1, stage: 'won', lostReason: 'price' },
    { version: 1, userId: 'u-b' },
  ]) {
    assert.equal((await edit(body)).status, 400, JSON.stringify(body));
  }
  const back = await edit({
    version: 1,
    stage: 'talking',
    amount: 400_000,
    customerContact: '+7 701 000-00-00',
    nextStep: 'Замер',
    nextStepOn: '2027-01-15',
  });
  assert.equal(back.status, 200);
  assert.deepEqual(
    [back.json.deal.stage, back.json.deal.stageBy, back.json.deal.currency, back.json.deal.version],
    ['talking', 'owner', 'KZT', 2],
  );
  const stored = (await h.store.get('u-a', one.id))!;
  assert.deepEqual(stored.ownerFields, ['customer', 'amount', 'next_step']);
  assert.equal(stored.contactKey, '77010000000');
  assert.deepEqual(Object.keys(stored.reached), ['talking'], '«Предложили» было ошибкой');
  assert.equal((await edit({ version: 1, title: 'поздно' })).code, 'deal_changed');
  const cleared = await edit({ version: 2, nextStep: null, amount: null, customerName: null });
  assert.deepEqual(
    [cleared.json.deal.nextStepOn, cleared.json.deal.currency, cleared.json.deal.customerName],
    [null, null, null],
  );
});

test('закрыть и вернуть; рядом с новой сделкой того же разговора — нельзя', async (t) => {
  const h = await setup(t);
  if (!h) return;
  await h.q(
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
     VALUES ('c-1', 'sol-a', 'u-a', 'tg:1')`,
  );
  const one = deal({ conversationId: 'c-1' });
  await h.store.create(one);
  const edit = (body: unknown) => h.call('PATCH', `/${one.id}`, body);
  const lost = (await edit({ version: 1, stage: 'lost' })).json.deal;
  assert.deepEqual([lost.stage, lost.lostReason], ['lost', 'other']);
  assert.equal(
    (await edit({ version: 2, stage: 'lost', lostReason: 'price' })).json.deal.lostReason,
    'price',
  );
  const open = (await edit({ version: 3, stage: 'agreed' })).json.deal;
  assert.deepEqual([open.stage, open.lostReason], ['agreed', null]);
  await edit({ version: 4, stage: 'won' });
  await h.store.create(deal({ conversationId: 'c-1' }));
  assert.equal((await edit({ version: 5, stage: 'talking' })).code, 'chat_has_deal');
  // Новая появилась между проверкой и записью — сервер не падает.
  const won = (await h.store.get('u-a', one.id))!;
  assert.equal(await h.store.save(ownerEdited(won, { stage: 'new' }, ago(0), 'KZT')), false);
});

test('своя сделка; строки о сделках не засоряют журнал сценариев; предел правок', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const input = { title: 'Кухня на заказ', customerName: 'Айгерим', amount: 900_000 };
  const made = await h.call('POST', '', { ...input, stage: 'offered', agentId: 'sol-a' });
  assert.equal(made.status, 201);
  const { deal: view } = made.json;
  assert.deepEqual(
    [view.source, view.stage, view.stageBy, view.amount, view.currency],
    ['manual', 'offered', 'owner', 900_000, 'KZT'],
  );
  assert.equal((await h.call('POST', '', { ...input, agentId: 'sol-b' })).status, 400);
  assert.equal((await h.call('POST', '', { ...input, stage: 'won' })).status, 400);
  assert.equal((await h.call('POST', '', { amount: 5 })).status, 400);
  await h.store.log((await h.store.get('u-a', view.id))!, { from: null });
  const journal = new ScenarioStore(h.runner, () => NOW);
  assert.deepEqual(await journal.journal('u-a', { limit: 10 }), []);
  let last = 0;
  for (let at = 0; at < DEAL_EDITS_PER_MINUTE; at += 1) {
    last = (await h.call('POST', '', {})).status;
  }
  assert.equal(last, 429);
});

test('CRM: маршрут не путается со сделкой, лишние поля и отказ — словами', async (t) => {
  const h = await setup(t);
  if (!h) return;
  assert.equal((await h.call('GET', '/crm')).json.account, 'u-a.amocrm.ru');
  const stages = { new: '1', talking: '2', offered: '3', agreed: '4' };
  for (const body of [
    {},
    { enabled: true },
    { enabled: false, pipelineId: 1 },
    { enabled: true, pipelineId: 1, stages: { ...stages, won: '142' } },
  ]) {
    assert.equal((await h.call('PUT', '/crm', body)).status, 400, JSON.stringify(body));
  }
  const refused = await h.call('PUT', '/crm', { enabled: true, pipelineId: 9, stages });
  assert.deepEqual([refused.status, refused.code], [409, 'crm_template_on']);
  const failed = await h.call('GET', '/crm/stages');
  assert.deepEqual([failed.status, failed.code], [502, 'crm_unavailable']);
  const saved = await h.call('PUT', '/crm', { enabled: true, pipelineId: 1, stages });
  assert.equal(saved.json.enabled, true);
  assert.deepEqual(h.state.crm, [['u-a', { enabled: true, pipelineId: 1, stages }]]);
});

test('стереть клиента: только свой, после входа; сделка остаётся без имени', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const mine = deal();
  await h.store.create(mine);
  const path = `/${mine.id}/customer`;
  assert.equal((await h.call('DELETE', path, undefined, null)).status, 401);
  assert.equal((await h.call('DELETE', path, undefined, 'u-b')).status, 404);
  assert.equal((await h.store.get('u-a', mine.id))!.customerName, 'Марат');
  h.state.erase = false;
  assert.equal((await h.call('DELETE', path)).status, 503);
  h.state.erase = true;
  const { status, json } = await h.call('DELETE', path);
  assert.deepEqual([status, json], [200, { deals: 1, documents: 0, conversations: 0 }]);
  const after = (await h.call('GET', `/${mine.id}`)).json.deal;
  assert.deepEqual([after.title, after.customerName, after.stage], [ERASED_TITLE, null, 'lost']);
});

test('итоги: свои сделки за период, вход и выключатель', async (t) => {
  const h = await setup(t);
  if (!h) return;
  await h.store.create(deal());
  await h.store.create(deal({ id: `dl${'b'.repeat(24)}`, userId: 'u-b' }));
  const { status, json } = await h.call('GET', '/totals');
  assert.equal(status, 200);
  assert.deepEqual([json.from, json.to, json.leads], ['2027-01-07', '2027-01-13', 1]);
  assert.equal((await h.call('GET', '/totals?period=last_month')).json.leads, 0);
  for (const period of ['', 'вечность', '2027-02', 'week&period=month']) {
    assert.equal((await h.call('GET', `/totals?period=${period}`)).status, 400, period);
  }
  assert.equal((await h.call('GET', '/totals', undefined, null)).status, 401);
  h.state.enabled = false;
  assert.equal((await h.call('GET', '/totals')).status, 503);
});
