import assert from 'node:assert/strict';
import test from 'node:test';
import type { SqlRunner } from '../code/postgres-driver.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import {
  AccountErasure,
  eraseAccount,
  previewAccountErasure,
} from '../platform/account-erasure.js';
import { UNREGISTERED_ACCOUNT_DATA } from '../platform/account-erasure-setup.js';
import { runEraseAccount } from '../scripts/erase-account.js';
import { DocStore } from '../store/doc-store.js';
import { attachDocStoreSql } from '../store/doc-store-sql.js';
import type { WidgetInstall } from '../store/widget-install-store.js';
import { openTestSql } from '../testing/sql.js';
import { SOLUTION_ERASURE_STEP, registerSolutionErasure } from './erasure.js';

/**
 * Очистка решений при удалении аккаунта (docs/AGENT_WORKER_V1.md, 13, п. 8): после `eraseAccount`
 * у аккаунта нет ни решений, ни разговоров, ни заявок, ни записей; чужой аккаунт не тронут.
 */

const SECRET = 'erase-solutions-test-secret';
const OWNER = 'u-erase-sol';
const OTHER = 'u-keep-sol';
const bk = (digit: string) => 'bk' + digit.repeat(24);
const dr = (digit: string) => 'dr' + digit.repeat(24);

/** Решение со всем, что каскадом уходит с ним. */
async function seedSolution(q: SqlRunner['query'], user: string, id: string, slug: string) {
  await q(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template, slug)
     VALUES ($1, $2, 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot', $3)`,
    [id, user, slug],
  );
  await q(`INSERT INTO solution_versions (solution_id, number, config) VALUES ($1, 1, '{}')`, [id]);
  await q(
    `INSERT INTO solution_threads (id, solution_id, user_id, title) VALUES ($1, $2, $3, 'Чат')`,
    [`th-${id}`, id, user],
  );
  await q(
    `INSERT INTO solution_messages (id, thread_id, user_id, role, content, status)
     VALUES ($1, $2, $3, 'user', 'Сделай бота', 'complete')`,
    [`sm-${id}`, `th-${id}`, user],
  );
  await q(
    `INSERT INTO agent_deployments (id, user_id, solution_id, agent_version, runtime, state, activated_by)
     VALUES ($1, $2, $3, 1, 'agent_gateway', 'active', $2)`,
    [`ad-${id}`, user, id],
  );
  const conversation = `conv-${id}`;
  await q(
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id) VALUES ($1, $2, $3, 'tg:1')`,
    [conversation, id, user],
  );
  await q(
    `INSERT INTO bot_messages (id, conversation_id, solution_id, user_id, role, content, status)
     VALUES ($1, $2, $3, $4, 'user', 'Запишите на стрижку', 'complete')`,
    [`bm-${id}`, conversation, id, user],
  );
  await q(
    `INSERT INTO bot_leads (id, solution_id, user_id, conversation_id, name, contact, status)
     VALUES ($1, $2, $3, $4, 'Анна', '+7 700 000 00 00', 'new')`,
    [`lead-${id}`, id, user, conversation],
  );
  return conversation;
}

async function seedBookings(
  q: SqlRunner['query'],
  user: string,
  solution: string,
  conversation: string,
  digits: [string, string],
) {
  // Подтверждённая запись и ожидающий владельца её перенос: самая «сцепленная» пара строк
  // (rescheduled_from, проверка agent_bookings_pending_reschedule).
  await q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key, service_name,
       starts_at, ends_at, customer_name, status, confirmed_by)
     VALUES ($1, $2, $3, $4, 'telegram', 'cut', 'Стрижка', now() + interval '1 day',
       now() + interval '1 day 1 hour', 'Анна', 'confirmed', 'auto')`,
    [bk(digits[0]), user, solution, conversation],
  );
  await q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key, service_name,
       starts_at, ends_at, customer_name, status, rescheduled_from, pending_change, decision_until)
     VALUES ($1, $2, $3, $4, 'telegram', 'cut', 'Стрижка', now() + interval '2 days',
       now() + interval '2 days 1 hour', 'Анна', 'awaiting_owner', $5, 'reschedule', now() + interval '1 hour')`,
    [bk(digits[1]), user, solution, conversation, bk(digits[0])],
  );
}

test('удаление аккаунта: ни решений, ни разговоров, ни заявок, ни записей; чужой аккаунт цел', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(`CREATE TABLE IF NOT EXISTS ketner_docs (
    namespace text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (namespace, id))`);
  const q: SqlRunner['query'] = (text, params) => sql.runner.query(text, params ?? []);

  const first = await seedSolution(q, OWNER, 'sol-a', 'salon-a');
  await seedSolution(q, OWNER, 'sol-b', 'salon-b');
  const other = await seedSolution(q, OTHER, 'sol-z', 'salon-z');
  await seedBookings(q, OWNER, 'sol-a', first, ['0', '1']);
  await seedBookings(q, OTHER, 'sol-z', other, ['2', '3']);
  await q(
    `INSERT INTO bot_reply_drafts
       (id, user_id, solution_id, conversation_id, question_message_id, content, status, decide_until)
     VALUES ($1, $2, 'sol-a', $3, 'bm-sol-a', 'Ответ', 'pending', now() + interval '15 minutes')`,
    [dr('0'), OWNER, first],
  );
  // Telegram Business (0026): подключение владельца с чатом клиента и чужое подключение.
  await q(
    `INSERT INTO telegram_business_connections
       (id, user_id, solution_id, tg_user_id, user_chat_id, is_enabled, status)
     VALUES ('bc-owner', $1, 'sol-a', 9101, 9101, true, 'connected'),
            ('bc-other', $2, 'sol-z', 9102, 9102, true, 'connected')`,
    [OWNER, OTHER],
  );
  await q(
    `INSERT INTO telegram_business_chats (connection_id, chat_id)
     VALUES ('bc-owner', 9201), ('bc-other', 9202)`,
  );
  await q(
    `INSERT INTO business_facts (id, user_id, agent_id, kind, text, status, source)
     VALUES ($1, $2, 'sol-a', 'fact', 'Стрижка — 5000', 'proposed', 'manual'),
            ($3, $4, 'sol-z', 'fact', 'Стрижка — 5000', 'proposed', 'manual')`,
    ['bf' + '0'.repeat(24), OWNER, 'bf' + '1'.repeat(24), OTHER],
  );
  // Altegio (0032): подключение агента и номер записи в нём — у обоих владельцев.
  for (const [digit, user, solution, booking] of [
    ['0', OWNER, 'sol-a', '0'],
    ['1', OTHER, 'sol-z', '2'],
  ] as const) {
    const connection = 'bc' + digit.repeat(24);
    await q(
      `INSERT INTO booking_connections (id, user_id, solution_id, system, location_id, key_enc, status)
       VALUES ($1, $2, $3, 'altegio', 760920, 'v1.a.b.c', 'connected')`,
      [connection, user, solution],
    );
    await q(
      `INSERT INTO booking_external
         (booking_id, user_id, solution_id, connection_id, state, record_id, record_code_enc)
       VALUES ($1, $2, $3, $4, 'created', 11, 'v1.a.b.c')`,
      [bk(booking), user, solution, connection],
    );
  }
  const widgets = new DocStore<WidgetInstall>('widget_installs');
  await attachDocStoreSql(sql.runner, widgets);
  const seen = { origin: 'https://salon.example.kz', firstSeenAt: 'x', lastSeenAt: 'x' };
  for (const id of ['salon-a', 'salon-z']) await widgets.putDurable({ id, sites: [seen] });

  const byUser = async (table: string, user: string) =>
    Number(
      (
        await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [user])
      )[0]!.n,
    );
  const TABLES = [
    'solutions',
    'solution_threads',
    'solution_messages',
    'agent_deployments',
    'bot_conversations',
    'bot_messages',
    'bot_leads',
    'agent_bookings',
    'booking_connections',
    'booking_external',
    'business_facts',
    'bot_reply_drafts',
    'telegram_business_connections',
  ];
  const snapshot = async (user: string) =>
    Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await byUser(t, user)])));
  const otherBefore = await snapshot(OTHER);

  // Сеть не нужна: у аккаунта нет подключений Google, каналов и шаблонов n8n.
  const offline: typeof fetch = () => Promise.reject(new Error('сеть в тесте не нужна'));
  const deps = { sql: sql.runner, secret: SECRET, fetchImpl: offline, log: () => {} };
  const dry = await runEraseAccount({ userId: OWNER, confirm: false }, deps);
  assert.match(dry.text, /- solutions\n/);
  assert.match(dry.text, /решения \(solutions;[^)]*\): 2/);
  assert.match(dry.text, /диалоги клиентов \(bot_conversations\): 2/);
  assert.match(dry.text, /сообщения диалогов \(bot_messages\): 2/);
  assert.match(dry.text, /заявки \(bot_leads\): 2/);
  assert.match(dry.text, /записи клиентов \(agent_bookings\): 2/);
  assert.match(dry.text, /подключения к системам записи \(booking_connections\): 1/);
  assert.match(dry.text, /номера записей в системах бизнеса \(booking_external\): 1/);
  assert.match(dry.text, /факты и правила агентов \(business_facts\): 1/);
  assert.match(dry.text, /черновики ответов \(bot_reply_drafts\): 1/);
  assert.match(dry.text, /подключения Telegram Business \(telegram_business_connections[^)]*\): 1/);
  assert.match(dry.text, /отметки виджета на сайтах \(ketner_docs: widget_installs\): 1/);
  // Строки «Решения» и «Боты» ушли из ручного списка.
  assert.doesNotMatch(dry.text, /- Решения:/);
  assert.doesNotMatch(dry.text, /- Боты:/);
  assert.equal(await byUser('solutions', OWNER), 2, 'проверка ничего не удаляет');

  const done = await runEraseAccount({ userId: OWNER, confirm: true }, deps);
  assert.equal(done.report.complete, true, done.text);
  const step = done.report.steps.find((s) => s.name === SOLUTION_ERASURE_STEP)!;
  assert.equal(step.items[0]!.count, 2);
  assert.deepEqual(step.notes, []);

  for (const table of TABLES) assert.equal(await byUser(table, OWNER), 0, table);
  assert.equal(
    step.items.find((item) => item.what.startsWith('подключения Telegram Business'))?.count,
    1,
  );
  // Чаты клиентов — каскадом; чужие на месте.
  assert.deepEqual(
    (await q<{ connection_id: string }>(`SELECT connection_id FROM telegram_business_chats`)).map(
      (row) => row.connection_id,
    ),
    ['bc-other'],
  );
  assert.deepEqual(await snapshot(OTHER), otherBefore);
  const docs = await q<{ id: string }>(
    `SELECT id FROM ketner_docs WHERE namespace = 'widget_installs' ORDER BY id`,
  );
  assert.deepEqual(
    docs.map((row) => row.id),
    ['salon-z'],
  );

  // Повтор — нечего удалять, без ошибок.
  const again = await runEraseAccount({ userId: OWNER, confirm: true }, deps);
  assert.equal(again.report.complete, true);
  assert.match(again.text, /решения \(solutions;[^)]*\): 0/);
});

test('без базы шаг решений падает с понятной ошибкой: отчёт неполный, остальные шаги идут', async () => {
  const registry = new AccountErasure();
  registerSolutionErasure(registry, {
    sql: () => null,
    widgetInstalls: new DocStore<WidgetInstall>('widget_installs'),
  });
  let other = 0;
  registry.register({
    name: 'other',
    preview: () => [],
    erase: async () => {
      other += 1;
      return { items: [] };
    },
  });
  const preview = await previewAccountErasure('u1', registry);
  assert.match(preview.steps[0]!.error ?? '', /база решений не подключена/);
  const report = await eraseAccount('u1', registry);
  assert.equal(report.complete, false);
  assert.match(report.steps[0]!.error ?? '', /решения не удалены/);
  assert.equal(other, 1);
});

test('процесс сервера: шаг решений зарегистрирован последним, строк «Решения» и «Боты» в ручном списке нет', async () => {
  const { accountErasure } = await import('../platform/account-erasure.js');
  await import('../store/index.js');
  const names = accountErasure.registered();
  assert.equal(names.at(-1), SOLUTION_ERASURE_STEP);
  const areas = UNREGISTERED_ACCOUNT_DATA.map((item) => item.area);
  assert.ok(!areas.some((area) => area.startsWith('Решения') || area.startsWith('Боты')));
});
