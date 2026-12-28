/** Общий запуск внутренних проверок: бюджет, кэш ответов, ранняя остановка. Моделей и сети нет. */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cachedModelFetch, evalKeySpend, runCases, runLimit, SpendGuard } from './eval-run.js';

const URL = 'https://or.test/api/v1/chat/completions';
const sse = (text: string, cost = 0.0123) =>
  `data: {"choices":[{"delta":{"content":"${text}"}}]}\n\n` +
  `data: {"choices":[],"usage":{"prompt_tokens":10,"cost":${cost}}}\n\ndata: [DONE]\n\n`;
const ask = (content: string, model = 'm') => ({
  method: 'POST',
  body: JSON.stringify({ model, messages: [{ role: 'user', content }] }),
});

test('предел прогона — не больше запрошенного и остатка за сутки и неделю', () => {
  assert.equal(runLimit(0.05, { dayUsd: 0, weekUsd: 0 }), 0.05);
  assert.ok(Math.abs(runLimit(0.3, { dayUsd: 0.4, weekUsd: 1 }) - 0.1) < 1e-9);
  assert.ok(Math.abs(runLimit(0.3, { dayUsd: 0, weekUsd: 1.99 }) - 0.01) < 1e-9);
  assert.equal(runLimit(0.05, { dayUsd: 0.7, weekUsd: 1 }), 0);
});

test('расход ключа берётся у OpenRouter; не узнать — null', async () => {
  const key = (body: unknown, status = 200) =>
    (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  const spend = await evalKeySpend(
    'https://or.test/api/v1/',
    'k',
    key({ data: { usage_daily: 0.1, usage_weekly: 0.6 } }),
  );
  assert.deepEqual(spend, { dayUsd: 0.1, weekUsd: 0.6 });
  assert.equal(await evalKeySpend('https://or.test', 'k', key({ data: {} })), null);
  assert.equal(await evalKeySpend('https://or.test', 'k', key({}, 401)), null);
});

test('кэш: тот же запрос второй раз не вызывает модель и стоит $0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-eval-cache-'));
  const stats = { hits: 0, calls: 0 };
  let answer = sse('привет');
  const inner = (async () =>
    new Response(answer, { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
  const cached = cachedModelFetch({ dir, stats, inner });
  const stored = async (count: number) => {
    for (let i = 0; i < 100 && readdirSync(dir).length < count; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return readdirSync(dir).length;
  };

  assert.match(await (await cached(URL, ask('а'))).text(), /"cost":0\.0123/);
  assert.equal(await stored(1), 1);
  const again = await (await cached(URL, ask('а'))).text();
  assert.match(again, /привет/);
  assert.match(again, /"cost":0\}/);
  assert.deepEqual(stats, { hits: 1, calls: 1 });

  // Другой вход или другая модель — новый вызов.
  await (await cached(URL, ask('б'))).text();
  await (await cached(URL, ask('а', 'другая'))).text();
  assert.equal(stats.calls, 3);
  assert.equal(await stored(3), 3);

  // `--fresh` спрашивает заново и обновляет запись.
  answer = sse('заново');
  const fresh = cachedModelFetch({ dir, stats, inner, fresh: true });
  assert.match(await (await fresh(URL, ask('а'))).text(), /заново/);
  assert.equal(stats.calls, 4);
  // Ключ доступа в файл не попадает: хранится только ответ.
  for (const name of readdirSync(dir)) {
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, name), 'utf8'))).sort(), [
      'text',
      'type',
    ]);
  }
});

test('кэш: обрыв, ошибка в потоке и отказ не сохраняются; прочие адреса идут мимо', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ketner-eval-cache-'));
  const stats = { hits: 0, calls: 0 };
  const replies = [
    new Response('data: {"choices":[{"delta":{"content":"полов'),
    new Response('data: {"error":{"code":502},"choices":[]}\n\ndata: [DONE]\n\n'),
    new Response('{"error":"limit"}', { status: 429 }),
    new Response('{"data":{}}'),
  ];
  const cached = cachedModelFetch({ dir, stats, inner: (async () => replies.shift()!) as never });
  for (let i = 0; i < 3; i += 1) await (await cached(URL, ask('а'))).text();
  await (await cached('https://or.test/api/v1/key')).text();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(stats, { hits: 0, calls: 3 });
  assert.equal(readdirSync(dir).length, 0);
});

test('прогон останавливается, когда провалов больше допустимого; порядок — как у примеров', async () => {
  const guard = new SpendGuard(1);
  const seen: number[] = [];
  const results = await runCases(
    Array.from({ length: 20 }, (_, index) => index),
    async (item) => {
      seen.push(item);
      return item;
    },
    { guard, passed: (item) => item % 2 === 0, maxFails: 2 },
  );
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5]);
  assert.equal(seen.length, 6);
  assert.match(guard.stopped!, /провалов 3, допустимо 2/);
});

test('параллельность не обрывает прогон: лишние вызовы ждут, а не падают', async () => {
  const guard = new SpendGuard(0.05);
  let most = 0;
  let active = 0;
  const results = await runCases(
    Array.from({ length: 12 }, (_, index) => index),
    async (item) => {
      const ok = guard.reserve(0.02);
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      if (ok) guard.settle(0.02, 0.001, 'x');
      return { item, ok };
    },
    { guard, passed: ({ ok }) => ok, concurrency: 6 },
  );
  assert.equal(results.length, 12);
  assert.ok(results.every(({ ok }) => ok));
  assert.equal(guard.stopped, null);
  assert.equal(most, 2);
});
