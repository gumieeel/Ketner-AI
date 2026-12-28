import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import type { Solution } from '../builder/types.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { FactStore } from '../knowledge/facts.js';
import { errorHandler } from '../middleware/errors.js';
import { openTestSql } from '../testing/sql.js';
import { FACT_CHANGES_PER_MINUTE, createAgentFactsRouter } from './agent-facts.js';

/** «Что знает агент»: владелец ведёт факты своего агента, чужой их не видит и не меняет. */

test('факты: добавить, изменить, решить, забыть; чужой агент — 404, закрыто — 503', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
  );
  const store = new FactStore(sql.runner);
  const state = { enabled: true, now: 0 };
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    '/api',
    createAgentFactsRouter({
      facts: () => store,
      solutions: () => ({
        getSolution: async (userId, id) =>
          id === `sol-${userId.slice(2)}` ? ({ id, type: 'customer_bot' } as Solution) : null,
      }),
      enabledFor: () => state.enabled,
      now: () => state.now,
    }),
  );
  app.use(errorHandler);
  const server = app.listen(0);
  t.after(() => server.close());
  const call = async (method: string, path = '', body?: unknown, user: string | null = 'u-a') => {
    const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${origin}/api/solutions/sol-a/facts${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  const added = await call('POST', '', { text: ' Стрижка —\n5000 ' });
  assert.equal(added.status, 201);
  assert.equal(added.body.fact.text, 'Стрижка — 5000');
  const path = `/${added.body.fact.id}`;
  assert.equal((await call('POST', '', { text: 'Стрижка — 5000' })).status, 409);
  for (const body of [
    {},
    { text: '  ' },
    { text: 'я'.repeat(301) },
    { text: 'x', status: 'active' },
  ]) {
    assert.equal((await call('POST', '', body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal(
    (await call('PUT', path, { text: 'Стрижка — 5500' })).body.fact.text,
    'Стрижка — 5500',
  );

  const offer = `bf${'1'.repeat(24)}`;
  await sql.runner.query(
    `INSERT INTO business_facts (id, user_id, agent_id, kind, text, status, source, replaces)
     VALUES ($1, 'u-a', 'sol-a', 'fact', 'Стрижка — 6000', 'proposed', 'draft_edit', $2)`,
    [offer, added.body.fact.id],
  );
  const listed = await call('GET');
  assert.deepEqual(
    listed.body.facts.map((item: { status: string }) => item.status),
    ['proposed', 'active'],
  );
  assert.doesNotMatch(JSON.stringify(listed.body), /u-a/);

  // Чужой и гость: ни списка, ни правки.
  for (const [method, where, body] of [
    ['GET', '', undefined],
    ['POST', '', { text: 'Чужое' }],
    ['PUT', path, { text: 'Чужое' }],
    ['DELETE', path, undefined],
    ['POST', `/${offer}/decision`, { remember: true }],
  ] as const) {
    assert.equal((await call(method, where, body, 'u-b')).status, 404, `${method} ${where}`);
    assert.equal((await call(method, where, body, null)).status, 401, `${method} ${where}`);
  }

  assert.equal((await call('POST', `/${offer}/decision`, { remember: 'yes' })).status, 400);
  const kept = await call('POST', `/${offer}/decision`, { remember: true });
  assert.equal(kept.body.fact.status, 'active');
  assert.equal((await call('POST', `/${offer}/decision`, { remember: false })).status, 404);
  assert.deepEqual(
    (await call('GET')).body.facts.map((item: { text: string }) => item.text),
    ['Стрижка — 6000'],
    'прежняя цена больше не действует',
  );
  assert.equal((await call('DELETE', `/${offer}`)).status, 204);
  assert.equal((await call('DELETE', `/${offer}`)).status, 404);

  state.now += 60_001;
  for (let i = 0; i < FACT_CHANGES_PER_MINUTE; i += 1) await call('DELETE', '/нет');
  assert.equal((await call('POST', '', { text: 'Ещё' })).status, 429);
  assert.equal((await call('GET')).status, 200);
  state.enabled = false;
  assert.equal((await call('GET')).status, 503);
});
