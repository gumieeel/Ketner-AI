import assert from 'node:assert/strict';
import test from 'node:test';
import { PostgresBuilderStore } from '../builder/store.js';
import { PostgresBookingStore } from '../builder/worker/store.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { ScenarioStore } from '../scenarios/store.js';
import { openTestSql } from '../testing/sql.js';
import { NO_SHOW, noShowText, PEOPLE_MAX, VisitMessages } from './visit-messages.js';
import type { CommandReply } from './run.js';

/** «Напиши всем, кто не пришёл»: без кнопки не уходит ничего, второй раз за неделю — тоже. */

const HOUR = 60 * 60_000;
const NOW = Date.parse('2026-12-24T15:00:00Z');
const RANGE = { from: NOW - 6 * 24 * HOUR, to: NOW + HOUR };
const iso = (at: number) => new Date(at).toISOString();
const id = (n: number) => `bk${String(n).padStart(24, '0')}`;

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
  const state = { now: NOW, allowed: Infinity, result: 'sent' };
  const builder = new PostgresBuilderStore(sql.runner);
  const journal = new ScenarioStore(sql.runner, () => state.now);
  const bookings = new PostgresBookingStore(sql.runner, (run) => sql.db.transaction(run));
  const reach = new Map<string, string>();
  const sent: Array<[string, string]> = [];
  const told: string[] = [];
  const messages = new VisitMessages({
    topic: NO_SHOW,
    bookings: () => bookings,
    conversation: (agentId, conversation) => builder.getConversation(agentId, conversation),
    journal: () => journal,
    reach: async (booking) => reach.get(booking.id) ?? 'can_send',
    write: async (booking, text) => {
      if (state.result === 'throw') throw new Error('network');
      if (state.result === 'sent') sent.push([booking.id, text]);
      return state.result;
    },
    languageOf: async () => 'ru',
    timeZoneOf: async () => 'Asia/Almaty',
    allowed: async () => state.allowed-- > 0,
    tell: async (_userId, message) => void told.push(message.html),
    now: () => state.now,
  });
  /** Запись «не был»; у каждого клиента свой разговор, если не сказано иначе. */
  const missed = async (
    n: number,
    { person = n, name = `Клиент ${n}`, contact = null as string | null, stop = false } = {},
  ) => {
    const conversation = `conv-${n}`;
    await query(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id, followups_opt_out_at)
       VALUES ($1, 'sol-a', 'u-a', $2, $3::timestamptz)`,
      [conversation, `tg:${person}`, stop ? iso(NOW) : null],
    );
    await query(
      `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key,
         service_name, starts_at, ends_at, customer_name, customer_contact, status, confirmed_by,
         visit_outcome, visit_outcome_at)
       VALUES ($1, 'u-a', 'sol-a', $2, 'telegram', 'cut', 'Стрижка', $3::timestamptz,
         $3::timestamptz + interval '1 hour', $4, $5, 'confirmed', 'auto', 'no_show', now())`,
      [id(n), conversation, iso(NOW - (n + 2) * HOUR), name, contact],
    );
  };
  const press = async (reply: CommandReply, user = 'u-a') => {
    const button = reply.buttons[0]?.[0];
    assert.ok(button && 'callback_data' in button);
    const answer = await messages.send(user, String(button.callback_data).split(':')[2]!);
    await messages.drain();
    return answer.html;
  };
  const actions = () =>
    query<{ status: string; counted: boolean; details: Record<string, string>; batch_id: string }>(
      'SELECT status, counted, details, batch_id FROM ai_actions ORDER BY created_at, id',
    );
  const propose = (note: string | null = null) => messages.propose('u-a', RANGE, note);
  return {
    query,
    state,
    bookings,
    journal,
    reach,
    sent,
    told,
    missed,
    press,
    actions,
    propose,
    messages,
  };
}

test('показывает список и текст, отправляет только по кнопке и один раз в неделю', async (t) => {
  const env = await setup(t);
  if (!env) return;
  assert.match((await env.propose()).html, /Отмеченных «не был» за это время нет/);
  await env.missed(1, { name: '<b>Дана</b>' });
  await env.missed(2);
  // Тот же человек с более давним пропуском — одно сообщение, о последнем визите.
  await env.missed(3, { person: 2 });
  await env.missed(4, { stop: true });
  await env.missed(5, { contact: '8 700 123 45 67' });
  env.reach.set(id(5), 'outside_window');
  await env.missed(6);
  env.reach.set(id(6), 'stopped');

  const reply = await env.propose('Дарим скидку 10% <3');
  assert.match(reply.html, /Не пришли: 5/);
  assert.ok(!reply.html.includes('<b>Дана'), 'имя экранировано');
  assert.ok(!reply.html.includes('<3'), 'слова владельца экранированы');
  assert.match(reply.html, /Напишите сами[^]*Клиент 5[^]*https:\/\/wa\.me\/77001234567"/);
  assert.match(reply.html, /Не пишем[^]*: 2\./);
  assert.equal(reply.buttons.length, 1);
  assert.match(reply.buttons[0]![0]!.text, /Отправить: 2$/);
  assert.equal(env.sent.length, 0, 'до кнопки — ничего');

  assert.match(await env.press(reply, 'u-x'), /устарела/, 'чужая кнопка');
  assert.match(await env.press(reply), /Отправляю: 2/);
  assert.match(await env.press(reply), /устарела/, 'второе нажатие');
  assert.deepEqual(
    env.sent.map(([booking]) => booking),
    [id(1), id(2)],
  );
  assert.match(env.sent[0]![1], /^Здравствуйте, <b>Дана<\/b>! .*Стрижка.*Дарим скидку 10% <3/);
  assert.match(env.told[0]!, /Отправлено: 2/);
  const rows = await env.actions();
  assert.deepEqual(
    rows.map((row) => [row.status, row.counted]),
    [
      ['done', true],
      ['done', true],
    ],
  );
  assert.equal(new Set(rows.map((row) => row.batch_id)).size, 1);
  assert.equal(await env.journal.actionsThisMonth('u-a'), 2);

  const again = await env.propose();
  assert.equal(again.buttons.length, 0);
  assert.match(again.html, /за последние 7 дней: 2/);
  env.state.now = NOW + 8 * 24 * HOUR;
  assert.equal((await env.propose()).buttons.length, 1, 'через неделю — можно');

  // Запись удалили — имя и текст уходят и из журнала.
  assert.deepEqual(await env.bookings.deleteByOwner('u-a', 'sol-a', id(1), NOW), { ok: true });
  const left = (await env.actions()).map((row) => row.details.to ?? null);
  assert.deepEqual(left.sort(), ['Клиент 2', null].sort());
});

test('отметку сняли, действия кончились, сеть упала: каждому — честный итог', async (t) => {
  const env = await setup(t);
  if (!env) return;
  for (const n of [1, 2, 3]) await env.missed(n);
  const reply = await env.propose();
  await env.bookings.markVisit('u-a', 'sol-a', id(1), 'came', NOW);
  env.state.allowed = 2;
  env.state.result = 'throw';
  await env.press(reply);
  assert.equal(env.sent.length, 0);
  assert.match(env.told[0]!, /Никому не отправлено[^]*Не знаю, дошло ли: Клиент 2[^]*людей: 1/);
  assert.deepEqual(
    (await env.actions()).map((row) => [row.status, row.counted]),
    [['unknown', false]],
  );

  // Исход неизвестен — второй раз сами не пишем; точный отказ повторить можно.
  env.state.allowed = Infinity;
  env.state.result = 'outside_window';
  const next = await env.propose();
  assert.match(next.buttons[0]![0]!.text, /: 1$/);
  await env.press(next);
  assert.match(env.told[1]!, /Не дошло: Клиент 3/);
  assert.equal((await env.propose()).buttons.length, 1);
});

test('больше 30 человек — первые 30; записался снова — не пишем; кнопка живёт час', async (t) => {
  const env = await setup(t);
  if (!env) return;
  for (let n = 1; n <= PEOPLE_MAX + 2; n += 1) await env.missed(n);
  await env.query(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key,
       service_name, starts_at, ends_at, customer_name, status, confirmed_by)
     VALUES ($1, 'u-a', 'sol-a', 'conv-1', 'telegram', 'cut', 'Стрижка', $2::timestamptz,
       $2::timestamptz + interval '1 hour', 'Клиент 1', 'confirmed', 'auto')`,
    [id(900), iso(NOW + 24 * HOUR)],
  );
  const reply = await env.propose();
  assert.match(reply.buttons[0]![0]!.text, new RegExp(`: ${PEOPLE_MAX}$`));
  assert.match(reply.html, /За раз пишу 30/);
  assert.match(reply.html, /Не пишем[^]*: 1\./);
  assert.ok(reply.html.length < 4_096);
  env.state.now = NOW + HOUR;
  assert.match(await env.press(reply), /устарела/);
  assert.equal(env.sent.length, 0);
});

test('сервер остановился во время отправки — «не знаем», а не «выполняется»', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.missed(1);
  const message = {
    userId: 'u-a',
    agentId: 'sol-a',
    conversationId: 'conv-1',
    visitorId: 'tg:1',
    batchId: env.journal.newBatch(),
    details: { booking: id(1), to: 'Клиент 1', text: 'Привет' },
  };
  assert.ok(await env.journal.startMessage(message));
  assert.equal(await env.journal.startMessage(message), null, 'второй раз — нет');
  await env.journal.closeInterruptedMessages();
  assert.equal((await env.actions())[0]!.status, 'running');
  env.state.now = NOW + HOUR;
  await env.journal.closeInterruptedMessages();
  assert.equal((await env.actions())[0]!.status, 'unknown');
});

test('текст на английском', () => {
  const text = noShowText(
    { customerName: 'Ann', serviceName: 'Haircut', startsAt: iso(NOW) },
    null,
    'Asia/Almaty',
    'en',
  );
  assert.match(text, /^Hello, Ann! You had a booking: Haircut, /);
  assert.ok(!text.includes('null'));
});
