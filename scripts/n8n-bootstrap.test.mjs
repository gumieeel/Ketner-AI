import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BootstrapError, KETNER_SCOPES, bootstrapN8n } from './n8n-bootstrap.mjs';

const PASSWORD = 'Owner-Passw0rd-for-tests';
const NOW = Date.UTC(2026, 11, 3);

function fake(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error('лишний запрос');
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body ?? {}), {
      status: next.status,
      headers: { 'Content-Type': 'application/json', ...(next.headers ?? {}) },
    });
  };
  return { fetchImpl, calls };
}

const LOGIN = { status: 200, headers: { 'Set-Cookie': 'n8n-auth=session; Path=/; HttpOnly' } };
const KEY = { status: 200, body: { data: { rawApiKey: 'n8n_api_key_value' } } };

describe('n8n-bootstrap', () => {
  it('новый n8n: владелец, вход, ключ с узкими правами и сроком в год', async () => {
    const { fetchImpl, calls } = fake([{ status: 200 }, LOGIN, KEY]);
    const result = await bootstrapN8n({
      baseUrl: 'http://ketner-n8n:5678/',
      email: 'owner@example.com',
      password: PASSWORD,
      fetchImpl,
      now: NOW,
    });
    assert.deepEqual(result, { apiKey: 'n8n_api_key_value', ownerCreated: true });
    assert.deepEqual(
      calls.map((call) => `${call.method} ${call.url}`),
      [
        'POST http://ketner-n8n:5678/rest/owner/setup',
        'POST http://ketner-n8n:5678/rest/login',
        'POST http://ketner-n8n:5678/rest/api-keys',
      ],
    );
    assert.equal(calls[2].headers.Cookie, 'n8n-auth=session');
    assert.deepEqual(calls[2].body, {
      label: 'ketner-ai 2026-12-03 00:00:00',
      expiresAt: NOW / 1000 + 365 * 24 * 60 * 60,
      scopes: KETNER_SCOPES,
    });
  });

  it('права: без update, execute, чтения учётных данных и прав на пользователей', () => {
    for (const scope of KETNER_SCOPES) {
      assert.match(scope, /^(workflow|credential|execution):/);
    }
    assert.ok(KETNER_SCOPES.includes('credential:update'));
    for (const forbidden of [
      'workflow:update',
      'workflow:execute',
      'credential:read',
      'credential:list',
    ]) {
      assert.ok(!KETNER_SCOPES.includes(forbidden), forbidden);
    }
  });

  it('n8n ещё запускается: ждёт, пока /rest перестанет отвечать 404', async () => {
    const { fetchImpl, calls } = fake([
      { status: 404 },
      { status: 404 },
      { status: 200 },
      LOGIN,
      KEY,
    ]);
    const result = await bootstrapN8n({
      baseUrl: 'http://ketner-n8n:5678',
      email: 'owner@example.com',
      password: PASSWORD,
      fetchImpl,
      now: NOW,
      sleep: async () => {},
    });
    assert.equal(result.ownerCreated, true);
    assert.equal(calls.length, 5);
  });

  it('владелец уже есть: только вход и новый ключ', async () => {
    const { fetchImpl } = fake([{ status: 400 }, LOGIN, KEY]);
    const result = await bootstrapN8n({
      baseUrl: 'http://ketner-n8n:5678',
      email: 'owner@example.com',
      password: PASSWORD,
      fetchImpl,
      now: NOW,
    });
    assert.equal(result.ownerCreated, false);
  });

  it('неверный пароль — понятная ошибка без пароля', async () => {
    const { fetchImpl } = fake([{ status: 400 }, { status: 401 }]);
    await assert.rejects(
      bootstrapN8n({
        baseUrl: 'http://ketner-n8n:5678',
        email: 'owner@example.com',
        password: PASSWORD,
        fetchImpl,
      }),
      (error) =>
        error instanceof BootstrapError &&
        /почта или пароль не те/.test(error.message) &&
        !error.message.includes(PASSWORD),
    );
  });

  it('n8n не отвечает — подсказка про N8N_BASE_URL', async () => {
    const { fetchImpl } = fake([new TypeError('fetch failed')]);
    await assert.rejects(
      bootstrapN8n({
        baseUrl: 'http://ketner-n8n:5678',
        email: 'owner@example.com',
        password: PASSWORD,
        fetchImpl,
      }),
      /Проверьте N8N_BASE_URL/,
    );
  });
});
