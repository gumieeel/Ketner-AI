import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { PostgresBuilderStore } from '../builder/store.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { CrmStore } from './crm-store.js';
import { CustomerErase, ERASED_TITLE } from './customer-erase.js';
import { DealStore } from './deal-store.js';
import { DealSync } from './deal-sync.js';
import { newDeal, type Deal } from './deals.js';
import { DebtStore } from './debt-store.js';
import { LedgerStore } from './ledger-store.js';
import { OutgoingStore } from './outgoing-store.js';

/** «Стереть данные клиента»: ничего о человеке не остаётся ни в одной таблице, чужое не тронуто. */

const NOW = Date.UTC(2027, 0, 20, 12);
const DAY = 24 * 60 * 60_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
/** По этим словам ищем следы во всей базе. */
const TRACES = ['Марат', '7701', 'ванной'];

async function setup(t: TestContext) {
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
  const now = () => NOW;
  const deals = new DealStore(sql.runner, now);
  const builder = new PostgresBuilderStore(sql.runner);
  const dropped: string[] = [];
  const erase = new CustomerErase({
    sql: sql.runner,
    dropConversation: async (userId, agentId, id) => {
      if (await builder.deleteConversation(userId, agentId, id)) dropped.push(id);
    },
    now,
  });
  const chat = async (id: string, user = 'a') => {
    await q(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz)`,
      [id, `sol-${user}`, `u-${user}`, `v-${id}`, ago(3)],
    );
    await q(
      `INSERT INTO bot_messages (id, conversation_id, solution_id, user_id, role, content, status, created_at)
       VALUES ('m-' || $1, $1, $2, $3, 'user', 'Марат, ремонт ванной, +77010000001', 'complete', $4::timestamptz)`,
      [id, `sol-${user}`, `u-${user}`, ago(3)],
    );
    await q(
      `INSERT INTO bot_leads (id, solution_id, user_id, conversation_id, name, contact, question, status, created_at, updated_at)
       VALUES ('l-' || $1, $2, $3, $1, 'Марат', '+77010000001', 'Ремонт ванной', 'new', $4::timestamptz, $4::timestamptz)`,
      [id, `sol-${user}`, `u-${user}`, ago(3)],
    );
  };
  const deal = async (user: string, change: Partial<Deal> = {}) => {
    const made: Deal = {
      ...newDeal(
        `u-${user}`,
        {
          at: ago(3),
          agentId: `sol-${user}`,
          conversationId: null,
          sourceKey: null,
          source: 'telegram',
          title: 'Ремонт ванной',
          name: 'Марат',
          contact: '+7 701 000 00 01',
        },
        'agreed',
      ),
      amount: 200_000,
      currency: 'KZT',
      nextStep: 'Позвонить Марату',
      ...change,
    };
    await deals.create(made);
    return made;
  };
  /** Где в базе ещё есть слова о клиенте. */
  const traces = async (userId: string) => {
    const tables = await q<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.columns
        WHERE table_schema = current_schema() AND column_name = 'user_id' ORDER BY 1`,
    );
    const found: string[] = [];
    for (const { name } of tables) {
      const rows = await q<{ row: string }>(
        `SELECT row_to_json(x)::text AS row FROM ${name} x WHERE x.user_id = $1`,
        [userId],
      );
      if (rows.some(({ row }) => TRACES.some((word) => row.includes(word)))) found.push(name);
    }
    return found;
  };
  return { q, runner: sql.runner, now, deals, erase, dropped, chat, deal, traces };
}

test('клиента нет нигде: сделки, разговор, документы, оплаты, журнал, форма; суммы на месте', async (t) => {
  const h = await setup(t);
  if (!h) return;
  await h.deals.saveSettings('u-a', { enabled: true });
  await h.chat('c1');
  await h.chat('c-other', 'b');
  const open = await h.deal('a', { conversationId: 'c1' });
  const won = await h.deal('a', { stage: 'won', closedAt: ago(1), sourceKey: 'form:h1:abc' });
  const stray = await h.deal('a', { contactKey: null, customerContact: null, title: 'Другое' });
  const foreign = await h.deal('b', { conversationId: 'c-other' });
  await h.deals.log(open, { from: null });
  await h.deals.log(open, { from: 'talking' });
  // Другой человек: его стирать нельзя, но слов для поиска в нём быть не должно.
  await h.q(`UPDATE deals SET customer_name = 'Айгуль', next_step = NULL WHERE id = $1`, [
    stray.id,
  ]);

  await h.q(
    `INSERT INTO scenarios (id, user_id, agent_id, name, status, source, current_version)
     VALUES ('sc' || repeat('0', 24), 'u-a', 'sol-a', 'Форма', 'draft', 'described', 1)`,
  );
  await h.q(
    `INSERT INTO scenario_versions (scenario_id, number, spec, created_by)
     VALUES ('sc' || repeat('0', 24), 1, '{}'::jsonb, 'owner')`,
  );
  await h.q(
    `INSERT INTO scenario_runs (id, user_id, scenario_id, scenario_version, mode, event_key, status, data, created_at)
     VALUES ('sr' || repeat('0', 24), 'u-a', 'sc' || repeat('0', 24), 1, 'live', 'form:h1:abc', 'queued',
             $1::text::jsonb, $2::timestamptz)`,
    [JSON.stringify({ 'event.name': 'Марат', 'event.contact': '+77010000001' }), ago(3)],
  );
  await h.q(
    `INSERT INTO ai_actions (id, user_id, agent_id, run_id, origin, action, status, details, created_at, updated_at)
     VALUES ('ac' || repeat('1', 24), 'u-a', 'sol-a', 'sr' || repeat('0', 24), 'scenario',
             'record.create_external', 'done', '{"name":"Марат"}'::jsonb, now(), now())`,
  );

  const ledger = new LedgerStore(h.runner, h.now);
  const paid = await ledger.add('u-a', {
    kind: 'income',
    amount: 50_000,
    currency: 'KZT',
    category: 'sales',
    note: 'Аванс от Марата',
    occurredOn: '2027-01-19',
    source: 'text',
    sourceKey: null,
    dealId: won.id,
  });
  assert.ok(paid);
  const documents = new OutgoingStore(h.runner, 'test-key', h.now);
  const invoice = await documents.add('u-a', {
    kind: 'invoice',
    dealId: open.id,
    sourceKey: null,
    customer: 'Марат',
    lines: [{ title: 'Ремонт ванной', qty: 1, unit: null, price: 200_000, discount: 0 }],
    body: 'Марат, {{lines}}',
    amount: 200_000,
    currency: 'KZT',
    words: ['Счёт Марату'],
  });
  await h.q(
    `UPDATE outgoing_documents SET status = 'approved', approved_at = now(), link_hash = repeat('a', 64),
            link_until = now() + interval '30 days' WHERE deal_id = $1`,
    [open.id],
  );
  await h.q(
    `INSERT INTO incoming_documents (id, user_id, kind, status, source, file_hash, telegram_file_id,
       counterparty, details, deal_id)
     VALUES ('bd' || repeat('0', 24), 'u-a', 'contract', 'saved', 'web', repeat('b', 64), 'file-1',
             'Марат', '{"summary":"Марат платит"}'::jsonb, $1)`,
    [open.id],
  );
  assert.ok(invoice);
  const before = await h.traces('u-b');
  assert.ok(before.includes('deals') && before.includes('bot_messages'));
  assert.ok((await h.traces('u-a')).length >= 8, 'следы есть до стирания');

  assert.equal(await h.erase.byDeal('u-b', open.id), null, 'чужая сделка');
  assert.equal(await h.erase.byDeal('u-a', 'dl0'), null);
  assert.deepEqual(await h.erase.byDeal('u-a', open.id), {
    deals: 2,
    documents: 1,
    conversations: 1,
  });

  assert.deepEqual(await h.traces('u-a'), []);
  assert.deepEqual(await h.traces('u-b'), before, 'другой бизнес не тронут');
  assert.deepEqual(h.dropped, ['c1']);
  const [closed, done, other] = await Promise.all(
    [open, won, stray].map(({ id }) => h.deals.get('u-a', id)),
  );
  assert.deepEqual(
    [closed!.title, closed!.stage, closed!.amount, closed!.customerContact, closed!.nextStep],
    [ERASED_TITLE, 'lost', 200_000, null, null],
  );
  assert.deepEqual([done!.stage, done!.amount, done!.closedAt], ['won', 200_000, ago(1)]);
  assert.equal(other!.customerName, 'Айгуль');
  assert.equal(foreign.customerName, (await h.deals.get('u-b', foreign.id))!.customerName);
  const [entry] = await h.q<{ amount: string; note: string | null }>(
    `SELECT amount, note FROM ledger_entries`,
  );
  assert.deepEqual([Number(entry!.amount), entry!.note], [50_000, null]);
  const [paper] = await h.q<Record<string, unknown>>(
    `SELECT number, amount, status, link_hash FROM outgoing_documents`,
  );
  assert.deepEqual(
    [Boolean(paper!.number), Number(paper!.amount), paper!.status, paper!.link_hash],
    [true, 200_000, 'cancelled', null],
  );
  assert.ok((await h.deals.history(closed!)).length > 0, 'этапы в истории остались');

  // Обход ничего не возвращает и не заводит заново, в CRM стёртое не уходит.
  const sync = new DealSync({ store: () => h.deals, enabledFor: () => true, now: h.now });
  await sync.sweep();
  assert.deepEqual(await h.traces('u-a'), []);
  assert.equal((await h.q(`SELECT 1 FROM deals WHERE user_id = 'u-a'`)).length, 3);
  const crm = new CrmStore(h.runner, h.now);
  assert.deepEqual(
    (await crm.fresh('u-a', ago(30), 0, 10)).map(({ id }) => id),
    [stray.id],
  );
  assert.equal((await new DebtStore(h.runner).facts('u-a', open.id)).length, 0);
  // Второе нажатие ничего не ломает.
  assert.equal((await h.erase.byDeal('u-a', open.id))!.deals, 1);
});

test('документ без сделки: имя, текст и ссылка стёрты, чужой — нет', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const documents = new OutgoingStore(h.runner, 'test-key', h.now);
  const content = {
    kind: 'offer' as const,
    dealId: null,
    sourceKey: null,
    customer: 'Марат',
    lines: [{ title: 'Ремонт ванной', qty: 1, unit: null, price: 200_000, discount: 0 }],
    body: 'Марат, {{lines}}',
    amount: 200_000,
    currency: 'KZT' as const,
    words: ['КП Марату'],
  };
  await documents.add('u-a', content);
  await documents.add('u-b', content);
  const [mine] = await documents.list('u-a');
  assert.equal(await h.erase.byDocument('u-b', mine!.id), false);
  assert.equal(await h.erase.byDocument('u-a', mine!.id), true);
  assert.deepEqual(await h.traces('u-a'), []);
  assert.deepEqual(await h.traces('u-b'), ['outgoing_documents']);
  assert.deepEqual(await documents.list('u-a'), []);
});
