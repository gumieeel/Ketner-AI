import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { MAX_ALERTS_PER_HOUR, OpsMonitor, redactSecrets } from './monitor.js';
import {
  checkOpsNow,
  deliveryFailuresSince,
  startOpsSweep,
  stopOpsSweepForTests,
  openRouterRemaining,
  opsHttpMiddleware,
  runOpsSweep,
} from './runtime.js';

// Оповещения из продакшена (docs/OPS_ALERTS.md): пороги, повторы, экранирование, источники.

const HOUR = 60 * 60_000;

function harness(options: { failSend?: () => boolean; claimThrows?: boolean } = {}) {
  let now = Date.UTC(2026, 11, 16, 10, 0, 0);
  const sent: string[] = [];
  const claims = new Set<string>();
  const logs: string[] = [];
  const monitor = new OpsMonitor({
    now: () => now,
    send: async (text) => {
      if (options.failSend?.()) throw new Error('Telegram не принял');
      sent.push(text);
    },
    claim: async (key) => {
      if (options.claimThrows) throw new Error('база недоступна');
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    release: async (key) => {
      claims.delete(key);
    },
    log: (message) => logs.push(message),
  });
  return {
    monitor,
    sent,
    logs,
    claims,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const statusOf = (monitor: OpsMonitor, kind: string) =>
  monitor.status().find((item) => item.kind === kind)!;

test('5xx: оповещение с десятого за 5 минут, одно в час; закрытые возможности не считаются', async () => {
  const h = harness();
  for (let i = 0; i < 20; i += 1) await h.monitor.httpResponse(503, 'feature_unavailable');
  await h.monitor.httpResponse(404, 'not_found');
  for (let i = 0; i < 9; i += 1) await h.monitor.httpResponse(500, 'internal_error');
  assert.equal(h.sent.length, 0);
  assert.equal(statusOf(h.monitor, 'http_5xx').state, 'ok');
  await h.monitor.httpResponse(502, null);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /^⚠️ Ketner: Всплеск ошибок сервера: 10 ответов 5xx за 5 минут\.$/);
  assert.equal(statusOf(h.monitor, 'http_5xx').state, 'alert');
  assert.ok(statusOf(h.monitor, 'http_5xx').lastAlertAt);
  await h.monitor.httpResponse(500);
  assert.equal(h.sent.length, 1, 'в тот же час — без повтора');
  // Через 5 минут окно пустое: снова 10 — уже другой час, новое оповещение.
  h.advance(HOUR);
  for (let i = 0; i < 9; i += 1) await h.monitor.httpResponse(500);
  assert.equal(statusOf(h.monitor, 'http_5xx').state, 'ok', 'старые ошибки выпали из окна');
  await h.monitor.httpResponse(500);
  assert.equal(h.sent.length, 2);
});

test('миграции при старте: ошибка экранирована для HTML Telegram, адреса и ключи скрыты', async () => {
  const h = harness();
  await h.monitor.migrationsAtBoot({
    database: true,
    status: 'failed',
    error:
      'checksum <a href="https://evil.example">0022</a> & postgres://ketner:secret@db.internal:5432/x sk-or-v1-abcdef123',
  });
  assert.equal(h.sent.length, 1);
  const text = h.sent[0]!;
  assert.ok(!text.includes('<a'), 'нет сырого HTML');
  assert.ok(text.includes('&#60;a href=&#34;https://evil.example&#34;&#62;0022&#60;/a&#62; &#38;'));
  assert.ok(text.includes('[адрес скрыт] [ключ скрыт]'));
  assert.ok(!text.includes('secret') && !text.includes('db.internal'), 'адрес с паролем скрыт');
  assert.ok(!text.includes('abcdef123'), 'ключ скрыт');
  assert.equal(statusOf(h.monitor, 'migrations').state, 'alert');

  const db = harness();
  await db.monitor.migrationsAtBoot({ database: false, status: 'not_run' });
  assert.match(db.sent[0]!, /база недоступна/);

  const ok = harness();
  await ok.monitor.migrationsAtBoot({ database: true, status: 'ok' });
  assert.equal(ok.sent.length, 0);
  assert.equal(statusOf(ok.monitor, 'migrations').state, 'ok');
});

test('redactSecrets: адрес с паролем и ключи', () => {
  assert.equal(redactSecrets('x postgresql://u:p@h:5432/db y'), 'x [адрес скрыт] y');
  assert.equal(redactSecrets('Bearer abc.def'), '[ключ скрыт]');
  assert.equal(redactSecrets('https://example.com/a'), 'https://example.com/a');
});

test('ответы ботов: нужно и 5 ошибок, и 20% за 30 минут; в тексте — коды', async () => {
  const h = harness();
  for (let i = 0; i < 4; i += 1) await h.monitor.replyOutcome(false, 'model_unavailable');
  assert.equal(h.sent.length, 0, '4 ошибки из 4 — мало');
  for (let i = 0; i < 30; i += 1) await h.monitor.replyOutcome(true);
  await h.monitor.replyOutcome(false, 'empty_reply');
  assert.equal(h.sent.length, 0, '5 из 35 — меньше 20%');
  assert.equal(statusOf(h.monitor, 'bot_replies').summary, 'ошибок ответов за 30 минут: 5 из 35');
  await h.monitor.replyOutcome(false, 'empty_reply');
  await h.monitor.replyOutcome(false, 'empty_reply');
  assert.equal(h.sent.length, 0, '7 из 37 — 19%');
  await h.monitor.replyOutcome(false, 'empty_reply');
  assert.equal(h.sent.length, 1);
  assert.match(
    h.sent[0]!,
    /8 из 38 за 30 минут \(21%\)\. Коды: model_unavailable — 4, empty_reply — 4\./,
  );
  await h.monitor.replyOutcome(false, 'empty_reply');
  assert.equal(h.sent.length, 1, 'в тот же час — без повтора');
  // Через 30 минут старые ответы выпали из окна.
  h.advance(31 * 60_000);
  await h.monitor.replyOutcome(true);
  assert.equal(statusOf(h.monitor, 'bot_replies').state, 'ok');
});

test('отзыв Google: одно оповещение на аккаунт и источник в сутки', async () => {
  const h = harness();
  await h.monitor.googleRevoked('user-1', 'sheets', 'reconnect_required');
  await h.monitor.googleRevoked('user-1', 'sheets', 'reconnect_required');
  await h.monitor.googleRevoked('user-1', 'templates', 'revoked');
  await h.monitor.googleRevoked('user-2', 'templates', 'revoked');
  assert.equal(h.sent.length, 3);
  assert.match(h.sent[0]!, /Google Таблица: доступ Google отозван у аккаунта user-1/);
  h.advance(25 * HOUR);
  await h.monitor.googleRevoked('user-1', 'sheets', 'reconnect_required');
  assert.equal(h.sent.length, 4, 'на следующие сутки — снова');
});

test('n8n: оповещение со второй неудачной проверки подряд, одно; потом «снова доступен»', async () => {
  const h = harness();
  await h.monitor.n8nProbe(null);
  assert.equal(statusOf(h.monitor, 'n8n').state, 'unknown');
  await h.monitor.n8nProbe(false);
  assert.equal(h.sent.length, 0);
  await h.monitor.n8nProbe(true);
  await h.monitor.n8nProbe(false);
  assert.equal(h.sent.length, 0, 'счёт подряд сбросился');
  await h.monitor.n8nProbe(false);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /n8n недоступен около 10 минут/);
  await h.monitor.n8nProbe(false);
  assert.equal(h.sent.length, 1);
  await h.monitor.n8nProbe(true);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1]!, /n8n снова доступен/);
  await h.monitor.n8nProbe(true);
  assert.equal(h.sent.length, 2);
});

test('журнал доставок: с трёх окончательных сбоев за час', async () => {
  const h = harness();
  await h.monitor.deliveryFailures(null);
  assert.equal(statusOf(h.monitor, 'deliveries').state, 'unknown');
  await h.monitor.deliveryFailures({ delivery: 1, n8n: 1 });
  assert.equal(h.sent.length, 0);
  await h.monitor.deliveryFailures({ delivery: 1, n8n: 1, booking: 1 });
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /3 окончательных сбоев за час \(delivery — 1, n8n — 1, booking — 1\)/);
  await h.monitor.deliveryFailures({ delivery: 5 });
  assert.equal(h.sent.length, 1, 'в тот же час — без повтора');
});

test('остаток OpenRouter: только ключ сервиса, < $5 — оповещение раз в сутки', async () => {
  const h = harness();
  await h.monitor.balance(null);
  assert.equal(statusOf(h.monitor, 'openrouter').state, 'unknown');
  await h.monitor.balance(12);
  assert.equal(h.sent.length, 0);
  assert.equal(statusOf(h.monitor, 'openrouter').state, 'ok');
  assert.equal(statusOf(h.monitor, 'openrouter').summary, 'ключ сервиса: $12.00');
  await h.monitor.balance(4.5);
  await h.monitor.balance(4);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /ключе сервиса осталось \$4\.50 \(порог \$5\)/);
  assert.equal(statusOf(h.monitor, 'openrouter').state, 'alert');
});

test('расход на модели (docs/COST_GUARD.md): состояние, 80% и пределы — раз в сутки, аккаунт — отдельно', async () => {
  const h = harness();
  h.monitor.modelSpend(null);
  assert.equal(statusOf(h.monitor, 'model_spend').state, 'unknown');
  h.monitor.modelSpend({ spentUsd: 3.5, limitUsd: 100, free: { spentUsd: 2, limitUsd: 30 } });
  assert.equal(statusOf(h.monitor, 'model_spend').state, 'ok');
  assert.equal(
    statusOf(h.monitor, 'model_spend').summary,
    'расход на модели за сутки UTC: $3.50 из $100.00; без тарифа: $2.00 из $30.00',
  );
  h.monitor.modelSpend({ spentUsd: 31, limitUsd: 100, free: { spentUsd: 30, limitUsd: 30 } });
  assert.equal(statusOf(h.monitor, 'model_spend').state, 'alert', 'пул без тарифа исчерпан');
  await h.monitor.spendWarning({ pool: 'service', spentUsd: 80.1, limitUsd: 100 });
  await h.monitor.spendWarning({ pool: 'service', spentUsd: 85, limitUsd: 100 });
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /\$80\.10 из \$100\.00 \(80% аварийного общего предела\)/);
  await h.monitor.spendWarning({ pool: 'free', spentUsd: 24, limitUsd: 30 });
  assert.equal(h.sent.length, 2, 'пул без тарифа — своё предупреждение');
  assert.match(h.sent[1]!, /аккаунтов без тарифа .*\$24\.00 из \$30\.00/);
  assert.match(h.sent[1]!, /аккаунты с тарифом отвечают/);
  const block = { userId: 'user-1', spentUsd: 100.2, limitUsd: 100 };
  await h.monitor.costCeiling({ ...block, scope: 'service' });
  await h.monitor.costCeiling({ ...block, scope: 'service' });
  assert.equal(h.sent.length, 3);
  assert.match(
    h.sent[2]!,
    /Аварийный общий дневной предел расходов на модели достигнут \(\$100\.20 из \$100\.00\)/,
  );
  assert.equal(statusOf(h.monitor, 'model_spend').state, 'alert');
  await h.monitor.costCeiling({ userId: 'user-9', spentUsd: 30, limitUsd: 30, scope: 'free' });
  await h.monitor.costCeiling({ userId: 'user-8', spentUsd: 31, limitUsd: 30, scope: 'free' });
  assert.equal(h.sent.length, 4, 'пул без тарифа — одно оповещение за сутки на весь пул');
  assert.match(h.sent[3]!, /Дневной предел расходов аккаунтов без тарифа достигнут/);
  await h.monitor.costCeiling({ userId: 'user-2', spentUsd: 5, limitUsd: 5, scope: 'account' });
  await h.monitor.costCeiling({ userId: 'user-2', spentUsd: 6, limitUsd: 5, scope: 'account' });
  await h.monitor.costCeiling({ userId: 'user-3', spentUsd: 5, limitUsd: 5, scope: 'account' });
  assert.equal(h.sent.length, 6);
  assert.match(h.sent[4]!, /Аккаунт user-2 достиг дневного предела/);
  h.advance(24 * HOUR);
  await h.monitor.spendWarning({ pool: 'service', spentUsd: 80.1, limitUsd: 100 });
  assert.equal(h.sent.length, 7, 'новые сутки — снова');
});

test('не отправилось — отметка снята, следующее событие отправит; база недоступна — отметки в памяти', async () => {
  let failing = true;
  const h = harness({ failSend: () => failing });
  await h.monitor.googleRevoked('user-1', 'sheets', 'reconnect_required');
  assert.equal(h.sent.length, 0);
  assert.equal(h.claims.size, 0, 'отметка снята');
  assert.ok(h.logs.some((line) => line.includes('не доставлено')));
  failing = false;
  await h.monitor.googleRevoked('user-1', 'sheets', 'reconnect_required');
  assert.equal(h.sent.length, 1);

  const memory = harness({ claimThrows: true });
  await memory.monitor.googleRevoked('user-1', 'sheets', 'reconnect_required');
  await memory.monitor.googleRevoked('user-1', 'sheets', 'reconnect_required');
  assert.equal(memory.sent.length, 1);
});

test(`больше ${MAX_ALERTS_PER_HOUR} за час — одно сообщение «слишком много», остальное в лог`, async () => {
  const h = harness();
  for (let i = 0; i < MAX_ALERTS_PER_HOUR + 5; i += 1) {
    await h.monitor.googleRevoked(`user-${i}`, 'sheets', 'reconnect_required');
  }
  assert.equal(h.sent.length, MAX_ALERTS_PER_HOUR + 1);
  assert.match(h.sent.at(-1)!, /Оповещений больше 12 за час/);
  assert.equal(h.logs.filter((line) => line.includes('не отправлено (больше')).length, 5);
  h.advance(HOUR);
  await h.monitor.googleRevoked('user-new', 'sheets', 'reconnect_required');
  assert.equal(h.sent.length, MAX_ALERTS_PER_HOUR + 2, 'в следующий час — снова');
});

test('без отправки монитор только считает', async () => {
  const monitor = new OpsMonitor();
  assert.equal(monitor.enabled, false);
  for (let i = 0; i < 15; i += 1) await monitor.httpResponse(500);
  assert.equal(statusOf(monitor, 'http_5xx').state, 'alert');
  assert.equal(statusOf(monitor, 'http_5xx').lastAlertAt, null);
});

test('middleware: 500 считается, 503 feature_unavailable — нет', async (t) => {
  const h = harness();
  const app = express();
  app.use(opsHttpMiddleware(h.monitor));
  app.get('/closed', (_request, response) => {
    response.status(503).json({ error: { code: 'feature_unavailable', message: 'x' } });
  });
  app.get('/broken', (_request, response) => {
    response.status(500).json({ error: { code: 'internal_error', message: 'x' } });
  });
  app.get('/plain', (_request, response) => {
    response.status(502).send('bad gateway');
  });
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (let i = 0; i < 12; i += 1) await fetch(`${base}/closed`);
  for (let i = 0; i < 9; i += 1) await fetch(`${base}/broken`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.sent.length, 0);
  await fetch(`${base}/plain`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.sent.length, 1);
});

test('openRouterRemaining: limit_remaining ключа, без лимита — остаток аккаунта; сбой — null', async () => {
  const calls: string[] = [];
  const fake =
    (routes: Record<string, { status: number; body?: unknown }>) =>
    async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(`${String(input)} ${(init?.headers as Record<string, string>).Authorization}`);
      const route = routes[new URL(String(input)).pathname];
      if (!route) throw new Error('offline');
      return new Response(JSON.stringify(route.body ?? {}), { status: route.status });
    };
  assert.equal(
    await openRouterRemaining(
      'https://or.test/api/v1/',
      'k1',
      fake({ '/api/v1/key': { status: 200, body: { data: { limit_remaining: 3.25 } } } }),
    ),
    3.25,
  );
  assert.deepEqual(calls, ['https://or.test/api/v1/key Bearer k1']);
  assert.equal(
    await openRouterRemaining(
      'https://or.test/api/v1',
      'k2',
      fake({
        '/api/v1/key': { status: 200, body: { data: { limit_remaining: null } } },
        '/api/v1/credits': { status: 200, body: { data: { total_credits: 20, total_usage: 7.5 } } },
      }),
    ),
    12.5,
  );
  assert.equal(
    await openRouterRemaining(
      'https://or.test/api/v1',
      'k3',
      fake({ '/api/v1/key': { status: 401 }, '/api/v1/credits': { status: 403 } }),
    ),
    null,
  );
  assert.equal(await openRouterRemaining('https://or.test/api/v1', 'k4', fake({})), null);
  assert.equal(await openRouterRemaining('https://or.test/api/v1', undefined, fake({})), null);
});

test('фоновая проверка: n8n и доставки каждый раз, остаток — раз в 6 проходов; сбой шага не мешает остальным', async () => {
  const h = harness();
  let balanceCalls = 0;
  const logs: string[] = [];
  const deps = {
    monitor: h.monitor,
    sql: () => null,
    n8nHealthy: async (): Promise<boolean | null> => {
      throw new Error('n8n упал по-особому');
    },
    serviceKeyRemaining: async () => {
      balanceCalls += 1;
      return 3;
    },
    log: (message: string) => logs.push(message),
  };
  for (let tick = 0; tick < 7; tick += 1) await runOpsSweep(deps, tick);
  assert.equal(balanceCalls, 2, 'проходы 0 и 6');
  assert.equal(logs.filter((line) => line.includes('«n8n»')).length, 7);
  assert.equal(statusOf(h.monitor, 'deliveries').state, 'unknown');
  assert.equal(h.sent.length, 1, 'ключ сервиса ниже порога — раз в сутки');
});

test('почта: ящики молчат больше суток — раз в сутки, без адресов; выключено или в порядке — тихо', async () => {
  const h = harness();
  const asked: string[] = [];
  let codes: Array<string | null> | null = null;
  const run = () =>
    runOpsSweep(
      {
        monitor: h.monitor,
        sql: () => null,
        n8nHealthy: async () => null,
        serviceKeyRemaining: async () => null,
        unreadMailboxes: async (since) => {
          asked.push(since);
          return codes;
        },
        now: () => Date.UTC(2026, 11, 16, 10),
      },
      1,
    );
  await run();
  assert.deepEqual(asked, ['2026-12-15T10:00:00.000Z']);
  assert.equal(statusOf(h.monitor, 'mailboxes').state, 'unknown');
  codes = [];
  await run();
  assert.equal(statusOf(h.monitor, 'mailboxes').state, 'ok');
  assert.equal(h.sent.length, 0);
  codes = ['<b>timeout</b>', '<b>timeout</b>', null];
  await run();
  await run();
  assert.equal(statusOf(h.monitor, 'mailboxes').state, 'alert');
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /не читается больше суток: 3 \(.*timeout.* — 2, обхода не было — 1\)/);
  assert.ok(!h.sent[0]!.includes('<b>timeout'), 'код экранирован');
});

test('модели: пропавшие — оповещение раз в сутки, скорое отключение — раз в неделю', async () => {
  const h = harness();
  await h.monitor.models(null);
  assert.equal(statusOf(h.monitor, 'models').state, 'unknown');
  await h.monitor.models({ gone: [], expiring: [], checked: 27 });
  assert.equal(statusOf(h.monitor, 'models').state, 'ok');
  assert.equal(h.sent.length, 0);
  const health = { gone: ['a/dead:free'], expiring: ['b/soon — 2027-01-28'], checked: 27 };
  await h.monitor.models(health);
  await h.monitor.models(health);
  assert.equal(statusOf(h.monitor, 'models').state, 'alert');
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[0]!, /отключил модели: a\/dead:free/);
  assert.match(h.sent[1]!, /скоро отключит модели: b\/soon — 2027-01-28/);
});

test('фоновая проверка: модели — в первом проходе и раз в 6 часов', async () => {
  let checks = 0;
  const deps = {
    monitor: harness().monitor,
    sql: () => null,
    n8nHealthy: async () => null,
    serviceKeyRemaining: async () => null,
    models: async () => {
      checks += 1;
      return null;
    },
  };
  for (let tick = 0; tick < 73; tick += 1) await runOpsSweep(deps, tick);
  assert.equal(checks, 2);
});

test('deliveryFailuresSince: окончательные сбои доставок за час по видам (Postgres)', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template, slug)
     VALUES ('sol-1', 'u1', 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot', 'salon-ops')`,
  );
  const row = async (id: string, kind: string, status: string, finishedAgo: string | null) => {
    const finished = finishedAgo === null ? 'NULL' : `now() - interval '${finishedAgo}'`;
    await sql.runner.query(
      `INSERT INTO executions (id, user_id, solution_id, kind, trigger_kind, trigger_ref, status,
         stop_reason, started_at, finished_at, idempotency_key, trace_id)
       VALUES ($1, 'u1', 'sol-1', $2, $3, $6, $4, $5, now() - interval '2 hours', ${finished}, $1, $1)`,
      [
        id,
        kind,
        kind === 'booking' ? 'booking_event' : kind === 'agent' ? 'public_page' : 'lead_created',
        status,
        status === 'failed' ? 'failures' : status === 'succeeded' ? 'answer' : null,
        kind === 'booking' ? 'booking:x' : kind === 'agent' ? 'conversation:x' : 'lead:x',
      ],
    );
  };
  await row('delivery:l1', 'delivery', 'failed', '10 minutes');
  await row('delivery:l2', 'delivery', 'failed', '50 minutes');
  await row('delivery:l3', 'delivery', 'failed', '2 hours');
  await row('delivery:l4', 'delivery', 'running', null);
  await row('n8n:t1', 'delivery', 'failed', '5 minutes');
  await row('booking:b1:create', 'booking', 'failed', '1 minute');
  await row('booking:b2:create', 'booking', 'succeeded', '1 minute');
  await row('agent:a1', 'agent', 'failed', '1 minute');
  const result = await deliveryFailuresSince(sql.runner, new Date(Date.now() - HOUR));
  assert.deepEqual(result, { delivery: 2, n8n: 1, booking: 1 });
});

test('«Проверить сейчас»: без фоновой проверки — not_started; потом не чаще раза в минуту', async (t) => {
  stopOpsSweepForTests();
  t.after(() => stopOpsSweepForTests());
  let now = 1_000_000;
  assert.equal(await checkOpsNow(() => now), 'not_started');
  const h = harness();
  let probes = 0;
  // Монитор без отправки: фоновый таймер ничего не делает, проверка по кнопке — делает.
  startOpsSweep({
    monitor: new OpsMonitor(),
    sql: () => null,
    n8nHealthy: async () => {
      probes += 1;
      return true;
    },
    serviceKeyRemaining: async () => null,
  });
  assert.equal(probes, 0);
  assert.equal(await checkOpsNow(() => now), 'checked');
  assert.equal(probes, 1);
  now += 30_000;
  assert.equal(await checkOpsNow(() => now), 'too_soon');
  now += 31_000;
  assert.equal(await checkOpsNow(() => now), 'checked');
  assert.equal(h.sent.length, 0);
});

test('оплата: выключена — unknown; настройки не те или журнал не в Postgres — сигнал раз в сутки; события вебхука', async () => {
  const h = harness();
  await h.monitor.payments({
    kind: 'setup',
    mode: 'off',
    enabled: false,
    problems: [],
    durable: false,
  });
  assert.equal(statusOf(h.monitor, 'payments').state, 'unknown');
  assert.equal(h.sent.length, 0);

  await h.monitor.payments({
    kind: 'setup',
    mode: 'sandbox',
    enabled: false,
    problems: ['нет DODO_API_KEY'],
    durable: true,
  });
  assert.equal(statusOf(h.monitor, 'payments').state, 'alert');
  assert.match(h.sent[0]!, /Оплата \(sandbox\) не включилась: нет DODO_API_KEY/);
  await h.monitor.payments({
    kind: 'setup',
    mode: 'sandbox',
    enabled: true,
    problems: [],
    durable: false,
  });
  assert.match(statusOf(h.monitor, 'payments').summary, /не подключён к Postgres/);
  assert.equal(h.sent.length, 1, 'сигнал настроек — раз в сутки');
  await h.monitor.payments({
    kind: 'setup',
    mode: 'sandbox',
    enabled: true,
    problems: [],
    durable: true,
  });
  assert.equal(statusOf(h.monitor, 'payments').state, 'ok');

  await h.monitor.payments({ kind: 'invalid_signature' });
  await h.monitor.payments({ kind: 'invalid_signature' });
  await h.monitor.payments({ kind: 'unmatched', type: 'subscription.<b>active</b>' });
  await h.monitor.payments({ kind: 'double_access', userId: 'u1', count: 2 });
  await h.monitor.payments({ kind: 'not_durable' });
  assert.equal(h.sent.length, 5, 'неверная подпись — раз в час');
  assert.match(h.sent[1]!, /неверной подписью/);
  assert.match(h.sent[2]!, /subscription\.&#60;b&#62;active/);
  assert.doesNotMatch(h.sent[2]!, /<b>active/);
  assert.match(h.sent[3]!, /У аккаунта u1 подписок с доступом: 2/);
  assert.match(h.sent[4]!, /503/);
});
