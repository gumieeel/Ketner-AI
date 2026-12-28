import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { acceptsMaterialBody } from '../app.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { filesHoldoutLocked, filesScore, loadFilesSet } from '../scripts/eval-files.js';
import { BusinessFileStore } from '../skills/file-store.js';
import { openTestSql } from '../testing/sql.js';
import { FILE_EDITS_PER_MINUTE, createBusinessFilesRouter } from './business-files.js';

const upload = (text: string) => ({
  name: 'Регламент.docx',
  format: 'docx',
  sizeBytes: 100,
  sections: [{ label: 'часть 1', text }],
});

test('документы бизнеса по HTTP: загрузка, повтор, чужое, закрытый аккаунт, предел', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  await runMigrations(sql.db, MIGRATIONS);
  const store = new BusinessFileStore(sql.runner);
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((request, _response, next) => {
    const id = request.get('x-user');
    if (id) Object.assign(request, { user: { id } });
    next();
  });
  app.use(
    createBusinessFilesRouter({
      enabledFor: (userId) => userId !== 'u-closed',
      store: () => store,
      now: () => 0,
    }),
  );
  const server = app.listen(0);
  t.after(async () => {
    server.close();
    await sql.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/business-files`;
  const call = async (user: string, method: string, path = '', body?: unknown) => {
    const response = await fetch(url + path, {
      method,
      headers: { 'x-user': user, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, never> };
  };

  assert.equal((await fetch(url)).status, 401);
  assert.equal((await call('u-closed', 'GET')).status, 503);
  const first = await call('u-a', 'POST', '', upload('Возврат — 14 дней'));
  assert.equal(first.status, 201);
  const { id } = first.body.file as { id: string };
  const again = await call('u-a', 'POST', '', upload('Возврат — 14 дней'));
  assert.deepEqual([again.status, again.body.duplicate], [200, true]);
  assert.equal((await call('u-a', 'POST', '', upload('  '))).status, 422);
  assert.equal((await call('u-a', 'POST', '', { name: 'x' })).status, 400);

  const list = await call('u-a', 'GET');
  assert.equal(JSON.stringify(list.body).includes('14 дней'), false);
  assert.equal((list.body.files as unknown[]).length, 1);
  assert.deepEqual((await call('u-b', 'GET')).body.files, []);
  const open = { forCustomers: true };
  assert.equal((await call('u-b', 'PATCH', `/${id}`, open)).status, 404);
  assert.equal((await call('u-a', 'PATCH', `/${id}`, { forCustomers: 'да' })).status, 400);
  assert.deepEqual(await store.openNames('u-a'), []);
  const opened = await call('u-a', 'PATCH', `/${id}`, open);
  assert.equal((opened.body.file as { forCustomers: boolean }).forCustomers, true);
  assert.deepEqual(await store.openNames('u-a'), ['Регламент.docx']);
  assert.deepEqual(await store.openNames('u-b'), []);
  assert.equal((await call('u-b', 'DELETE', `/${id}`)).status, 404);
  assert.equal((await call('u-a', 'DELETE', `/${id}`)).status, 200);

  for (let at = 0; at < FILE_EDITS_PER_MINUTE; at += 1) await call('u-c', 'DELETE', '/нет');
  assert.equal((await call('u-c', 'DELETE', '/нет')).status, 429);
});

test('тело документа — до 2 МБ, как у материалов', () => {
  assert.equal(acceptsMaterialBody('POST', '/api/business-files'), true);
  assert.equal(acceptsMaterialBody('POST', '/api/business-files/x'), false);
  assert.equal(acceptsMaterialBody('GET', '/api/business-files'), false);
});

test('eval:files: отложенная часть заперта, оценка ловит выдумку и чужой документ', () => {
  assert.equal(filesHoldoutLocked(), true);
  const set = loadFilesSet();
  assert.equal(new Set(set.map(({ id }) => id)).size, set.length);
  const got = (answer: string, file = 'Прайс.xlsx') => ({
    answer,
    quotes: [{ file, label: '1', quote: answer }],
  });
  const item = { has: ['5 000|5000'], file: 'Прайс', not: ['6 000'] };
  assert.deepEqual(filesScore(item, got('5000 ₸')).misses, []);
  assert.equal(filesScore(item, got('5 000, а не 6 000')).misses.length, 2);
  assert.equal(filesScore(item, got('5 000', 'Договор')).misses.length, 2);
  assert.equal(filesScore(item, null).misses.length, 1);
  assert.equal(filesScore({ ...item, has: null }, got('5 000')).invented, true);
});
