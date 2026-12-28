import assert from 'node:assert/strict';
import test from 'node:test';
import { MIGRATIONS } from '../db/migration-list.js';
import { runMigrations } from '../db/migrate.js';
import { AccountErasure } from '../platform/account-erasure.js';
import { createFakeBitrix24, FAKE_BITRIX24_LINK } from '../testing/fake-bitrix24.js';
import { openTestSql } from '../testing/sql.js';
import { Bitrix24Error, callBitrix24, checkBitrix24, parseBitrix24Webhook } from './api.js';
import { registerBitrix24Erasure } from './erasure.js';
import { attachBitrix24Store, createBitrix24Store } from './store.js';
import { bitrix24EnabledFor, bitrix24Mode } from './switch.js';

const SECRET = 'bitrix24-test-secret-at-least-32-chars';
const CODE = 'abc123def456ghi7';
const webhook = { host: 'firma.bitrix24.kz', userId: '7', code: CODE };

test('ссылка: облачный Bitrix24 принимается, чужие адреса — нет', () => {
  assert.deepEqual(parseBitrix24Webhook(` ${FAKE_BITRIX24_LINK} `), webhook);
  // Bitrix24 показывает ссылку и с примером метода.
  assert.deepEqual(parseBitrix24Webhook(`${FAKE_BITRIX24_LINK}profile.json?a=1#b`), webhook);
  assert.deepEqual(parseBitrix24Webhook(FAKE_BITRIX24_LINK.slice(0, -1)), webhook);
  assert.deepEqual(parseBitrix24Webhook(FAKE_BITRIX24_LINK.replace('firma', 'FIRMA')), webhook);

  const path = `/rest/7/${CODE}/`;
  for (const host of [
    'example.com',
    'firma.bitrix24.kz.example.com',
    'firma.bitrix24.kz:8443',
    'a.firma.bitrix24.kz',
    'bitrix24.kz',
    'firma.bitrix24.tk',
    'firma-bitrix24.kz',
    '127.0.0.1',
    '[::1]',
    'localhost',
  ]) {
    assert.equal(parseBitrix24Webhook(`https://${host}${path}`), 'not_cloud', host);
  }
  for (const link of [
    '',
    'firma.bitrix24.kz',
    `http://firma.bitrix24.kz${path}`,
    `https://user:pass@firma.bitrix24.kz${path}`,
    'https://firma.bitrix24.kz/crm/deal/',
    'https://firma.bitrix24.kz/rest/7/',
    `https://firma.bitrix24.kz/rest/7/${CODE}/../../admin/x`,
    `https://firma.bitrix24.kz/rest/7/${CODE}/a/b`,
    `https://firma.bitrix24.kz/x${path}`,
  ]) {
    assert.equal(parseBitrix24Webhook(link), 'invalid', link);
  }
});

test('ошибки Bitrix24 — только коды, секрета в них нет', async () => {
  const fake = createFakeBitrix24();
  const failure = async (next: typeof fake.next) => {
    fake.next = next;
    const error: unknown = await checkBitrix24(webhook, fake).then(
      () => null,
      (reason: unknown) => reason,
    );
    assert.ok(error instanceof Bitrix24Error);
    assert.ok(!JSON.stringify([error.message, error.stack, error.cause]).includes(CODE));
    return error.code;
  };
  const v3 = (status: number, code: string, message = '', validation?: unknown) => ({
    status,
    body: { error: { code: `BITRIX_REST_V3_EXCEPTION_${code}`, message, validation } },
  });
  const old = (status: number, error: string, error_description = '') => ({
    status,
    body: { error, error_description },
  });
  for (const [next, code] of [
    ['lost', 'unavailable'],
    [old(401, 'INVALID_CREDENTIALS', 'Invalid request credentials'), 'unauthorized'],
    [v3(401, 'ACCESSDENIEDEXCEPTION'), 'unauthorized'],
    [old(401, 'insufficient_scope'), 'no_scope'],
    [v3(403, 'INSUFFICIENTSCOPEEXCEPTION'), 'no_scope'],
    [old(401, 'ACCESS_DENIED', 'REST is available only on commercial plans'), 'no_plan'],
    [old(401, '', 'REST is available only by subscription.'), 'no_plan'],
    [v3(403, 'ACCESSDENIEDEXCEPTION'), 'forbidden'],
    [
      v3(400, 'VALIDATION_REQUESTVALIDATIONEXCEPTION', '', [
        { code: 'CRM_ITEM_UPDATE_ACCESS_DENIED' },
      ]),
      'forbidden',
    ],
    [old(503, 'QUERY_LIMIT_EXCEEDED'), 'rate_limited'],
    [v3(503, 'LIMITER_QUERYTIMELIMITEXCEPTION'), 'rate_limited'],
    [old(429, 'OPERATION_TIME_LIMIT'), 'rate_limited'],
    [v3(400, 'ENTITYNOTFOUNDEXCEPTION'), 'not_found'],
    [v3(404, 'METHODNOTFOUNDEXCEPTION'), 'unsupported'],
    [old(404, 'ERROR_METHOD_NOT_FOUND', 'Method not found!'), 'unsupported'],
    [v3(400, 'VALIDATION_DTOVALIDATIONEXCEPTION'), 'rejected'],
    [old(500, 'INTERNAL_SERVER_ERROR'), 'unavailable'],
    [{ status: 200, body: { result: true } }, 'bad_response'],
    [{ status: 200, body: 'ok' }, 'bad_response'],
    [{ status: 302, body: {} }, 'bad_response'],
  ] as const) {
    assert.equal(await failure(next), code, JSON.stringify(next));
  }
});

test('запрос: REST 3.0 или прежний адрес, ключ от повторов, без перенаправлений', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Response.json({ result: { id: 5 } });
  }) as unknown as typeof fetch;
  assert.deepEqual(
    await callBitrix24(webhook, 'crm.deal.add', { a: 1 }, { fetchImpl, idempotencyKey: 'k1' }),
    { id: 5 },
  );
  await callBitrix24(webhook, 'crm.duplicate.findbycomm', {}, { fetchImpl, classic: true });
  assert.deepEqual(
    calls.map(({ url }) => url),
    [
      `https://firma.bitrix24.kz/rest/api/7/${CODE}/crm.deal.add`,
      `https://firma.bitrix24.kz/rest/7/${CODE}/crm.duplicate.findbycomm`,
    ],
  );
  assert.equal(calls[0]!.init.redirect, 'manual');
  assert.equal(new Headers(calls[0]!.init.headers).get('Idempotency-Key'), 'k1');
  assert.equal(new Headers(calls[1]!.init.headers).get('Idempotency-Key'), null);
});

test('выключатель: по умолчанию закрыто', () => {
  for (const [value, mode] of [
    [undefined, 'off'],
    ['', 'off'],
    ['yes', 'off'],
    [' Pilot ', 'pilot'],
    ['ON', 'on'],
  ] as const) {
    assert.equal(bitrix24Mode(value), mode);
  }
  assert.equal(bitrix24EnabledFor('u-a', 'off', ['u-a']), false);
  assert.equal(bitrix24EnabledFor('u-a', 'pilot', ['u-a']), true);
  assert.equal(bitrix24EnabledFor('u-b', 'pilot', ['u-a']), false);
  assert.equal(bitrix24EnabledFor('u-b', 'on', []), true);
});

test('хранилище в Postgres: ссылка шифром, замена, отключение, сбой базы, стирание аккаунта', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const open = async (secret = SECRET) => {
    const store = createBitrix24Store({ secret });
    assert.equal(store.durable(), false);
    await attachBitrix24Store(sql.runner, store);
    assert.equal(store.durable(), true);
    return store;
  };
  const rows = async () => [
    ...(await sql.runner.query<{ user_id: string; status: string; webhook_enc: string | null }>(
      `SELECT user_id, status, webhook_enc FROM bitrix24_connections ORDER BY user_id`,
    )),
  ];

  const store = await open();
  const first = await store.connect('u-a', webhook);
  assert.ok(!JSON.stringify([first, store.activeOf('u-a'), await rows()]).includes(CODE));
  assert.deepEqual((await open()).webhookOf('u-a'), webhook);
  assert.equal((await open('another-secret-at-least-32-characters')).webhookOf('u-a'), undefined);
  assert.equal(store.webhookOf('u-b'), undefined);

  // Новая ссылка, даже другого Bitrix24, — та же строка.
  const other = { host: 'novaya.bitrix24.ru', userId: '1', code: 'zzzzzzzz9999' };
  assert.equal((await store.connect('u-a', other)).id, first.id);
  assert.deepEqual((await open()).webhookOf('u-a'), other);

  assert.equal(await store.disconnect('u-a'), true);
  assert.equal(await store.disconnect('u-a'), false);
  assert.equal(store.activeOf('u-a'), undefined);
  assert.deepEqual(await rows(), [{ user_id: 'u-a', status: 'disconnected', webhook_enc: null }]);
  assert.equal((await (await open()).connect('u-a', webhook)).id, first.id);

  // База не записала — прежняя ссылка остаётся.
  const failing = createBitrix24Store({ secret: SECRET });
  let down = false;
  failing.attach([], {
    upsert: async () => {
      if (down) throw new Error('db down');
    },
  });
  await failing.connect('u-c', webhook);
  down = true;
  await assert.rejects(failing.connect('u-c', other), /db down/);
  await assert.rejects(failing.disconnect('u-c'), /db down/);
  assert.deepEqual(failing.webhookOf('u-c'), webhook);

  // Удаление аккаунта: чужое подключение на месте.
  const live = await open();
  await live.connect('u-b', other);
  const registry = new AccountErasure();
  registerBitrix24Erasure(registry, { sql: () => sql.runner, store: live });
  const count = async () =>
    (await registry.preview('u-a')).steps.map((step) => step.items.map((item) => item.count));
  assert.deepEqual(await count(), [[1]]);
  const report = await registry.erase('u-a');
  assert.match(JSON.stringify(report), /удалить его может только владелец/);
  assert.deepEqual(await count(), [[0]]);
  assert.equal(live.activeOf('u-a'), undefined);
  assert.deepEqual(
    (await rows()).map((row) => row.user_id),
    ['u-b'],
  );
});
