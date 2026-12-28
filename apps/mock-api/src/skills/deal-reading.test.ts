import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { DealReading, READS_PER_DAY } from './deal-reading.js';
import { DealStore } from './deal-store.js';
import { moved } from './deals.js';

/** Когда разговор читают, сколько раз и что меняется в базе. Модель — подделка. */

const NOW = Date.UTC(2027, 0, 13, 12);
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

async function open(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = sql.runner.query;
  await q(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
  );
  const clock = { now: NOW };
  const store = new DealStore(sql.runner, () => clock.now);
  await store.saveSettings('u-a', { enabled: true });
  const asked: string[] = [];
  const model = {
    answer: {
      deal: true,
      title: 'Ремонт ванной',
      amount: 450_000,
      stage: 'agreed',
      next_step: 'Замер',
      next_on: '2027-01-14',
    } as unknown,
    before: null as (() => Promise<void>) | null,
  };
  const claims = new MemoryCounterStore();
  const reader = (room = Infinity) =>
    new DealReading({
      store: () => store,
      claims: () => claims,
      gateway: {
        async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
          asked.push(request.messages.map((item) => String(item.content)).join('\n'));
          await model.before?.();
          callbacks.onDelta(JSON.stringify(model.answer));
          callbacks.onDone({
            inputTokens: 1,
            outputTokens: 1,
            source: 'provider',
            finishReason: 'stop',
            canContinue: false,
            selectedModel: { id: 'x', name: 'x' },
            costUsd: 0,
            creditsUsd: 0,
          });
        },
      },
      callerOf: (userId) => ({ userId, plan: 'free', isVip: false, anonymous: false }),
      enabledFor: () => true,
      dealRoom: async () => room,
      agentOf: async () => ({ purpose: 'Ремонт квартир', language: 'ru' }),
      timeZoneOf: async () => 'Asia/Almaty',
      now: () => clock.now,
    });
  let count = 0;
  const say = async (id: string, role: 'user' | 'assistant', content: string, when: string) => {
    await q(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id, created_at, updated_at)
       VALUES ($1, 'sol-a', 'u-a', $2, $3::timestamptz, $3::timestamptz)
       ON CONFLICT (id) DO UPDATE SET updated_at = EXCLUDED.updated_at`,
      [id, `tg:${id.slice(2)}`, when],
    );
    await q(
      `INSERT INTO bot_messages (id, conversation_id, solution_id, user_id, role, content, status, created_at)
       VALUES ($1, $2, 'sol-a', 'u-a', $3, $4, 'complete', $5::timestamptz)`,
      [`m${(count += 1)}`, id, role, content, when],
    );
  };
  const deals = () => q<Record<string, unknown>>(`SELECT * FROM deals ORDER BY created_at, id`);
  const journal = async () => [
    ...(await q<Record<string, unknown>>(
      `SELECT action, origin, details, deal_id FROM ai_actions ORDER BY created_at, action`,
    )),
  ];
  return { q, store, clock, asked, model, reader, claims, say, deals, journal };
}

test('затих на 10 минут — прочитан один раз; новое сообщение — ещё раз', async (t) => {
  const h = await open(t);
  if (!h) return;
  await h.say('c-1', 'user', 'Сколько стоит ремонт ванной?', ago(30));
  await h.say('c-1', 'assistant', 'Под ключ 450 000 ₸', ago(29));
  await h.say('c-1', 'user', 'Беру, давайте завтра замер', ago(28));
  await h.say('c-2', 'user', 'Здравствуйте', ago(25));
  await h.say('c-3', 'user', 'Сколько стоит покрасить стены?', ago(5));
  assert.equal(await h.reader().sweep(), 1, 'короткий и ещё идущий разговоры не читаем');
  assert.equal(await h.reader().sweep(), 0, 'после перезапуска — не читаем снова');
  const [deal] = await h.deals();
  assert.deepEqual(
    [deal!.title, deal!.stage, deal!.stage_by, Number(deal!.amount), deal!.currency, deal!.source],
    ['Ремонт ванной', 'agreed', 'ai', 450_000, 'KZT', 'telegram'],
  );
  assert.match(h.asked[0]!, /Today: 2027-01-13, Wednesday/);
  assert.deepEqual(await h.journal(), [
    {
      action: 'deal.create',
      origin: 'skill',
      details: { title: 'Ремонт ванной', name: null, from: null, to: 'agreed' },
      deal_id: deal!.id,
    },
  ]);

  h.model.answer = { deal: false };
  h.clock.now += 6 * 60_000;
  assert.equal(await h.reader().sweep(), 1, 'c-3 затих');
  assert.equal((await h.deals()).length, 1, 'покупки нет — сделки нет');
  h.model.answer = { deal: true, title: 'Замер', amount: null, stage: 'talking' };
  await h.say('c-1', 'assistant', 'Мастер приедет в 11:00', ago(4));
  h.clock.now += 20 * 60_000;
  assert.equal(await h.reader().sweep(), 1);
  const [again] = await h.deals();
  assert.deepEqual([again!.stage, again!.title], ['agreed', 'Замер']);
  assert.equal((await h.journal()).length, 1, 'этап не сдвинулся — строки нет');
});

test('владелец правит, пока модель читает: его правка остаётся; «не сделка» не читаем', async (t) => {
  const h = await open(t);
  if (!h) return;
  await h.say('c-1', 'user', 'Сколько стоит ремонт ванной?', ago(30));
  await h.say('c-1', 'assistant', '450 000 ₸', ago(29));
  h.model.answer = { deal: true, title: 'Ванная', amount: 450_000, stage: 'offered' };
  await h.reader().sweep();
  const [row] = await h.deals();
  const id = String(row!.id);
  await h.say('c-1', 'user', 'Хорошо, согласен на ваши условия', ago(20));
  h.model.answer = { deal: true, title: 'Другое', amount: 450_000, stage: 'agreed' };
  h.model.before = async () => {
    const deal = (await h.store.get('u-a', id))!;
    await h.store.save({ ...deal, title: 'Ванная, Абая 10', ownerFields: ['title'] });
  };
  assert.equal(await h.reader().sweep(), 1);
  const deal = (await h.store.get('u-a', id))!;
  assert.deepEqual([deal.title, deal.stage], ['Ванная, Абая 10', 'agreed']);

  h.model.before = null;
  await h.store.save(moved(deal, 'lost', 'owner', ago(10), 'not_a_deal'));
  await h.say('c-1', 'user', 'А сколько стоит ремонт кухни?', ago(-20));
  h.clock.now += 60 * 60_000;
  assert.equal(await h.reader().sweep(), 0);
});

test('дневной предел чтений; сбой модели сделок не портит', async (t) => {
  const h = await open(t);
  if (!h) return;
  await h.say('c-1', 'user', 'Сколько стоит ремонт ванной?', ago(30));
  h.model.answer = 'не JSON';
  assert.equal(await h.reader().sweep(), 1);
  assert.equal((await h.deals()).length, 0);
  await h.claims.reserve([{ key: 'deal-reads:u-a:2027-01-13', limitUsd: 1_000 }], READS_PER_DAY);
  await h.say('c-1', 'user', 'Ответите мне сегодня или нет?', ago(20));
  assert.equal(await h.reader().sweep(), 0);
  assert.equal((await h.store.settings('u-a')).currency, 'KZT');
});

test('место без тарифа кончилось: за новую сделку модели не платим, начатую читаем дальше', async (t) => {
  const h = await open(t);
  if (!h) return;
  await h.say('c-1', 'user', 'Сколько стоит ремонт ванной?', ago(30));
  assert.equal(await h.reader(0).sweep(), 0);
  assert.equal(h.asked.length, 0);
  assert.equal(await h.reader(1).sweep(), 1, 'место появилось — разговор прочитан');
  await h.say('c-1', 'user', 'Беру, давайте завтра замер', ago(20));
  assert.equal(await h.reader(0).sweep(), 1);
  assert.equal((await h.deals()).length, 1);
});
