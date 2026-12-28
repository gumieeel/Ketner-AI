import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { DebtCommands } from '../skills/debt-commands.js';
import { DebtStore } from '../skills/debt-store.js';
import { DealStore } from '../skills/deal-store.js';
import { newDeal, type Deal } from '../skills/deals.js';
import { LedgerStore } from '../skills/ledger-store.js';
import { openTestSql } from '../testing/sql.js';
import { createDebtsRouter, DEBT_EDITS_PER_MINUTE } from './debts.js';

/** «Кто должен» по HTTP: свои долги, часть и остаток, устаревшая сумма, «не пишите», чужое. */

const NOW = Date.UTC(2027, 0, 13, 6);
type View = { key: string; left: number; stopped: boolean; reminder: { text: string } | null };

test('долги по HTTP: список, часть, остаток, устаревшая сумма, чужой, предел', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  await runMigrations(sql.db, MIGRATIONS);
  const deals = new DealStore(sql.runner, () => NOW);
  const ledger = new LedgerStore(sql.runner, () => NOW);
  const debts = new DebtCommands({
    enabledFor: (userId) => userId !== 'u-closed',
    store: () => new DebtStore(sql.runner),
    ledger: () => ledger,
    deals: () => deals,
    nudges: () => ({ remind: async () => ({ html: '', buttons: [] }) }),
    link: () => [],
  });
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.get('x-user');
    if (id) Object.assign(request, { user: { id } });
    next();
  });
  app.use(createDebtsRouter({ debts, today: async () => '2027-01-13', now: () => 0 }));
  const server = app.listen(0);
  t.after(async () => {
    server.close();
    await sql.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/debts`;
  const call = async (user: string, path = '', body?: unknown) => {
    const response = await fetch(url + path, {
      headers: { 'x-user': user, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, never> };
  };
  const listOf = async (user: string, path = '') =>
    (await call(user, path)).body.debts as unknown as View[];

  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
  );
  await sql.runner.query(
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id, followups_opt_out_at)
     VALUES ('c-stop', 'sol-a', 'u-a', 'v1', now())`,
  );
  const add = async (userId: string, name: string, amount: number, change: Partial<Deal> = {}) => {
    const input = {
      at: new Date(NOW).toISOString(),
      agentId: null,
      conversationId: null,
      sourceKey: null,
      source: 'manual' as const,
      title: 'Окна',
      name,
      contact: '+7 700 000 00 00',
    };
    const deal = {
      ...newDeal(userId, input, 'agreed', 'owner'),
      amount,
      currency: 'KZT',
      ...change,
    };
    assert.ok(await deals.create(deal));
    return deal.id;
  };
  const marat = await add('u-a', 'Марат', 100_000);
  await add('u-a', 'Асель', 5_000, { agentId: 'sol-a', conversationId: 'c-stop' });
  await add('u-b', 'Чужой', 777);

  assert.equal((await fetch(url)).status, 401);
  assert.equal((await call('u-closed')).status, 503);
  const [first, second] = await listOf('u-a');
  assert.equal((await listOf('u-a')).length, 2);
  assert.deepEqual([first!.key, first!.left, first!.stopped], [marat, 100_000, false]);
  assert.match(first!.reminder!.text, /^Здравствуйте, Марат! Напоминаем об оплате/);
  assert.match(JSON.stringify(first!.reminder), /https:\/\/wa\.me\/77000000000\?text=/);
  assert.match((await listOf('u-a', '?lang=en'))[0]!.reminder!.text, /^Hello/);
  assert.deepEqual([second!.stopped, second!.reminder], [true, null], 'просил не писать');

  const pay = (user: string, body: unknown) => call(user, `/${marat}/paid`, body);
  assert.equal((await pay('u-a', { left: 100_000, amount: 100_001 })).status, 400);
  assert.equal((await pay('u-a', { left: 100_000, amount: 0 })).status, 400);
  assert.equal((await pay('u-b', { left: 100_000, amount: 100_000 })).status, 409, 'чужая сделка');
  const part = await pay('u-a', { left: 100_000, amount: 30_000 });
  assert.equal(part.status, 201);
  assert.equal((part.body.entry as { amount: number }).amount, 30_000);
  const again = await pay('u-a', { left: 100_000, amount: 30_000 });
  assert.equal(again.status, 409, 'второе нажатие со старой суммой');
  assert.equal((await listOf('u-a')).find(({ key }) => key === marat)!.left, 70_000);
  assert.equal((await pay('u-a', { left: 70_000, amount: 70_000 })).status, 201);
  assert.equal((await listOf('u-a')).length, 1);
  assert.equal((await listOf('u-b')).length, 1);

  for (let at = 0; at < DEBT_EDITS_PER_MINUTE; at += 1) await call('u-c', '/нет/paid', {});
  assert.equal((await call('u-c', '/нет/paid', {})).status, 429);
});
