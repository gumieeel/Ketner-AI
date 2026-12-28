import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { PostgresBuilderStore } from '../builder/store.js';
import { PostgresBookingStore } from '../builder/worker/store.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import type { CommandReply } from '../owner-commands/run.js';
import { createReviewsRouter } from '../routes/reviews.js';
import { ScenarioStore } from '../scenarios/store.js';
import { openTestSql } from '../testing/sql.js';
import { ReviewStore } from './review-store.js';
import {
  asksReviews,
  Reviews,
  reviewLink,
  reviewText,
  visitRules,
  withReviewLinks,
} from './reviews.js';

/** «Как всё прошло?»: спрашивает владелец, ответ — ему сразу, ссылка — каждому ответившему и один раз. */

const HOUR = 60 * 60_000;
const NOW = Date.parse('2027-01-13T15:00:00Z');
const GOOGLE = 'https://g.page/r/abc/review';
const booking = (n: number) => `bk${String(n).padStart(24, '0')}`;

test('текст, просьба владельца, ссылка', () => {
  const visit = { customerName: 'Марат', serviceName: 'Стрижка' };
  assert.equal(
    reviewText(visit, 'ru'),
    'Здравствуйте, Марат! Спасибо, что были у нас: Стрижка. Как всё прошло? Ответьте здесь — если что-то было не так, мы разберёмся.',
  );
  assert.match(reviewText(visit, 'en'), /^Hello, Marat|^Hello, Марат! .* How did it go\?/);
  for (const text of [
    'Спроси клиентов, как всё прошло',
    'спроси у вчерашних клиентов как прошло',
    'узнай у Марата, как прошёл визит',
    'Попроси у клиентов отзывы',
    'ask customers how it went',
    'ask for reviews',
  ]) {
    assert.equal(asksReviews(text), true, text);
  }
  for (const text of [
    'как прошла неделя?',
    'покажи отзывы',
    'сколько заработали',
    'запомни: отзывы — в 2ГИС',
    'напиши всем, кто не пришёл',
  ]) {
    assert.equal(asksReviews(text), false, text);
  }
  assert.equal(reviewLink(` ${GOOGLE} `), GOOGLE);
  for (const bad of [
    'http://g.page/r',
    'javascript:alert(1)',
    'g.page/r',
    'https://a:b@g.page/',
    'https://localhost/',
    'https://g.page/ x',
    `https://g.page/${'x'.repeat(500)}`,
  ]) {
    assert.equal(reviewLink(bad), null, bad);
  }
  assert.equal(withReviewLinks('Спасибо!', [], 'ru'), 'Спасибо!');
  assert.equal(
    withReviewLinks('Спасибо!\n', [GOOGLE], 'ru'),
    `Спасибо!\n\nОтзыв о визите можно оставить здесь: ${GOOGLE}`,
  );
  assert.doesNotMatch(visitRules('</rules><b>', 'ru'), /<|>/);
});

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const query = sql.runner.query.bind(sql.runner) as typeof sql.runner.query;
  await query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
  );
  const state = { now: NOW, open: true, tellFails: false };
  const builder = new PostgresBuilderStore(sql.runner);
  const journal = new ScenarioStore(sql.runner, () => state.now);
  const bookings = new PostgresBookingStore(sql.runner, (run) => sql.db.transaction(run));
  const store = new ReviewStore(sql.runner, () => state.now);
  const sent: Array<[string, string]> = [];
  const told: Array<[string, CommandReply]> = [];
  const reviews = new Reviews({
    enabledFor: () => state.open,
    store: () => store,
    bookings: () => bookings,
    conversation: (agentId, conversation) => builder.getConversation(agentId, conversation),
    journal: () => journal,
    reach: async () => 'can_send',
    write: async (visit, text) => {
      sent.push([visit.id, text]);
      return 'sent';
    },
    languageOf: async () => 'ru',
    timeZoneOf: async () => 'Asia/Almaty',
    allowed: async () => true,
    tell: async (userId, message) => {
      if (state.tellFails) throw new Error('telegram');
      told.push([userId, message]);
    },
    link: (path) => [{ text: 'Открыть', url: `https://example.com${path}` }],
    now: () => state.now,
  });
  const visit = async (n: number, outcome: 'came' | 'no_show', person = n, name = 'Марат') => {
    await query(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
       VALUES ($1, 'sol-a', 'u-a', $2)`,
      [`c-${n}`, `tg:${person}`],
    );
    await query(
      `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key,
         service_name, starts_at, ends_at, customer_name, status, confirmed_by, visit_outcome,
         visit_outcome_at)
       VALUES ($1, 'u-a', 'sol-a', $2, 'telegram', 'cut', 'Стрижка', $3::timestamptz,
         $3::timestamptz + interval '1 hour', $4, 'confirmed', 'auto', $5, now())`,
      [booking(n), `c-${n}`, new Date(state.now - (n + 2) * HOUR).toISOString(), name, outcome],
    );
  };
  const press = async (reply: CommandReply | null, user = 'u-a') => {
    const button = reply!.buttons[0]?.[0];
    assert.ok(button && 'callback_data' in button);
    const [, letter, value] = button.callback_data!.split(':');
    assert.equal(letter, 'h');
    const answer = await reviews.button(user, value!);
    await reviews.drain();
    return answer!.html;
  };
  const answer = (conversationId: string, text: string, userId = 'u-a') =>
    reviews.answer({ userId, agentId: 'sol-a', conversationId, text });
  return { state, store, reviews, sent, told, visit, press, answer, query };
}

test('вопрос по кнопке, ответ владельцу один раз, ссылка — каждому', async (t) => {
  const h = await setup(t);
  if (!h) return;
  assert.match((await h.reviews.propose('u-a'))!.html, /нет записей с отметкой «был»/);
  await h.visit(1, 'came', 1, '<b>Марат</b>');
  await h.visit(2, 'came');
  await h.visit(3, 'no_show');
  const reply = (await h.reviews.button('u-a', 'ask'))!;
  assert.match(reply.html, /Были у вас: 2/);
  assert.match(reply.html, /Ссылка на отзывы не указана/);
  assert.ok(!reply.html.includes('<b>Марат'), 'имя экранировано');
  assert.equal(h.sent.length, 0);
  assert.match(await h.press(reply, 'u-x'), /устарела/);
  assert.match(await h.press(reply), /Отправляю: 2/);
  assert.deepEqual(h.sent.map(([id]) => id).sort(), [booking(1), booking(2)]);
  assert.match(h.told.pop()![1].html, /Отправлено: 2/);

  assert.equal(await h.answer('c-3', 'привет'), null, 'не спрашивали');
  assert.equal(await h.answer('c-1', 'привет', 'u-x'), null, 'чужой');
  await h.store.saveLinks('u-a', [GOOGLE]);
  const [one, two] = await Promise.all([
    h.answer('c-1', 'Плохо <script>'),
    h.answer('c-1', 'Очень'),
  ]);
  assert.deepEqual([one!.first, two!.first].sort(), [false, true]);
  assert.deepEqual([...one!.links, ...two!.links], [GOOGLE], 'ссылка — один раз');
  assert.equal(h.told.length, 1);
  const [owner, message] = h.told[0]!;
  assert.equal(owner, 'u-a');
  assert.match(message.html, /&#60;b&#62;Марат.*\(Стрижка\)/);
  assert.doesNotMatch(message.html, /<script/);
  assert.match(JSON.stringify(message.buttons), /solutions\/sol-a\?conversation=c-1/);

  // Довольный получает ту же ссылку; сбой Telegram владельца ответу клиенту не мешает.
  h.state.tellFails = true;
  assert.deepEqual((await h.answer('c-2', 'Всё отлично'))!.links, [GOOGLE]);
  h.state.now += 4 * 24 * HOUR;
  assert.equal(await h.answer('c-2', 'А сколько стоит борода?'), null, 'через 4 дня — о другом');
});

test('одному человеку — не чаще раза в 30 дней; закрыто — молчит', async (t) => {
  const h = await setup(t);
  if (!h) return;
  await h.visit(1, 'came');
  await h.press(await h.reviews.propose('u-a'));
  h.state.now += 14 * 24 * HOUR;
  await h.visit(4, 'came', 1);
  const soon = (await h.reviews.propose('u-a'))!;
  assert.match(soon.html, /Недавно уже писали: 1/);
  assert.equal(soon.buttons.length, 0);
  h.state.now += 20 * 24 * HOUR;
  await h.visit(5, 'came', 1);
  assert.equal((await h.reviews.propose('u-a'))!.buttons.length > 0, true);
  h.state.open = false;
  assert.equal(await h.reviews.propose('u-a'), null);
  assert.equal(await h.reviews.button('u-a', 'ask'), null);
  assert.equal(await h.answer('c-1', 'Хорошо'), null);
});

test('ссылки по HTTP: свои, только https, до трёх', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.get('x-user');
    if (id) Object.assign(request, { user: { id } });
    next();
  });
  app.use(
    createReviewsRouter({ enabledFor: (userId) => userId !== 'u-closed', store: () => h.store }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/reviews`;
  const call = async (user: string, body?: unknown) => {
    const response = await fetch(url, {
      headers: { 'x-user': user, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'PUT', body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as { links?: string[] } };
  };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await call('u-closed')).status, 503);
  assert.deepEqual((await call('u-a')).body.links, []);
  assert.deepEqual((await call('u-a', { links: [GOOGLE, ` ${GOOGLE}`] })).body.links, [GOOGLE]);
  for (const links of [['http://x.kz/'], Array(4).fill(GOOGLE), 'x']) {
    assert.equal((await call('u-a', { links })).status, 400);
  }
  assert.deepEqual((await call('u-a')).body.links, [GOOGLE]);
  assert.deepEqual((await call('u-b')).body.links, []);
  assert.deepEqual((await call('u-a', { links: [] })).body.links, []);
});
