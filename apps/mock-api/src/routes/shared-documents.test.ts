import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { classifyPath } from '../seo/pages.js';
import { OutgoingStore, type Outgoing } from '../skills/outgoing-store.js';
import { openTestSql } from '../testing/sql.js';
import {
  DOCUMENT_FILES_PER_MINUTE,
  DOCUMENT_VIEWS_PER_MINUTE,
  createSharedDocumentsRouter,
} from './shared-documents.js';

/** КП по ссылке клиента: без входа, один 404 на всё, просмотр отмечается один раз. */

const NOW = Date.UTC(2027, 0, 13, 12);

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const store = new OutgoingStore(sql.runner, 'test-key', () => NOW);
  const state = { open: true, now: NOW, broken: false, seen: [] as string[] };
  const app = express();
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    '/api',
    createSharedDocumentsRouter({
      store: () => store,
      enabledFor: () => state.open,
      onViewed: async (offer: Outgoing) => {
        if (state.broken) throw new Error('telegram');
        state.seen.push(offer.id);
      },
      now: () => state.now,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/d`;
  const get = (path: string, user?: string) =>
    fetch(`${base}/${path}`, { headers: user ? { 'x-user': user } : {} });
  const offer = async () => {
    const lines = [{ title: 'Окно', qty: 3, unit: 'шт', price: 45_000, discount: 10 }];
    const { id } = await store.add('u-a', {
      kind: 'offer',
      dealId: null,
      sourceKey: null,
      customer: 'Марат',
      lines,
      body: 'Здравствуйте, Марат!\n\n{{lines}}',
      amount: 121_500,
      currency: 'KZT',
      words: ['Сделай КП для Марата, наценка 40%'],
    });
    await store.approve('u-a', id, { day: '2027-01-13', dueOn: '2027-01-27' });
    return (await store.openLink('u-a', id))!;
  };
  await store.saveBusiness('u-a', { name: 'Окна Плюс', details: '+7 700 000-00-00' });
  return { store, state, get, offer };
}

test('документ и PDF по ссылке; служебного в ответе нет; просмотр — один раз', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const offer = await h.offer();
  assert.equal((await h.get(offer.link!, 'u-a')).status, 200);
  assert.deepEqual(h.state.seen, [], 'свой просмотр не считается');

  const response = await h.get(offer.link!);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.match(response.headers.get('x-robots-tag')!, /noindex/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.deepEqual(await response.json(), {
    business: { name: 'Окна Плюс', details: '+7 700 000-00-00' },
    title: 'Коммерческое предложение № 1 от 13 января 2027 г.',
    customer: 'Марат',
    before: 'Здравствуйте, Марат!',
    after: '',
    lines: [{ title: 'Окно', qty: 3, unit: 'шт', price: 45_000, discount: 10, total: 121_500 }],
    total: 121_500,
    currency: 'KZT',
    footer: 'Предложение действует до 27 января 2027 г.',
    own: false,
  });
  await h.get(offer.link!);
  // Отметка — после ответа клиенту: ждём её, а потом ещё немного — второй быть не должно.
  for (let left = 200; h.state.seen.length === 0 && left > 0; left -= 1) await pause(10);
  await pause(50);
  assert.deepEqual(h.state.seen, [offer.id]);

  const file = await h.get(`${offer.link}/pdf`);
  assert.equal(file.headers.get('content-type'), 'application/pdf');
  assert.match(file.headers.get('content-disposition')!, /filename="KP-1\.pdf"/);
  assert.equal(
    Buffer.from(await file.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    '%PDF-',
  );
});

test('отозвано, правится, выключено, выдумано — один и тот же 404', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const offer = await h.offer();
  const gone = async (secret: string) => {
    for (const path of [secret, `${secret}/pdf`]) {
      const response = await h.get(path);
      assert.equal(response.status, 404);
      const { error } = (await response.json()) as { error: { code: string; message: string } };
      assert.deepEqual([error.code, error.message], ['not_found', 'Ссылка больше не открывается.']);
    }
  };
  h.state.open = false;
  await gone(offer.link!);
  h.state.open = true;
  await gone('a'.repeat(43));
  await gone(offer.id);
  await h.store.closeLink('u-a', offer.id);
  await gone(offer.link!);
  const next = (await h.store.openLink('u-a', offer.id))!;
  await h.store.cancel('u-a', offer.id);
  await gone(next.link!);
});

test('сбой уведомления клиенту не мешает; частые запросы — 429', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const offer = await h.offer();
  h.state.broken = true;
  const statuses = async (path: string, count: number) => {
    const list: number[] = [];
    for (let at = 0; at < count; at += 1) list.push((await h.get(path)).status);
    return list;
  };
  const views = await statuses(offer.link!, DOCUMENT_VIEWS_PER_MINUTE + 1);
  assert.deepEqual([views[0], views.at(-2), views.at(-1)], [200, 200, 429]);
  const files = await statuses(`${offer.link}/pdf`, DOCUMENT_FILES_PER_MINUTE + 1);
  assert.deepEqual([files.at(-2), files.at(-1)], [200, 429]);
  h.state.now += 60_001;
  assert.equal((await h.get(offer.link!)).status, 200);
});

test('адреса умений и документа открываются, но не для поиска', () => {
  for (const path of [`/d/${'a'.repeat(43)}`, '/sales', '/money', '/scenarios/new']) {
    assert.equal(classifyPath(path), 'private', path);
  }
  assert.equal(classifyPath('/data-deletion'), 'public');
});
