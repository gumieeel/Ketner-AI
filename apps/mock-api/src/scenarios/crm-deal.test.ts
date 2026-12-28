import assert from 'node:assert/strict';
import test from 'node:test';
import { createBitrix24Store } from '../bitrix24/store.js';
import type { OwnerNoticeDeps } from '../google/delivery-runtime.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import {
  FAKE_AMOCRM_HOST,
  FAKE_PIPELINE,
  FAKE_STAGE,
  createFakeAmocrm,
} from '../testing/fake-amocrm.js';
import { findNewAmocrmDeal } from '../n8n/amocrm-api.js';
import { openTestSql } from '../testing/sql.js';
import { scenarioActions, undoAction } from './actions.js';
import { DEAL_UNDO_MS, dealName, type DealDeps } from './crm-deal.js';
import type { ScenarioSpec } from './format.js';
import { ScenarioRunner } from './runner.js';
import { actionQuestion } from './runtime.js';
import { ScenarioStore } from './store.js';

/** Сделка из сценария: настоящие исполнитель и хранилище, подставная amoCRM. */

const spec: ScenarioSpec = {
  schemaVersion: 1,
  name: 'Заявки в amoCRM',
  event: { type: 'form.submitted' },
  steps: [
    {
      key: 'deal',
      do: 'record.create_external',
      title: '{event.name}: кухня',
      note: 'Вопрос: {event.question}',
      approval: 'auto',
    },
  ],
};
const MINUTE = 60_000;

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
  );
  const time = { now: Date.parse('2026-12-24T10:00:00.000Z') };
  const store = new ScenarioStore(sql.runner, () => time.now);
  const amo = createFakeAmocrm();
  amo.now = () => time.now;
  const link = { host: FAKE_AMOCRM_HOST, broken: null as null | 'reconnect', renewed: 0 };
  const token = { value: amo.accessToken };
  const crm: DealDeps = {
    access: async (_userId, renew) => {
      if (link.broken) return link.broken;
      if (renew) {
        link.renewed += 1;
        token.value = amo.accessToken;
      }
      return { host: link.host, accessToken: token.value };
    },
    fetchImpl: amo.fetchImpl,
    now: () => time.now,
  };
  const deps = {
    sheets: { withSheet: async () => ({ ok: false as const, code: 'disconnected', retry: false }) },
    notice: { ownerEmail: () => null, log: () => undefined } as unknown as OwnerNoticeDeps,
    crm: {
      amocrm: crm,
      bitrix24: { store: createBitrix24Store({ secret: 'x'.repeat(32) }), enabledFor: () => false },
    },
    now: () => time.now,
  };
  const runner = new ScenarioRunner({
    store,
    handlers: scenarioActions(deps),
    languageOf: () => 'ru',
    askOwner: async () => undefined,
    onFailed: async () => undefined,
    now: () => time.now,
  });
  const made = await store.create({
    userId: 'u-a',
    agentId: 'sol-a',
    spec,
    source: 'described',
    createdBy: 'ai',
  });
  await store.trialPassed('u-a', made.id, 1);
  await store.enable('u-a', made.id, made.version, 1);
  let count = 0;
  const go = async (contact = '+7 700 000 00 00', mode: 'live' | 'trial' = 'live') => {
    count += 1;
    const run = (await store.startRun({
      userId: 'u-a',
      scenarioId: made.id,
      scenarioVersion: 1,
      mode,
      eventKey: `form:${count}`,
      data: {
        'event.name': 'Айгерим',
        'event.contact': contact,
        'event.question': 'Сколько стоит?',
      },
    }))!;
    await runner.kick(run.id);
    return async () => (await store.actionsOf(run.id))[0]!;
  };
  const later = async (ms: number) => {
    time.now += ms;
    await runner.sweep();
  };
  const undo = (id: string) => undoAction({ ...deps, store }, 'u-a', id);
  const deals = () => [...amo.deals.values()];
  return { amo, link, token, store, go, later, undo, deals };
}

test('сделка с контактом, примечанием и ссылкой: первый этап главной воронки', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const action = await (await env.go())();
  const [deal] = env.deals();
  assert.equal(deal!.name, dealName('Айгерим: кухня', action.id, false));
  assert.deepEqual([deal!.pipeline_id, deal!.status_id], [FAKE_PIPELINE, FAKE_STAGE]);
  assert.deepEqual(deal!.contacts, [
    {
      name: 'Айгерим',
      custom_fields_values: [
        { field_code: 'PHONE', values: [{ enum_code: 'WORK', value: '+7 700 000 00 00' }] },
      ],
    },
  ]);
  assert.deepEqual(deal!.notes, ['Вопрос: Сколько стоит?']);
  assert.equal(action.status, 'done');
  assert.equal(action.targetUrl, `https://${FAKE_AMOCRM_HOST}/leads/detail/${deal!.id}`);
  assert.equal(action.details.noteMissing, undefined);
  assert.match(actionQuestion(action), /^Создать сделку в amoCRM\?\nАйгерим: кухня\nКонтакт: \+7/);
});

test('ник вместо телефона — в примечание; проба помечена в названии', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.go('@aigerim', 'trial');
  const [deal] = env.deals();
  assert.match(deal!.name, /^Проба: Айгерим/);
  assert.deepEqual(deal!.contacts, [{ name: 'Айгерим' }]);
  assert.deepEqual(deal!.notes, ['Вопрос: Сколько стоит?\nКонтакт: @aigerim']);
});

test('ответ потерян, а сделка создана: повтор её находит, второй сделки нет', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.amo.nextCreate = 'lost';
  const action = await env.go();
  assert.notEqual((await action()).status, 'done');
  await env.later(2 * MINUTE);
  assert.equal(env.deals().length, 1);
  assert.equal((await action()).status, 'done');
  // Примечание до обрыва не дошло — владелец видит это, а не «всё записано».
  assert.equal((await action()).details.noteMissing, true);
});

test('поток сделок: свою ищем и дальше первой страницы; не нашли среди всех — не «точно нет»', async () => {
  const amo = createFakeAmocrm();
  const add = (count: number, name: string) => {
    for (let left = count; left > 0; left -= 1) {
      const id = 9001 + amo.deals.size;
      amo.deals.set(id, {
        id,
        name,
        price: 0,
        pipeline_id: FAKE_PIPELINE,
        status_id: FAKE_STAGE,
        created_at: 100,
        is_deleted: false,
        contacts: [],
        notes: [],
      });
    }
  };
  const find = () => findNewAmocrmDeal(FAKE_AMOCRM_HOST, amo.accessToken, '#m1', 0, amo.fetchImpl);
  add(300, 'Чужая');
  assert.equal(await find(), null);
  add(1, 'Кухня #m1');
  assert.equal((await find())?.name, 'Кухня #m1');
  amo.deals.clear();
  add(1_000, 'Чужая');
  await assert.rejects(find());
});

test('проба с потерянным ответом: «не знаем», а не «не получилось»', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.amo.nextCreate = 'lost';
  assert.equal((await (await env.go(undefined, 'trial'))()).status, 'unknown');
});

test('amoCRM не приняла сделку — отказ без повторов; не оплачена — ждём', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.amo.nextCreate = 400;
  const refused = await (await env.go())();
  assert.deepEqual([refused.status, refused.errorCode], ['failed', 'rejected']);

  env.amo.apiStatus = 402;
  const unpaid = await env.go();
  assert.equal(env.deals().length, 0);
  env.amo.apiStatus = null;
  await env.later(2 * MINUTE);
  assert.equal((await unpaid()).status, 'done');
  assert.equal(env.deals().length, 1);
});

test('токен отклонён — один раз берём новый; доступ отозван — сделки нет', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.token.value = 'expired';
  assert.equal((await (await env.go())()).status, 'done');
  assert.equal(env.link.renewed, 1);
  env.link.broken = 'reconnect';
  assert.notEqual((await (await env.go())()).status, 'done');
  assert.equal(env.deals().length, 1);
});

test('примечание не записалось: сделка есть, и это видно', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.amo.noteStatus = 500;
  const action = await (await env.go())();
  assert.deepEqual([action.status, action.details.noteMissing], ['done', true]);
});

test('«Закрыть сделку»: в нереализованные; изменённую и чужую не трогаем', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const first = await (await env.go())();
  assert.deepEqual(await env.undo(first.id), { result: 'undone' });
  assert.equal(env.deals()[0]!.status_id, 143);
  assert.deepEqual(await env.undo(first.id), { result: 'not_available' });

  const moved = await (await env.go())();
  env.deals()[1]!.status_id = 8002;
  assert.deepEqual(await env.undo(moved.id), { result: 'changed', url: moved.targetUrl });
  assert.equal(env.deals()[1]!.status_id, 8002);

  const other = await (await env.go())();
  env.link.host = 'other.amocrm.ru';
  assert.deepEqual(await env.undo(other.id), { result: 'failed', code: 'other_account' });
  assert.equal(env.deals()[2]!.status_id, FAKE_STAGE);

  env.link.host = FAKE_AMOCRM_HOST;
  await env.later(DEAL_UNDO_MS + MINUTE);
  assert.deepEqual(await env.undo(other.id), { result: 'not_available' });
});
