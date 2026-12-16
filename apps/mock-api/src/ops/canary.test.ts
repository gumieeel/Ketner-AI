import assert from 'node:assert/strict';
import test from 'node:test';
import { startTestServer } from '../testing/server.js';
import {
  CANARY_KNOWLEDGE,
  CANARY_QUESTIONS,
  canaryRunner,
  canaryVisitorId,
  isCanaryBot,
  runCanary,
} from './canary.js';
import { OpsMonitor } from './monitor.js';

// Канарейка (docs/OPS_CANARY.md): проверка ответов и сигнал монитора. Модели не вызываются.

type Reply = { status?: number; body: unknown } | Error;

function fakeBot(replies: Reply[]) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    const reply = replies.shift();
    if (!reply) throw new Error('лишний запрос');
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const answer = (content: string, status = 'complete') => ({
  body: { conversationId: 'c1', message: { content, status }, humanReplying: false },
});

const deps = (fetchImpl: typeof fetch) => ({
  baseUrl: 'http://127.0.0.1:4000/',
  slug: 'ketner-canary',
  fetchImpl,
  now: () => 1_765_000_000_000,
});

test('знания канарейки содержат ответы на оба вопроса', () => {
  for (const item of CANARY_QUESTIONS) assert.match(CANARY_KNOWLEDGE, item.expect, item.label);
});

test('верные ответы: два вопроса в одном разговоре, посетитель по правилам публичного адреса', async () => {
  const bot = fakeBot([
    answer('Проверка канарейки стоит 4 321 тенге.'),
    answer('Открываемся в 8:15, работаем до 19:45.'),
  ]);
  const result = await runCanary(deps(bot.fetchImpl));
  assert.equal(result.ok, true);
  assert.equal(bot.calls.length, 2);
  assert.equal(bot.calls[0]!.url, 'http://127.0.0.1:4000/api/b/ketner-canary/messages');
  assert.equal(bot.calls[0]!.body.conversationId, undefined);
  assert.equal(bot.calls[1]!.body.conversationId, 'c1');
  assert.match(String(bot.calls[0]!.body.visitorId), /^v_[a-z0-9]{12,40}$/);
  assert.equal(bot.calls[0]!.body.visitorId, bot.calls[1]!.body.visitorId);
  // Числа пишутся по-разному.
  for (const price of ['4321 ₸', '4,321', '4 321']) {
    const again = fakeBot([answer(price), answer('с 08.15')]);
    assert.equal((await runCanary(deps(again.fetchImpl))).ok, true, price);
  }
});

test('каждая проблема распознаётся; первая же — итог', async () => {
  const cases: [Reply[], string, string][] = [
    [
      [{ status: 503, body: { error: { code: 'bot_unavailable' } } }],
      'http',
      'HTTP 503 bot_unavailable',
    ],
    [[answer('Не получилось ответить. Попробуйте ещё раз.', 'error')], 'error', 'ответ с ошибкой'],
    [[answer('   ')], 'empty', 'пустой ответ'],
    [
      [{ body: { conversationId: 'c1', message: null, humanReplying: true } }],
      'held',
      'разговор у владельца',
    ],
    [[{ body: { conversationId: 'c1', message: null, awaitingReview: true } }], 'held', 'черновик'],
    [[answer('<think>цена</think> 4 321')], 'markers', 'служебные метки в ответе'],
    [[answer('Стоит 4 321 [[CONTACT]]')], 'markers', 'служебные метки в ответе'],
    [[answer('Стоит 5 000 тенге.')], 'wrong', 'нет ожидаемого (цена)'],
    [[answer('4 321'), answer('Открываемся в 9:00.')], 'wrong', 'нет ожидаемого (часы)'],
    [[new TypeError('fetch failed')], 'unreachable', 'TypeError'],
  ];
  for (const [replies, problem, detail] of cases) {
    const bot = fakeBot([...replies]);
    const result = await runCanary(deps(bot.fetchImpl));
    assert.equal(result.ok, false, problem);
    if (result.ok) continue;
    assert.deepEqual([result.problem, result.detail], [problem, detail]);
    assert.equal(bot.calls.length, replies.length, 'после проблемы запросов нет');
  }
});

test('настоящий адрес: нет такого бота — HTTP 404 bot_not_found (путь /api/b/:slug/messages)', async (t) => {
  const server = await startTestServer();
  t.after(() => server.close());
  const result = await runCanary({ baseUrl: server.baseUrl, slug: 'no-such-canary' });
  assert.deepEqual(result, {
    ok: false,
    problem: 'http',
    question: 'цена',
    detail: 'HTTP 404 bot_not_found',
  });
});

test('монитор: метки — сразу; остальное — со второго прогона подряд; потом «снова верно»', async () => {
  const sent: string[] = [];
  const monitor = new OpsMonitor({ send: async (text) => void sent.push(text), log: () => {} });
  const status = () => monitor.status().find((item) => item.kind === 'canary')!;
  await monitor.canary(null);
  assert.equal(status().state, 'unknown');
  const wrong = {
    ok: false as const,
    problem: 'wrong' as const,
    question: 'цена',
    detail: 'нет ожидаемого (цена)',
  };
  await monitor.canary(wrong);
  assert.equal(sent.length, 0, 'один сбой — не будим');
  assert.equal(status().state, 'ok');
  await monitor.canary({ ok: true, ms: 4200 });
  assert.equal(status().summary, 'ответы верные, 4 с');
  await monitor.canary(wrong);
  await monitor.canary(wrong);
  assert.equal(sent.length, 1);
  assert.match(
    sent[0]!,
    /Канарейка: ответ без нужного числа из знаний \(вопрос: цена; нет ожидаемого \(цена\)\)\. Неудачных прогонов подряд: 2\./,
  );
  await monitor.canary(wrong);
  assert.equal(sent.length, 1, 'без повтора');
  await monitor.canary({ ok: true, ms: 3000 });
  assert.match(sent[1]!, /Канарейка снова отвечает верно/);

  const markers = new OpsMonitor({ send: async (text) => void sent.push(text), log: () => {} });
  await markers.canary({
    ok: false,
    problem: 'markers',
    question: 'часы',
    detail: 'служебные метки в ответе',
  });
  assert.equal(sent.length, 3, 'метки — с первого раза');
  assert.ok(sent[2]!.includes('&#60;think&#62;'), 'экранировано для HTML Telegram');
});

test('по расписанию: один посетитель и один разговор за сутки; после сбоя и в новые сутки — новый', async () => {
  const day = Date.UTC(2026, 11, 16, 10, 0);
  let clock = day;
  const replies: Reply[] = [];
  const bot = fakeBot(replies);
  const next = canaryRunner({
    baseUrl: 'http://127.0.0.1:4000',
    slug: 'ketner-canary',
    fetchImpl: bot.fetchImpl,
    now: () => clock,
  });
  const good = () => replies.push(answer('4 321 тенге'), answer('с 08:15'));

  good();
  assert.equal((await next()).ok, true);
  assert.equal(bot.calls[0]!.body.visitorId, 'v_canary20261216');
  assert.equal(bot.calls[0]!.body.conversationId, undefined);

  // Тот же день — тот же разговор с первого вопроса.
  clock += 30 * 60_000;
  good();
  assert.equal((await next()).ok, true);
  assert.equal(bot.calls[2]!.body.visitorId, 'v_canary20261216');
  assert.equal(bot.calls[2]!.body.conversationId, 'c1');

  // Сбой — следующий прогон начинает новый разговор.
  replies.push(answer('не знаю'));
  assert.equal((await next()).ok, false);
  good();
  assert.equal((await next()).ok, true);
  assert.equal(bot.calls[5]!.body.conversationId, undefined);

  // Новые сутки — новый посетитель и новый разговор.
  clock = Date.UTC(2026, 11, 17, 0, 5);
  good();
  assert.equal((await next()).ok, true);
  assert.equal(bot.calls[7]!.body.visitorId, 'v_canary20261217');
  assert.equal(bot.calls[7]!.body.conversationId, undefined);
  assert.match(canaryVisitorId(clock), /^v_[a-z0-9]{12,40}$/);
});

test('бот-канарейка узнаётся по CANARY_BOT_SLUG; без него канарейки нет', () => {
  assert.equal(isCanaryBot({ slug: 'ketner-canary' }, ' Ketner-Canary '), true);
  assert.equal(isCanaryBot({ slug: 'salon' }, 'ketner-canary'), false);
  assert.equal(isCanaryBot({ slug: 'ketner-canary' }, undefined), false);
  assert.equal(isCanaryBot({ slug: 'ketner-canary' }, ''), false);
  assert.equal(isCanaryBot(null, 'ketner-canary'), false);
});
