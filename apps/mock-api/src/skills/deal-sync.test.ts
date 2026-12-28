import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { DealStore } from './deal-store.js';
import { DealSync } from './deal-sync.js';
import { moved } from './deals.js';

/** Воронка в Postgres: первые 30 дней, новое за минуту, чужие данные, сроки. */

const NOW = Date.UTC(2027, 0, 20, 12);
const DAY = 24 * 60 * 60_000;
const ago = (days: number, minutes = 0) =>
  new Date(NOW - days * DAY + minutes * 60_000).toISOString();

async function open(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = sql.runner.query;
  for (const user of ['a', 'b']) {
    await q(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
      [`sol-${user}`, `u-${user}`],
    );
  }
  const clock = { now: NOW };
  const store = new DealStore(sql.runner, () => clock.now);
  const sync = new DealSync({
    store: () => store,
    enabledFor: (userId) => userId !== 'u-off',
    now: () => clock.now,
  });
  let count = 0;
  const say = async (id: string, role: 'user' | 'assistant', content: string, when: string) => {
    await q(
      `INSERT INTO bot_messages (id, conversation_id, solution_id, user_id, role, content, status, created_at)
       SELECT $1, id, solution_id, user_id, $3, $4, 'complete', $5::timestamptz
         FROM bot_conversations WHERE id = $2`,
      [`m${(count += 1)}`, id, role, content, when],
    );
    await q(
      `UPDATE bot_conversations SET updated_at = GREATEST(updated_at, $2::timestamptz) WHERE id = $1`,
      [id, when],
    );
  };
  const chat = (id: string, visitor: string, when: string, user = 'a') =>
    q(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz)`,
      [id, `sol-${user}`, `u-${user}`, visitor, when],
    );
  const lead = (id: string, conversationId: string | null, when: string, user = 'a') =>
    q(
      `INSERT INTO bot_leads (id, solution_id, user_id, conversation_id, name, contact, question, status, created_at)
       VALUES ($1, $2, $3, $4, 'Марат', '+7 700 123 45 67', 'Ремонт ванной', 'new', $5::timestamptz)`,
      [id, `sol-${user}`, `u-${user}`, conversationId, when],
    );
  const deals = (user = 'a') =>
    q<Record<string, unknown>>(`SELECT * FROM deals WHERE user_id = $1 ORDER BY created_at, id`, [
      `u-${user}`,
    ]);
  return { q, store, sync, clock, say, chat, lead, deals };
}

test('первый обход: 30 дней заявок и разговоров по этапам; второй ничего не добавляет', async (t) => {
  const h = await open(t);
  if (!h) return;
  await h.chat('c-price', 'tgb:7', ago(5));
  await h.say('c-price', 'user', 'Сколько стоит ремонт ванной?', ago(5, 1));
  await h.say('c-price', 'assistant', 'От 450 000 ₸ под ключ.', ago(5, 2));
  await h.chat('c-hello', 'web-1', ago(4));
  await h.say('c-hello', 'user', 'Здравствуйте', ago(4, 1));
  await h.say('c-hello', 'assistant', 'Добрый день! Мы работаем с 9 до 18.', ago(4, 2));
  await h.lead('l-1', null, ago(3));
  await h.lead('l-old', null, ago(40));
  await h.chat('c-b', 'tg:9', ago(2), 'b');
  await h.lead('l-b', 'c-b', ago(2), 'b');
  await h.q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key,
       service_name, starts_at, ends_at, customer_name, status, confirmed_by, created_at, updated_at)
     VALUES ($1, 'u-b', 'sol-b', 'c-b', 'telegram', 'cut', 'Стрижка', $2::timestamptz,
       $2::timestamptz + interval '1 hour', 'Анна', 'confirmed', 'auto', $3::timestamptz, $3::timestamptz)`,
    [`bk${'a'.repeat(24)}`, ago(-1), ago(1)],
  );

  // Не включено — ничего не делаем.
  await h.sync.sweep();
  assert.equal((await h.deals()).length, 0);
  assert.equal((await h.store.settings('u-a')).enabled, false);
  await h.store.saveSettings('u-a', { enabled: true });
  await h.store.saveSettings('u-b', { enabled: true });
  await h.store.saveSettings('u-off', { enabled: true });
  await h.sync.sweep();

  const rows = await h.deals();
  assert.deepEqual(
    rows.map((row) => [row.source, row.source_key, row.stage, row.title]),
    [
      ['telegram_personal', null, 'offered', 'Сколько стоит ремонт ванной?'],
      ['web', 'lead:l-1', 'new', 'Ремонт ванной'],
    ],
  );
  assert.equal(rows[1]!.contact_key, '77001234567');
  const [other] = await h.deals('b');
  assert.deepEqual([other?.stage, other?.source], ['agreed', 'telegram']);
  const profile = await h.q<{ synced_until: Date }>(
    `SELECT synced_until FROM business_profiles WHERE user_id = 'u-a'`,
  );
  assert.equal(new Date(profile[0]!.synced_until).getTime(), NOW);

  h.clock.now += 60_000;
  await h.sync.sweep();
  assert.deepEqual(await h.deals(), rows);
  assert.equal((await h.store.get('u-b', String(rows[0]!.id))) === null, true, 'чужая не видна');

  // Новое за минуту: клиент просит не писать.
  await h.say('c-price', 'user', 'Не интересно, не пишите', new Date(h.clock.now).toISOString());
  h.clock.now += 60_000;
  await h.sync.sweep();
  const [closed] = await h.deals();
  assert.deepEqual([closed!.stage, closed!.lost_reason], ['lost', 'opt_out']);
});

test('форма: сделка сразу, повтор и сценарий второй не создают; чат продолжает ту же сделку', async (t) => {
  const h = await open(t);
  if (!h) return;
  const form = (key: string, previous: string | null = null, userId = 'u-a') =>
    h.sync.form({
      userId,
      agentId: 'sol-a',
      key,
      previous,
      event: { name: 'Анна', contact: '8 700 123 45 67', question: 'Кухня' },
    });
  await form('form:w:1');
  assert.equal((await h.deals()).length, 0, 'умение не включено');
  await h.store.saveSettings('u-a', { enabled: true });
  await form('form:w:1');
  await form('form:w:1');
  await form('form:w:2', 'form:w:1');
  await form('form:w:3', null, 'u-off');
  assert.equal((await h.deals()).length, 1);

  await h.chat('c-wa', 'wa:77001234567', ago(0));
  const [sc, sr] = [`sc${'a'.repeat(24)}`, `sr${'a'.repeat(24)}`];
  await h.q(
    `INSERT INTO scenarios (id, user_id, agent_id, name, status, source, current_version)
     VALUES ($1, 'u-a', 'sol-a', 'Заявки', 'draft', 'described', 1)`,
    [sc],
  );
  await h.q(
    `INSERT INTO scenario_versions (scenario_id, number, spec, request, created_by)
     VALUES ($1, 1, '{}', 'x', 'ai')`,
    [sc],
  );
  await h.q(
    `INSERT INTO scenario_runs (id, user_id, scenario_id, scenario_version, mode, event_key, status,
       data, conversation_id, created_at, updated_at)
     VALUES ($1, 'u-a', $2, 1, 'live', 'form:w:1', 'queued', '{"event.name":"Анна"}', 'c-wa',
       $3::timestamptz, $3::timestamptz)`,
    [sr, sc, ago(0)],
  );
  await h.say('c-wa', 'user', 'Сколько будет стоить?', ago(0, 1));
  await h.say('c-wa', 'assistant', '900 000 тг', ago(0, 2));
  h.clock.now += 5 * 60_000;
  await h.sync.sweep();
  const rows = await h.deals();
  assert.deepEqual(
    rows.map((row) => [row.title, row.stage, row.conversation_id]),
    [['Кухня', 'offered', 'c-wa']],
  );
});

test('письмо-заявка становится сделкой, остальные письма — нет', async (t) => {
  const h = await open(t);
  if (!h) return;
  const account = `ma${'a'.repeat(24)}`;
  await h.q(
    `INSERT INTO email_accounts (id, user_id, solution_id, kind, inbound_local, status)
     VALUES ($1, 'u-a', 'sol-a', 'forward', 'agent-12345678', 'connected')`,
    [account],
  );
  for (const [letter, category] of [
    ['a', 'lead'],
    ['b', 'newsletter'],
  ] as const) {
    await h.q(
      `INSERT INTO email_messages (id, account_id, user_id, message_key, received_at, from_address,
         from_name, subject, triage_status, category, created_at, updated_at)
       VALUES ($1, $2, 'u-a', $3, $4::timestamptz, 'anna@example.com', 'Анна', 'Расчёт кухни', 'done',
         $5, $4::timestamptz, $4::timestamptz)`,
      [`em${letter.repeat(24)}`, account, letter.repeat(64), ago(1), category],
    );
  }
  await h.store.saveSettings('u-a', { enabled: true });
  await h.sync.sweep();
  const rows = await h.deals();
  assert.deepEqual(
    rows.map((row) => [row.source, row.title, row.contact_key, row.agent_id]),
    [['mail', 'Расчёт кухни', 'anna@example.com', 'sol-a']],
  );
});

test('правка по старой версии не проходит; 30 дней тишины; через 12 месяцев клиент стёрт', async (t) => {
  const h = await open(t);
  if (!h) return;
  await h.store.saveSettings('u-a', { enabled: true });
  await h.chat('c-1', 'tg:1', ago(20));
  await h.say('c-1', 'user', 'Цена?', ago(20, 1));
  await h.say('c-1', 'assistant', '5000 тг', ago(20, 2));
  await h.lead('l-1', null, ago(19));
  await h.sync.sweep();
  const [row] = await h.deals();
  const deal = (await h.store.get('u-a', String(row!.id)))!;
  const step = {
    ...deal,
    nextStep: 'Позвонить',
    nextStepOn: '2027-01-25',
    amount: 5000.5,
    currency: 'KZT',
  };
  assert.equal(await h.store.save({ ...step, ownerFields: ['amount', 'next_step'] }), true);
  assert.equal(await h.store.save(moved(deal, 'agreed', 'owner', ago(0))), false);
  const saved = (await h.store.get('u-a', deal.id))!;
  assert.deepEqual(
    [saved.nextStepOn, saved.amount, saved.ownerFields, saved.version],
    ['2027-01-25', 5000.5, ['amount', 'next_step'], 2],
  );

  h.clock.now = NOW + 20 * DAY;
  await h.sync.sweep();
  assert.equal((await h.store.get('u-a', deal.id))!.stage === 'lost', false, 'шаг ещё впереди');
  h.clock.now = NOW + 40 * DAY;
  await h.sync.sweep();
  const silent = (await h.store.get('u-a', deal.id))!;
  const lead = (await h.deals()).find((item) => item.source_key === 'lead:l-1')!;
  assert.deepEqual([silent.stage, silent.lostReason, lead.stage], ['lost', 'no_reply', 'new']);
  assert.ok(silent.reached.lost);

  h.clock.now = NOW + 420 * DAY;
  await h.store.saveSettings('u-a', { enabled: false });
  await h.sync.sweep();
  const gone = (await h.store.get('u-a', deal.id))!;
  assert.deepEqual(
    [gone.title, gone.nextStep, gone.conversationId, gone.amount],
    ['Закрытая сделка', null, null, 5000.5],
  );
  assert.equal((await h.deals()).find((item) => item.stage === 'new')!.customer_name, 'Марат');
});
