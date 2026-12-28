import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { config } from '../config.js';
import { OpsMonitor } from '../ops/monitor.js';
import { SPEND_SOURCES, type SourceSpend } from '../store/spend-sources.js';
import { readJson, startTestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';
import { createAdminRouter } from './admin.js';

// Страница «Состояние» (docs/OPS_ALERTS.md, A2): сигналы монитора, «Проверить сейчас», пробное
// оповещение. Только администратору.

const admin = { 'x-admin-key': config.adminApiKey, 'Content-Type': 'application/json' };

interface Health {
  alertsEnabled: boolean;
  spend: SourceSpend[];
  signals: { kind: string; state: string; summary: string; at: string | null }[];
}

test('«Состояние» в приложении: администратору — сигналы, пользователю — отказ; без бота оповещения выключены', async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const session = await readJson<AuthSession>(
    await signupAndVerify(server.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `health-${Date.now()}@example.com`,
        password: 'password123',
        name: 'Owner',
      }),
    }),
  );
  const url = `${server.baseUrl}/api/admin/health`;
  const user = { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(url, { headers: user })).status, 403);
  assert.equal((await fetch(`${url}/test-alert`, { method: 'POST', headers: user })).status, 403);
  assert.equal((await fetch(`${url}/check`, { method: 'POST', headers: user })).status, 403);

  const response = await fetch(url, { headers: admin });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const health = await readJson<Health>(response);
  assert.equal(health.alertsEnabled, false);
  assert.deepEqual(
    health.spend.map((row) => row.source),
    SPEND_SOURCES,
  );
  assert.deepEqual(
    health.signals.map((signal) => signal.kind),
    [
      'migrations',
      'http_5xx',
      'bot_replies',
      'n8n',
      'deliveries',
      'google_revoked',
      'openrouter',
      'model_spend',
      'canary',
      'payments',
      'mailboxes',
      'models',
    ],
  );
  const alert = await fetch(`${url}/test-alert`, { method: 'POST', headers: admin });
  assert.equal(alert.status, 409);
  assert.equal((await readJson<{ error: { code: string } }>(alert)).error.code, 'alerts_disabled');
  const check = await fetch(`${url}/check`, { method: 'POST', headers: admin });
  assert.equal(check.status, 409);
});

test('«Состояние» с ботом: пробное оповещение раз в минуту; «Проверить сейчас» — свежие сигналы', async (t) => {
  let now = Date.UTC(2026, 11, 16, 12, 0, 0);
  const sent: string[] = [];
  let failing = false;
  const monitor = new OpsMonitor({
    now: () => now,
    send: async (text) => {
      if (failing) throw new Error('chat not found');
      sent.push(text);
    },
    log: () => {},
  });
  let checks: Array<'checked' | 'not_started' | 'too_soon'> = ['checked', 'too_soon'];
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminRouter({
      ops: {
        monitor,
        checkNow: async () => {
          await monitor.n8nProbe(true);
          return checks.shift() ?? 'too_soon';
        },
      },
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/health`;
  const post = (path: string) => fetch(`${base}${path}`, { method: 'POST', headers: admin });

  const first = await post('/test-alert');
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { sent: true });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^⚠️ Ketner: Пробное оповещение со страницы «Состояние»/);
  const again = await post('/test-alert');
  assert.equal(again.status, 429);
  now += 60_000;
  failing = true;
  const failed = await post('/test-alert');
  assert.equal(failed.status, 502);
  failing = false;
  assert.equal((await post('/test-alert')).status, 200, 'не дошло — можно сразу ещё раз');
  assert.equal(sent.length, 2);

  const checked = await post('/check');
  assert.equal(checked.status, 200);
  const health = await readJson<Health>(checked);
  assert.equal(health.alertsEnabled, true);
  const n8n = health.signals.find((signal) => signal.kind === 'n8n')!;
  assert.deepEqual([n8n.state, n8n.summary], ['ok', 'n8n доступен']);
  assert.equal((await post('/check')).status, 429);
  checks = ['not_started'];
  assert.equal((await post('/check')).status, 409);
});
