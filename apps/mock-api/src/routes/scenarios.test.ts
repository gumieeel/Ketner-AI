import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import type { Solution, SolutionVersion } from '../builder/types.js';
import type { Analysis, Opportunity } from '../discovery/types.js';
import { REQUEST_CHARS } from '../scenarios/build.js';
import { STARTER_IDS, starterScenario } from '../scenarios/starters.js';
import { scenariosEnabledFor, scenariosMode } from '../scenarios/switch.js';
import { startTestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import { DRAFTS_PER_MINUTE, createScenariosRouter } from './scenarios.js';

/** Сборка сценария по HTTP (docs/CORE_V3.md, раздел 3); модель — подделка. */

const WORDS = 'заявки с сайта — в таблицу и мне';
type Refusal = { error: { code: string } };
type Draft = {
  scenario: { spec: unknown; described: { steps: unknown[] }; connections: string[] } | null;
  cannot: unknown[];
  question: unknown;
};

async function setup(t: test.TestContext) {
  const state = {
    enabled: true,
    now: 0,
    reply: JSON.stringify({ scenario: starterScenario('site_leads'), cannot: [], question: null }),
  };
  const requests: GatewayRequest[] = [];
  const solutions = [
    { id: 'sol-a', ownerId: 'u-a', name: 'Салон', currentVersion: 3 },
    { id: 'sol-b', ownerId: 'u-b', name: 'Чужой', currentVersion: 1 },
  ] as Solution[];
  const analyses = [
    { id: 'an-new', ownerId: 'u-a', status: 'discovering' },
    { id: 'an-a', ownerId: 'u-a', status: 'ready' },
    { id: 'an-b', ownerId: 'u-b', status: 'ready' },
  ] as Analysis[];
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createScenariosRouter({
      enabledFor: () => state.enabled,
      now: () => state.now,
      gateway: () => ({
        async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
          requests.push(request);
          callbacks.onDelta(state.reply);
          callbacks.onDone({
            inputTokens: 1,
            outputTokens: 1,
            source: 'provider',
            finishReason: 'stop',
            canContinue: false,
            selectedModel: { id: 'ketner-pro', name: 'pro' },
            costUsd: 0.001,
            creditsUsd: 0,
          });
        },
      }),
      solutions: () => ({
        getSolution: async (ownerId, id) =>
          solutions.find((item) => item.ownerId === ownerId && item.id === id) ?? null,
        getVersion: async (ownerId, id, number) =>
          ownerId === 'u-a' && id === 'sol-a' && number === 3
            ? ({ config: { purpose: 'Запись на стрижку' } } as SolutionVersion)
            : null,
      }),
      analyses: () => ({
        get: async (ownerId, id) =>
          analyses.find((item) => item.ownerId === ownerId && item.id === id) ?? null,
        list: async (ownerId) => analyses.filter((item) => item.ownerId === ownerId),
        opportunities: async (ownerId, id) => [
          {
            id: `${id}-o`,
            ownerId,
            title: `По анализу ${id}`,
            priority: 1,
            feasibility: { status: 'ready', blockers: [], available: [] },
            flow: {
              trigger: 'т',
              steps: [],
              result: 'р',
              event: 'form.submitted',
              actions: ['owner.notify'],
            },
          } as unknown as Opportunity,
        ],
      }),
      callerOf: (userId) =>
        userId === 'gone' ? null : { userId, plan: 'free', isVip: false, anonymous: false },
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}/scenarios`;
  const headers = (user?: string) => ({
    'Content-Type': 'application/json',
    ...(user ? { 'x-user': user } : {}),
  });
  return {
    state,
    requests,
    draft: (body: unknown, user: string | undefined = 'u-a') =>
      fetch(`${base}/draft`, {
        method: 'POST',
        headers: headers(user),
        body: JSON.stringify(body),
      }),
    suggested: async (query = '', user = 'u-a') => {
      const response = await fetch(`${base}/suggested${query}`, { headers: headers(user) });
      return ((await response.json()) as { suggested: Array<{ id: string }> }).suggested;
    },
    starters: (query = '', user?: string) =>
      fetch(`${base}/starters${query}`, { headers: headers(user) }),
  };
}

test('выключатель: по умолчанию и при опечатке закрыто; пилот — только список', () => {
  for (const value of [undefined, '', 'yes', 'true', 'off'])
    assert.equal(scenariosMode(value), 'off');
  assert.equal(scenariosMode(' ON '), 'on');
  assert.equal(scenariosEnabledFor('u-a', 'off', ['u-a']), false);
  assert.equal(scenariosEnabledFor('u-a', 'pilot', ['u-a']), true);
  assert.equal(scenariosEnabledFor('u-b', 'pilot', ['u-a']), false);
  assert.equal(scenariosEnabledFor('u-b', 'on', []), true);
});

test('настоящий сервер: гостю 401; без SCENARIOS — 503; включено — сборка доходит до шлюза', async (t) => {
  assert.equal(process.env.SCENARIOS, undefined);
  const server = await startTestServer();
  t.after(() => {
    delete process.env.SCENARIOS;
    server.close();
  });
  const url = `${server.baseUrl}/api/scenarios`;
  assert.equal((await fetch(`${url}/starters`)).status, 401);

  const signup = await signupAndVerify(server.baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'scenarios@example.com', password: 'password123', name: 'U' }),
  });
  const { token } = (await signup.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${url}/starters`, { headers })).status, 503);

  process.env.SCENARIOS = 'on';
  const draft = await fetch(`${url}/draft`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ request: WORDS }),
  });
  assert.equal(draft.status, 200, await draft.clone().text());
  assert.ok(((await draft.json()) as Draft).scenario);
});

test('закрыто — 503 без вызова модели', async (t) => {
  const { state, draft, starters, requests } = await setup(t);
  state.enabled = false;
  const response = await draft({ request: WORDS });
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as Refusal).error.code, 'feature_unavailable');
  assert.equal((await starters('', 'u-a')).status, 503);
  assert.equal(requests.length, 0);
});

test('готовые сценарии: все пять, на языке владельца', async (t) => {
  const { starters } = await setup(t);
  const read = async (query: string) =>
    ((await (await starters(query, 'u-a')).json()) as { starters: Array<{ id: string }> }).starters;
  const ru = await read('');
  assert.deepEqual(
    ru.map((item) => item.id),
    [...STARTER_IDS],
  );
  assert.notDeepEqual(await read('?language=en'), ru);
});

test('сборка: сценарий, шаги словами и нужные подключения; дело агента — в запросе', async (t) => {
  const { draft, requests } = await setup(t);
  const response = await draft({ request: WORDS, agentId: 'sol-a' });
  assert.equal(response.status, 200);
  const body = (await response.json()) as Draft;
  assert.deepEqual(body.scenario!.spec, starterScenario('site_leads'));
  assert.ok(body.scenario!.described.steps.length > 0);
  assert.ok(body.scenario!.connections.length > 0);
  assert.equal(requests[0]!.userId, 'u-a');
  assert.match(String(requests[0]!.messages.at(-1)!.content), /Запись на стрижку/);
});

test('правка: текущий сценарий проверяется до модели', async (t) => {
  const { draft, requests } = await setup(t);
  const broken = { ...starterScenario('site_leads'), steps: [{ key: 'x', do: 'http.request' }] };
  const refused = await draft({ request: 'убери бюджет', current: broken });
  assert.equal(refused.status, 400);
  assert.equal(((await refused.json()) as Refusal).error.code, 'invalid_scenario');
  assert.equal(requests.length, 0);
  assert.equal(
    (await draft({ request: 'убери бюджет', current: starterScenario('site_leads') })).status,
    200,
  );
  assert.match(String(requests[0]!.messages.at(-1)!.content), /<current_scenario>/);
});

test('чужой агент — 404, без аккаунта — 401, плохой запрос — 400; модель не вызвана', async (t) => {
  const { draft, requests } = await setup(t);
  assert.equal((await draft({ request: WORDS, agentId: 'sol-b' })).status, 404);
  assert.equal((await draft({ request: WORDS }, 'gone')).status, 401);
  assert.equal((await draft({ request: '' })).status, 400);
  assert.equal((await draft({ request: 'я'.repeat(REQUEST_CHARS + 1) })).status, 400);
  assert.equal((await draft({ request: WORDS, approve: true })).status, 400);
  assert.equal(requests.length, 0);
});

test('модель не справилась — честный отказ без её текста', async (t) => {
  const { state, draft } = await setup(t);
  state.reply = 'секретный мусор';
  const response = await draft({ request: WORDS });
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.match(text, /draft_failed/);
  assert.doesNotMatch(text, /мусор/);
});

test('частота: сверх лимита — 429, у другого владельца свой счёт, через минуту снова можно', async (t) => {
  const { state, draft } = await setup(t);
  for (let index = 0; index < DRAFTS_PER_MINUTE; index += 1) {
    assert.equal((await draft({ request: WORDS })).status, 200);
  }
  assert.equal((await draft({ request: WORDS })).status, 429);
  assert.equal((await draft({ request: WORDS }, 'u-b')).status, 200);
  state.now = 61_000;
  assert.equal((await draft({ request: WORDS })).status, 200);
});

test('по анализу: последний готовый или указанный; чужой не виден; модель не вызывается', async (t) => {
  const { suggested, requests } = await setup(t);
  const ids = async (query?: string, user?: string) =>
    (await suggested(query, user)).map((item) => item.id);
  assert.deepEqual(await ids(), ['an-a-o'], 'незаконченный пропущен');
  assert.deepEqual(await ids('?analysis=an-b'), [], 'чужой анализ');
  assert.deepEqual(await ids('?analysis=an-b', 'u-b'), ['an-b-o']);
  assert.deepEqual(await ids('', 'u-c'), []);
  assert.equal(requests.length, 0);
});
