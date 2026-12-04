import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  N8nAdapter,
  N8nApiError,
  RETRYABLE_FAILURES,
  failureCodeForStatus,
  n8nConfigFromEnv,
  type RunOutcome,
} from './adapter.js';

const CONFIG = { baseUrl: 'http://ketner-n8n:5678', apiKey: 'n8n-api-key-for-tests' };
const SECRET = 'webhook-secret-for-tests-0123456789abcdef';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error('лишний запрос');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { impl, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function adapter(responses: (Response | Error)[]) {
  const fake = fakeFetch(responses);
  return {
    n8n: new N8nAdapter(CONFIG, { fetchImpl: fake.impl, sleep: async () => {} }),
    calls: fake.calls,
  };
}

function connectionError(code: string): Error {
  return Object.assign(new TypeError('fetch failed'), { cause: { code } });
}

describe('n8n: настройки из окружения', () => {
  it('без адреса или ключа n8n нет', () => {
    assert.equal(n8nConfigFromEnv({}), null);
    assert.equal(n8nConfigFromEnv({ N8N_BASE_URL: 'http://ketner-n8n:5678' }), null);
    assert.equal(n8nConfigFromEnv({ N8N_API_KEY: 'k' }), null);
    assert.equal(n8nConfigFromEnv({ N8N_BASE_URL: 'ketner-n8n', N8N_API_KEY: 'k' }), null);
    assert.equal(
      n8nConfigFromEnv({ N8N_BASE_URL: 'http://ketner-n8n:5678/rest', N8N_API_KEY: 'k' }),
      null,
    );
  });

  it('адрес без завершающего слеша', () => {
    assert.deepEqual(
      n8nConfigFromEnv({ N8N_BASE_URL: ' http://ketner-n8n:5678/ ', N8N_API_KEY: ' k ' }),
      { baseUrl: 'http://ketner-n8n:5678', apiKey: 'k' },
    );
  });
});

describe('n8n: API', () => {
  it('готовность — по /healthz/readiness; нет ответа — не готов', async () => {
    const ready = adapter([json(200, { status: 'ok' })]);
    assert.equal(await ready.n8n.healthy(), true);
    assert.equal(ready.calls[0]!.url, 'http://ketner-n8n:5678/healthz/readiness');
    assert.equal(await adapter([json(503, {})]).n8n.healthy(), false);
    assert.equal(await adapter([connectionError('ECONNREFUSED')]).n8n.healthy(), false);
  });

  it('учётные данные: ключ API в заголовке, id из ответа', async () => {
    const { n8n, calls } = adapter([json(200, { id: 'cred1', name: 'x' })]);
    const id = await n8n.createCredential({
      name: 'ketner-conn_1',
      type: 'notionApi',
      data: { apiKey: 'secret_notion' },
    });
    assert.equal(id, 'cred1');
    assert.equal(calls[0]!.url, 'http://ketner-n8n:5678/api/v1/credentials');
    assert.equal(calls[0]!.headers['X-N8N-API-KEY'], CONFIG.apiKey);
    assert.deepEqual(calls[0]!.body, {
      name: 'ketner-conn_1',
      type: 'notionApi',
      data: { apiKey: 'secret_notion' },
    });
  });

  it('ошибка — только код, без ключа и текста ответа', async () => {
    const { n8n } = adapter([json(401, { message: `bad key ${CONFIG.apiKey}` })]);
    await assert.rejects(
      n8n.createCredential({ name: 'n', type: 't', data: {} }),
      (error: unknown) =>
        error instanceof N8nApiError &&
        error.code === 'unauthorized' &&
        !error.message.includes(CONFIG.apiKey) &&
        !error.message.includes('bad key'),
    );
  });

  it('n8n не отвечает — unavailable; странный id — bad_response', async () => {
    await assert.rejects(
      adapter([connectionError('ECONNREFUSED')]).n8n.createWorkflow({
        name: 'w',
        nodes: [],
        connections: {},
      }),
      (error: unknown) => error instanceof N8nApiError && error.code === 'unavailable',
    );
    await assert.rejects(
      adapter([json(200, { id: '../x' })]).n8n.createWorkflow({
        name: 'w',
        nodes: [],
        connections: {},
      }),
      (error: unknown) => error instanceof N8nApiError && error.code === 'bad_response',
    );
  });

  it('процесс отправляется без лишних полей шаблона', async () => {
    const { n8n, calls } = adapter([json(200, { id: 'wf1' })]);
    await n8n.createWorkflow({
      name: 'w',
      nodes: [],
      connections: {},
      settings: { executionOrder: 'v1' },
      active: true,
      pinData: { x: 1 },
    } as never);
    assert.deepEqual(calls[0]!.body, {
      name: 'w',
      nodes: [],
      connections: {},
      settings: { executionOrder: 'v1' },
    });
  });

  it('удаление процесса: снять с публикации, в архив, удалить; 409 на любом шаге — повтор', async () => {
    const { n8n, calls } = adapter([
      json(200, {}),
      json(409, { message: 'still being unpublished' }),
      json(409, { message: 'still being unpublished' }),
      json(200, {}),
      json(409, { message: 'still being unpublished' }),
      json(200, {}),
    ]);
    await n8n.removeWorkflow('wf1');
    assert.deepEqual(
      calls.map((call) => `${call.method} ${call.url.replace(CONFIG.baseUrl, '')}`),
      [
        'POST /api/v1/workflows/wf1/deactivate',
        'POST /api/v1/workflows/wf1/archive',
        'POST /api/v1/workflows/wf1/archive',
        'POST /api/v1/workflows/wf1/archive',
        'DELETE /api/v1/workflows/wf1',
        'DELETE /api/v1/workflows/wf1',
      ],
    );
  });

  it('удаление уже удалённого — успех; бесконечный 409 — ошибка', async () => {
    await adapter([json(404, {})]).n8n.removeWorkflow('gone');
    await adapter([json(200, {}), json(404, {})]).n8n.removeWorkflow('gone');
    await adapter([json(200, {}), json(200, {}), json(404, {})]).n8n.removeWorkflow('gone');
    await adapter([json(404, {})]).n8n.deleteCredential('gone');
    await adapter([json(404, {})]).n8n.deleteExecution('gone');
    await assert.rejects(
      adapter([
        json(200, {}),
        ...Array.from({ length: 30 }, () => json(409, {})),
      ]).n8n.removeWorkflow('stuck'),
      (error: unknown) => error instanceof N8nApiError && error.code === 'conflict',
    );
  });

  it('запуски процесса — id и статус, без данных', async () => {
    const { n8n, calls } = adapter([
      json(200, {
        data: [{ id: 7, workflowId: 'wf1', status: 'error', data: { secret: 'x' } }],
      }),
    ]);
    assert.deepEqual(await n8n.listExecutions('wf1'), [
      { id: '7', workflowId: 'wf1', status: 'error' },
    ]);
    assert.match(calls[0]!.url, /\/api\/v1\/executions\?workflowId=wf1&limit=100$/);
  });
});

describe('n8n: запуск шаблона через вебхук', () => {
  async function run(response: Response | Error): Promise<{ outcome: RunOutcome; calls: Call[] }> {
    const { n8n, calls } = adapter([response]);
    return { outcome: await n8n.runWebhook('5a6b7c8d-path', SECRET, { lead: 'x' }), calls };
  }

  it('секрет — в заголовке, тело — как есть', async () => {
    const { outcome, calls } = await run(json(200, { ok: true, status: 200, ref: 'page-1' }));
    assert.deepEqual(outcome, { kind: 'ok', ref: 'page-1' });
    assert.equal(calls[0]!.url, 'http://ketner-n8n:5678/webhook/5a6b7c8d-path');
    assert.equal(calls[0]!.headers['X-Ketner-Secret'], SECRET);
    assert.equal(calls[0]!.headers['X-N8N-API-KEY'], undefined);
    assert.deepEqual(calls[0]!.body, { lead: 'x' });
  });

  it('странный ref не сохраняется', async () => {
    const { outcome } = await run(json(200, { ok: true, status: 200, ref: '<script>' }));
    assert.deepEqual(outcome, { kind: 'ok', ref: null });
  });

  const cases: [string, Response | Error, RunOutcome][] = [
    [
      '400 сервиса',
      json(200, { ok: false, status: 400 }),
      { kind: 'failed', code: 'validation', status: 400 },
    ],
    [
      '401 сервиса',
      json(200, { ok: false, status: 401 }),
      { kind: 'failed', code: 'auth', status: 401 },
    ],
    [
      '403 сервиса',
      json(200, { ok: false, status: 403 }),
      { kind: 'failed', code: 'auth', status: 403 },
    ],
    [
      '404 сервиса',
      json(200, { ok: false, status: 404 }),
      { kind: 'failed', code: 'not_found', status: 404 },
    ],
    [
      '429 сервиса',
      json(200, { ok: false, status: 429 }),
      { kind: 'failed', code: 'rate_limit', status: 429 },
    ],
    [
      '502 сервиса',
      json(200, { ok: false, status: 502 }),
      { kind: 'failed', code: 'provider_5xx', status: 502 },
    ],
    [
      'сервис без ответа',
      json(200, { ok: false, status: null }),
      { kind: 'unknown', reason: 'no_status' },
    ],
    [
      'чужой секрет',
      json(403, { ok: false, status: null, ref: null, code: 'forbidden' }),
      { kind: 'failed', code: 'forbidden', status: null },
    ],
    ['вебхук не зарегистрирован', json(404, { message: 'not registered' }), { kind: 'not_ready' }],
    ['n8n не запущен', connectionError('ECONNREFUSED'), { kind: 'unavailable' }],
    ['имя не разрешается', connectionError('ENOTFOUND'), { kind: 'unavailable' }],
    ['503 перед n8n', json(503, {}), { kind: 'unavailable' }],
    ['обрыв после отправки', connectionError('ECONNRESET'), { kind: 'unknown', reason: 'network' }],
    [
      'таймаут',
      Object.assign(new Error('timeout'), { name: 'TimeoutError' }),
      { kind: 'unknown', reason: 'timeout' },
    ],
    [
      'ошибка процесса в n8n',
      json(500, { message: 'Workflow could not be started' }),
      { kind: 'unknown', reason: 'n8n_error' },
    ],
    [
      'не JSON',
      new Response('<html>', { status: 200 }),
      { kind: 'unknown', reason: 'bad_response' },
    ],
  ];
  for (const [title, response, expected] of cases) {
    it(title, async () => {
      assert.deepEqual((await run(response)).outcome, expected);
    });
  }

  it('Ketner повторяет сам только rate_limit и provider_5xx', () => {
    assert.deepEqual([...RETRYABLE_FAILURES].sort(), ['provider_5xx', 'rate_limit']);
    assert.equal(failureCodeForStatus(422), 'validation');
    assert.equal(failureCodeForStatus(418), 'provider_other');
  });
});
