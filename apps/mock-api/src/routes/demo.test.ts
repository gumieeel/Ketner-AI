import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { createDemoRouter, DEMO_LIMITS, type DemoRouterDeps } from './demo.js';

// Демо-агенты (docs/DEMO_AGENTS.md): без входа, только гостевой (бесплатный) путь шлюза, лимиты,
// ничего не хранится. Модель не вызывается — шлюз подменён.

type Reply = (request: GatewayRequest, callbacks: GatewayStreamCallbacks) => void;

function fakeGateway(reply: Reply = (_r, cb) => cb.onDelta('Стрижка стоит 9 000 ₸.')) {
  const calls: GatewayRequest[] = [];
  return {
    calls,
    gateway: {
      stream: async (request: GatewayRequest, callbacks: GatewayStreamCallbacks) => {
        calls.push(request);
        reply(request, callbacks);
      },
    } as unknown as DemoRouterDeps['gateway'],
  };
}

async function serve(deps: DemoRouterDeps) {
  const app = express();
  app.use(express.json());
  app.use('/api/demo', createDemoRouter({ enabled: true, ...deps }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/demo`;
  const post = (id: string, body: unknown) =>
    fetch(`${base}/agents/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { base, post, close: () => new Promise((resolve) => server.close(resolve)) };
}

const ask = (content: string, language: 'ru' | 'en' = 'ru') => ({
  language,
  messages: [{ role: 'user', content }],
});

test('демо: каталог без настроек; ответ — гостевой путь шлюза, бесплатно, без меток и рассуждений', async (t) => {
  const fake = fakeGateway((_request, callbacks) => {
    callbacks.onDelta('<think>надо ответить</think>Можно записаться на завтра.\n[[CONTACT]]');
    callbacks.onDone({} as never);
  });
  const server = await serve({ gateway: fake.gateway });
  t.after(() => server.close());

  const catalog = await fetch(`${server.base}/agents?language=en`);
  assert.equal(catalog.headers.get('cache-control'), 'no-store');
  const { agents } = (await catalog.json()) as { agents: Array<Record<string, unknown>> };
  assert.equal(agents.length, 6);
  assert.equal(agents[0]?.name, 'Lavender Salon (demo)');
  assert.equal('config' in agents[0]!, false);

  const response = await server.post('beauty', ask('Хочу записаться'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    reply: 'Можно записаться на завтра.',
    offerContact: true,
  });
  const call = fake.calls[0]!;
  assert.equal(call.isAnonymous, true);
  assert.equal(call.userPlan, 'free');
  assert.equal(call.modelId, 'auto');
  assert.match(call.userId, /^guest_demo_[a-f0-9]{24}$/);
  // Адрес целиком: «127» случайно встречается и в самом хэше.
  assert.doesNotMatch(call.userId, /127\.0\.0\.1|::1/);
  assert.equal(call.assistant?.replaceSystemPrompt, true);
  assert.equal(call.assistant?.maxChargeUsd, 0);
  assert.equal(call.assistant?.maxOutputTokens, DEMO_LIMITS.replyTokens);
  assert.match(call.assistant?.instructions ?? '', /Это демонстрация на сайте Ketner AI/);
  assert.match(call.assistant?.instructions ?? '', /Салон «Лаванда» \(демо\)/);
  assert.deepEqual(call.messages, [{ role: 'user', content: 'Хочу записаться' }]);
});

test('демо: проверка запроса — неизвестный агент, длина, порядок, лишние поля', async (t) => {
  const fake = fakeGateway();
  const server = await serve({ gateway: fake.gateway });
  t.after(() => server.close());

  assert.equal((await server.post('casino', ask('Привет'))).status, 404);
  for (const body of [
    ask('x'.repeat(DEMO_LIMITS.chars + 1)),
    { language: 'ru', messages: [] },
    { language: 'ru', messages: [{ role: 'assistant', content: 'Здравствуйте' }] },
    { language: 'de', messages: [{ role: 'user', content: 'Hallo' }] },
    { ...ask('Привет'), admin: true },
    {
      language: 'ru',
      messages: Array.from({ length: DEMO_LIMITS.messages + 1 }, (_, index) => ({
        role: index % 2 ? 'assistant' : 'user',
        content: 'вопрос',
      })),
    },
  ]) {
    assert.equal(
      (await server.post('beauty', body)).status,
      400,
      JSON.stringify(body).slice(0, 80),
    );
  }
  assert.equal(fake.calls.length, 0);
});

test('демо: лимит с адреса за 10 минут и потолок сервиса за сутки', async (t) => {
  const fake = fakeGateway();
  const server = await serve({ gateway: fake.gateway });
  t.after(() => server.close());
  for (let index = 0; index < DEMO_LIMITS.perAddress10Min; index += 1) {
    assert.equal((await server.post('clinic', ask(`Вопрос ${index}`))).status, 200);
  }
  const limited = await server.post('clinic', ask('Ещё'));
  assert.equal(limited.status, 429);
  assert.equal(((await limited.json()) as { error: { code: string } }).error.code, 'rate_limited');

  let now = Date.parse('2026-12-17T10:00:00Z');
  const daily = await serve({ gateway: fakeGateway().gateway, dailyLimit: 2, now: () => now });
  t.after(() => daily.close());
  assert.equal((await daily.post('shop', ask('1'))).status, 200);
  assert.equal((await daily.post('shop', ask('2'))).status, 200);
  const over = await daily.post('shop', ask('3', 'en'));
  assert.equal(over.status, 429);
  const body = (await over.json()) as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'demo_daily_limit');
  assert.match(body.error.message, /demo is busy/);
  now = Date.parse('2026-12-18T00:00:01Z');
  assert.equal((await daily.post('shop', ask('4'))).status, 200);
});

test('демо: тот же первый вопрос — из памяти сутки, без модели и суточного потолка; продолжение разговора — моделью', async (t) => {
  let now = Date.parse('2026-12-28T10:00:00Z');
  const fake = fakeGateway((_request, callbacks) =>
    callbacks.onDelta(`Ответ ${fake.calls.length}\n[[CONTACT]]`),
  );
  const server = await serve({ gateway: fake.gateway, dailyLimit: 4, now: () => now });
  t.after(() => server.close());
  const reply = async (id: string, body: unknown) => (await server.post(id, body)).json();

  const first = await reply('beauty', ask('Сколько стоит стрижка?'));
  assert.deepEqual(first, { reply: 'Ответ 1', offerContact: true });
  assert.deepEqual(await reply('beauty', ask('  сколько  стоит стрижка ')), first);
  assert.equal(fake.calls.length, 1);

  // Другая ниша, другой язык и вопрос внутри разговора — отдельные ответы.
  await reply('clinic', ask('Сколько стоит стрижка?'));
  await reply('beauty', ask('Сколько стоит стрижка?', 'en'));
  await reply('beauty', {
    language: 'ru',
    messages: [
      { role: 'user', content: 'Привет' },
      { role: 'assistant', content: 'Здравствуйте!' },
      { role: 'user', content: 'Сколько стоит стрижка?' },
    ],
  });
  assert.equal(fake.calls.length, 4);

  // Потолок сервиса выбран: известный вопрос отвечает, новый — нет.
  assert.deepEqual(await reply('beauty', ask('Сколько стоит стрижка?')), first);
  assert.equal((await server.post('beauty', ask('Где вы находитесь?'))).status, 429);

  now += 24 * 60 * 60_000;
  assert.deepEqual(await reply('beauty', ask('Сколько стоит стрижка?')), {
    reply: 'Ответ 5',
    offerContact: true,
  });
});

test('демо: сбой модели или пустой ответ — 502 «занято»; выключено или нет шлюза — 503', async (t) => {
  const failing = await serve({
    gateway: fakeGateway((_r, cb) => cb.onError({ code: 'provider_error', message: 'секрет' }))
      .gateway,
  });
  t.after(() => failing.close());
  const response = await failing.post('fitness', ask('Сколько стоит?'));
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.match(text, /demo_busy/);
  assert.doesNotMatch(text, /секрет/);

  const empty = await serve({
    gateway: fakeGateway((_r, cb) => cb.onDelta('<think>…</think>')).gateway,
  });
  t.after(() => empty.close());
  assert.equal((await empty.post('repair', ask('Сроки?'))).status, 502);

  const off = await serve({ gateway: fakeGateway().gateway, enabled: false });
  t.after(() => off.close());
  assert.equal((await fetch(`${off.base}/agents`)).status, 503);
  const none = await serve({});
  t.after(() => none.close());
  assert.equal((await none.post('beauty', ask('Привет'))).status, 503);
});
