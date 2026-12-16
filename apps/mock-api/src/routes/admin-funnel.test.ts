import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { config } from '../config.js';
import type { FunnelFact } from '../builder/store.js';
import type { StoredUser, UserStore } from '../store/user-store.js';
import { createAdminRouter } from './admin.js';

// Воронка /admin (очередь D3): только администратору, только суммы; администраторы не в когорте.

const admin = { 'x-admin-key': config.adminApiKey };

function stored(id: string, email: string, createdAt: string, isAdmin = false): StoredUser {
  return { id, email, name: id, plan: 'free', createdAt, salt: '', passwordHash: '', isAdmin };
}

async function serve(deps: Parameters<typeof createAdminRouter>[0]) {
  const app = express();
  app.use('/api/admin', createAdminRouter(deps));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('воронка /admin: администратору — суммы по когорте, без адресов и id; иначе 403', async (t) => {
  const now = Date.now();
  const ago = (days: number) => new Date(now - days * 24 * 3_600_000).toISOString();
  const users = [
    stored('u-new', 'new-person@example.com', ago(1)),
    stored('u-old', 'old-person@example.com', ago(40)),
    stored('u-admin', 'admin@example.com', ago(1), true),
  ];
  const asked: string[][] = [];
  const facts: FunnelFact[] = [
    {
      ownerId: 'u-new',
      firstSolutionAt: ago(0.99),
      fromStarter: true,
      fromAnalysis: false,
      firstCheckAt: null,
      launched: false,
      firstConversationAt: null,
      firstLeadAt: null,
    },
  ];
  const server = await serve({
    userStore: { getAllStoredUsers: () => users } as unknown as UserStore,
    funnel: {
      facts: async (ownerIds) => {
        asked.push([...ownerIds]);
        return facts.filter((fact) => ownerIds.includes(fact.ownerId));
      },
    },
  });
  t.after(() => server.close());

  assert.equal((await fetch(`${server.base}/funnel`)).status, 403);

  const response = await fetch(`${server.base}/funnel?period=7d`, { headers: admin });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  const body = JSON.parse(text) as {
    period: string;
    steps: Array<{ step: string; count: number }>;
    origin: { starter: number };
  };
  assert.equal(body.period, '7d');
  // Когорта недели — только новый человек: старый вне периода, администратор не считается.
  assert.deepEqual(asked, [['u-new']]);
  assert.deepEqual(
    body.steps.slice(0, 3).map((step) => [step.step, step.count]),
    [
      ['signedUp', 1],
      ['createdAgent', 1],
      ['ranCheck', 0],
    ],
  );
  assert.equal(body.origin.starter, 1);
  assert.doesNotMatch(text, /@example\.com|u-new|u-old|u-admin/);

  // Неизвестный период — 30 дней.
  const wide = (await (
    await fetch(`${server.base}/funnel?period=all`, { headers: admin })
  ).json()) as {
    period: string;
  };
  assert.equal(wide.period, '30d');
});

test('воронка /admin: нет хранилища — 503, сбой — 500 без текста ошибки', async (t) => {
  const none = await serve({ userStore: { getAllStoredUsers: () => [] } as unknown as UserStore });
  t.after(() => none.close());
  assert.equal((await fetch(`${none.base}/funnel`, { headers: admin })).status, 503);

  const broken = await serve({
    userStore: { getAllStoredUsers: () => [] } as unknown as UserStore,
    funnel: {
      facts: async () => {
        throw new Error('секретный текст из базы');
      },
    },
  });
  t.after(() => broken.close());
  const response = await fetch(`${broken.base}/funnel`, { headers: admin });
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /секретный/);
});
