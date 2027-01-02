import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { FAKE_AMOCRM_HOST } from '../testing/fake-amocrm.js';
import { NOTION_FIELDS, OWNER, createN8nTemplatesHarness } from '../testing/n8n-templates.js';
import { N8nAdapter } from './adapter.js';
import { N8N_TEMPLATES, loadTemplateDefinition } from './catalogue.js';
import { DirectEngine } from './direct.js';
import { setGmailTemplateForTests } from './google-switch.js';
import { deleteOrQueue, memoryPurgeQueue } from './purge.js';
import { automationEngine, n8nHealthy } from './runtime.js';

interface Sent {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
  body: unknown;
}

/** Сервис клиента: записывает запросы и отвечает по очереди. */
function service(...answers: Array<Response | Error>) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    sent.push({
      url: String(input),
      init,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    });
    const answer = answers.shift();
    if (!answer) throw new Error('лишний запрос');
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof fetch;
  return { sent, logs, engine: new DirectEngine({ fetchImpl, log: (line) => logs.push(line) }) };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const PAGE_ID = '11111111-2222-4333-8444-555555555555';
const run = (engine: DirectEngine, templateId: string, payload: unknown) =>
  engine.runWebhook('', '', payload, { templateId, accessToken: 'token-1' });

const PAYLOADS: Record<string, unknown> = {
  lead_to_notion: { leadId: 'l1', page: { parent: { database_id: 'db' } } },
  lead_to_google_calendar: {
    leadId: 'l1',
    calendarId: 'a b@group.calendar.google.com',
    event: { summary: 'Связаться' },
  },
  lead_to_gmail_confirmation: { leadId: 'l1', raw: 'cmF3' },
  lead_to_amocrm: {
    leadId: 'l1',
    host: FAKE_AMOCRM_HOST,
    lead: { name: 'Заявка K-l1' },
    note: 'Вопрос',
  },
};

describe('шаблоны без n8n: запрос делает сам Ketner', () => {
  it('каждый шаблон каталога выполняется и ходит туда же, куда его процесс n8n', async () => {
    for (const spec of N8N_TEMPLATES) {
      const answer =
        spec.id === 'lead_to_amocrm'
          ? [json(200, [{ id: 77 }]), json(200, {})]
          : [json(200, { id: PAGE_ID })];
      const s = service(...answer);
      const outcome = await run(s.engine, spec.id, PAYLOADS[spec.id]);
      assert.equal(outcome.kind, 'ok', spec.id);
      const text = JSON.stringify(loadTemplateDefinition(spec));
      const url = new URL(s.sent[0]!.url);
      // Адрес из шаблона: сервис с постоянным адресом — целиком, amoCRM — путь (хост у каждого свой).
      const fixed =
        spec.id === 'lead_to_amocrm'
          ? url.pathname
          : spec.id === 'lead_to_google_calendar'
            ? 'https://www.googleapis.com/calendar/v3/calendars/'
            : s.sent[0]!.url;
      assert.ok(text.includes(fixed), `${spec.id}: ${fixed}`);
      assert.equal(s.sent[0]!.headers.Authorization, 'Bearer token-1');
      // Токен клиента не уходит по переадресации.
      assert.equal(s.sent[0]!.init.redirect, 'manual');
      assert.ok(s.sent[0]!.init.signal, 'есть предел ожидания');
    }
  });

  it('Notion: тело страницы без обёртки, версия API, ссылка — id страницы', async () => {
    const s = service(json(200, { id: PAGE_ID }));
    assert.deepEqual(await run(s.engine, 'lead_to_notion', PAYLOADS.lead_to_notion), {
      kind: 'ok',
      ref: PAGE_ID,
    });
    assert.equal(s.sent[0]!.headers['Notion-Version'], '2022-06-28');
    assert.deepEqual(s.sent[0]!.body, { parent: { database_id: 'db' } });
  });

  it('Календарь: id календаря в адресе закодирован', async () => {
    const s = service(json(200, { id: 'ev1' }));
    await run(s.engine, 'lead_to_google_calendar', PAYLOADS.lead_to_google_calendar);
    assert.equal(
      s.sent[0]!.url,
      'https://www.googleapis.com/calendar/v3/calendars/a%20b%40group.calendar.google.com/events',
    );
  });

  it('amoCRM: сделка, затем примечание к ней; сбой примечания сделку не повторяет', async () => {
    const s = service(json(200, [{ id: 77 }]), json(500, {}));
    assert.deepEqual(await run(s.engine, 'lead_to_amocrm', PAYLOADS.lead_to_amocrm), {
      kind: 'ok',
      ref: '77',
    });
    assert.deepEqual(s.sent[0]!.body, [{ name: 'Заявка K-l1' }]);
    assert.equal(s.sent[1]!.url, `https://${FAKE_AMOCRM_HOST}/api/v4/leads/notes`);
    assert.deepEqual(s.sent[1]!.body, [
      { entity_id: 77, note_type: 'common', params: { text: 'Вопрос' } },
    ]);
    assert.equal(s.logs.length, 1);
    assert.ok(!/Вопрос|token-1/.test(s.logs[0]!), 'ни заявки, ни токена в логе');
  });

  it('amoCRM: принято без id сделки — исход неизвестен, дальше сверка, а не повтор', async () => {
    const s = service(json(200, { accepted: true }));
    assert.deepEqual(await run(s.engine, 'lead_to_amocrm', PAYLOADS.lead_to_amocrm), {
      kind: 'unknown',
      reason: 'bad_response',
    });
  });

  it('чужой адрес amoCRM, незнакомый шаблон, данные не той формы — запроса нет', async () => {
    const s = service();
    for (const [id, payload] of [
      ['lead_to_amocrm', { ...(PAYLOADS.lead_to_amocrm as object), host: 'evil.example' }],
      ['lead_to_amocrm', { ...(PAYLOADS.lead_to_amocrm as object), host: 'a.amocrm.ru/@evil' }],
      ['lead_to_slack', PAYLOADS.lead_to_notion],
      ['lead_to_notion', {}],
      ['lead_to_notion', null],
    ] as const) {
      assert.deepEqual(await run(s.engine, id, payload), {
        kind: 'failed',
        code: 'forbidden',
        status: null,
      });
    }
    assert.equal(s.sent.length, 0);
  });

  it('отказ сервиса — код и статус, у Google ещё причина', async () => {
    const cases: Array<[number, unknown, object]> = [
      [401, {}, { code: 'auth', status: 401 }],
      [404, {}, { code: 'not_found', status: 404 }],
      [400, { message: 'текст с данными' }, { code: 'validation', status: 400 }],
      [429, {}, { code: 'rate_limit', status: 429 }],
      [502, 'не json', { code: 'provider_5xx', status: 502 }],
      [
        403,
        { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
        { code: 'auth', status: 403, reason: 'rateLimitExceeded' },
      ],
    ];
    for (const [status, body, expected] of cases) {
      const s = service(json(status, body));
      assert.deepEqual(
        await run(s.engine, 'lead_to_google_calendar', PAYLOADS.lead_to_google_calendar),
        { kind: 'failed', ...expected },
      );
    }
  });

  it('соединения не было — повтор безопасен; оборвалось или не дождались — исход неизвестен', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED' },
    });
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const slow = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    const s = service(refused, reset, slow);
    const next = () => run(s.engine, 'lead_to_notion', PAYLOADS.lead_to_notion);
    assert.deepEqual(await next(), { kind: 'unavailable' });
    assert.deepEqual(await next(), { kind: 'unknown', reason: 'network' });
    assert.deepEqual(await next(), { kind: 'unknown', reason: 'timeout' });
  });
});

describe('шаблоны без n8n: настоящий HTTP', () => {
  let answer: (request: IncomingMessage, response: ServerResponse) => void = () => undefined;
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.url ?? '');
    request.resume().on('end', () => answer(request, response));
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  const engineFor = async (timeoutMs: number) => {
    if (!server.listening) await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    return new DirectEngine({
      timeoutMs,
      fetchImpl: ((input: string, init?: RequestInit) =>
        fetch(
          input.replace('https://api.notion.com', `http://127.0.0.1:${port}`),
          init,
        )) as typeof fetch,
    });
  };

  it('переадресация не выполняется, ответ дольше предела — исход неизвестен', async () => {
    const engine = await engineFor(200);
    answer = (_request, response) => response.writeHead(307, { Location: '/evil' }).end();
    assert.deepEqual(await run(engine, 'lead_to_notion', PAYLOADS.lead_to_notion), {
      kind: 'failed',
      code: 'provider_other',
      status: 307,
    });
    assert.deepEqual(seen, ['/v1/pages']);
    answer = () => undefined;
    assert.deepEqual(await run(engine, 'lead_to_notion', PAYLOADS.lead_to_notion), {
      kind: 'unknown',
      reason: 'timeout',
    });
  });

  it('ответ начался и не закончился: статус есть, запись не повторяется', async () => {
    const engine = await engineFor(200);
    answer = (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write('{"id":');
    };
    assert.deepEqual(await run(engine, 'lead_to_notion', PAYLOADS.lead_to_notion), {
      kind: 'ok',
      ref: null,
    });
  });
});

describe('шаблоны без n8n: весь путь заявки', () => {
  it('подключить Notion, включить, заявка ушла токеном подключения; снять и отключить', async () => {
    const s = service(json(200, { id: PAGE_ID }));
    const h = createN8nTemplatesHarness(undefined, s.engine);
    const connection = await h.connect();
    assert.match(connection.n8nCredentialId!, /^direct-[0-9a-f-]{36}$/);
    const deployment = await h.enable();
    assert.equal(deployment.status, 'active');
    const lead = await h.lead();
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    assert.equal(s.sent.length, 1);
    assert.equal(
      s.sent[0]!.headers.Authorization,
      `Bearer ${h.connections.tokensOf(connection.id)!.accessToken}`,
    );
    assert.ok(JSON.stringify(s.sent[0]!.body).includes(NOTION_FIELDS.databaseId));
    await h.notionConnections.disconnect(OWNER, connection.id);
    assert.equal(h.deployments.get(deployment.id)?.status, 'removed');
    assert.equal(await h.purge.size(), 0);
    assert.equal(h.n8n.calls.length, 0);
  });

  it('Notion ответил 401: новая пара, повтор уже с новым токеном', async () => {
    const s = service(json(401, {}), json(200, { id: PAGE_ID }));
    const h = createN8nTemplatesHarness(undefined, s.engine);
    const connection = await h.connect();
    const deployment = await h.enable();
    const before = h.connections.tokensOf(connection.id)!.accessToken;
    const lead = await h.lead();
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
    const fresh = h.connections.tokensOf(connection.id)!.accessToken;
    assert.notEqual(fresh, before);
    assert.deepEqual(
      s.sent.map((item) => item.headers.Authorization),
      [`Bearer ${before}`, `Bearer ${fresh}`],
    );
  });

  it('Google Календарь и amoCRM — тем же путём', async () => {
    const s = service(json(200, { id: 'ev1' }), json(200, [{ id: 501 }]), json(200, {}));
    const h = createN8nTemplatesHarness(undefined, s.engine);
    await h.connectGoogle();
    const calendar = await h.enableCalendar();
    const first = await h.lead();
    assert.equal((await h.latest(calendar.id, first.id))?.status, 'committed');
    assert.match(s.sent[0]!.url, /^https:\/\/www\.googleapis\.com\/calendar\/v3\/calendars\//);
    await h.service.disable(OWNER, calendar.id);
    await h.connectAmocrm();
    const amocrm = await h.enableAmocrm();
    const second = await h.lead();
    assert.equal((await h.latest(amocrm.id, second.id))?.status, 'committed');
    assert.equal(s.sent[1]!.url, `https://${FAKE_AMOCRM_HOST}/api/v4/leads/complex`);
    assert.equal(s.sent.length, 3);
  });
});

describe('шаблоны без n8n: письмо клиенту', () => {
  after(() => setGmailTemplateForTests(null));

  it('Gmail 401 — письмо не принято: новый токен и один повтор, письмо уходит один раз', async () => {
    setGmailTemplateForTests(true);
    const s = service(json(401, {}), json(200, { id: 'msg1' }));
    const h = createN8nTemplatesHarness(undefined, s.engine);
    await h.connectGoogle();
    const deployment = await h.enableGmail();
    const lead = await h.lead({ contact: 'anna@example.com' });
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
    assert.equal(s.sent.length, 2);
    assert.notEqual(s.sent[0]!.headers.Authorization, s.sent[1]!.headers.Authorization);
  });
});

describe('кто выполняет шаблоны', () => {
  const n8n = { N8N_BASE_URL: 'http://ketner-n8n:5678', N8N_API_KEY: 'k' };

  it('по умолчанию — сам Ketner, даже если адрес n8n ещё задан; n8n — только по AUTOMATION_ENGINE', async () => {
    assert.ok(automationEngine({}) instanceof DirectEngine);
    assert.ok(automationEngine(n8n) instanceof DirectEngine);
    assert.ok(automationEngine({ ...n8n, AUTOMATION_ENGINE: 'n8n' }) instanceof N8nAdapter);
    assert.equal(automationEngine({ AUTOMATION_ENGINE: 'n8n' }), null);
    // Остановленный n8n не проверяется и не будит владельца оповещением.
    assert.equal(await n8nHealthy(n8n), null);
  });

  it('прежние объекты n8n остаются в очереди очистки, свои удаляются сразу', async () => {
    const engine = new DirectEngine();
    const queue = memoryPurgeQueue();
    const drop = (kind: 'workflow' | 'credential', id: string) =>
      deleteOrQueue(engine, queue, kind, id, 'connection_deleted', () => undefined);
    assert.equal(await drop('credential', 'oldCred1'), false);
    assert.equal(await drop('workflow', 'oldFlow1'), false);
    assert.equal(await drop('credential', await engine.createCredential()), true);
    assert.equal(await drop('workflow', await engine.createWorkflow()), true);
    assert.deepEqual([...queue.items.keys()], ['credential:oldCred1', 'workflow:oldFlow1']);
  });
});
