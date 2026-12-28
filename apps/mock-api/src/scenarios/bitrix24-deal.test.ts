import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBitrix24Webhook, type Bitrix24Webhook } from '../bitrix24/api.js';
import { createBitrix24Store } from '../bitrix24/store.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { runMigrations } from '../db/migrate.js';
import type { OwnerNoticeDeps } from '../google/delivery-runtime.js';
import { createFakeBitrix24, FAKE_BITRIX24_LINK } from '../testing/fake-bitrix24.js';
import { openTestSql } from '../testing/sql.js';
import { scenarioActions, undoAction } from './actions.js';
import { DEAL_UNDO_MS } from './crm-deal.js';
import type { ScenarioSpec } from './format.js';
import { ScenarioRunner } from './runner.js';
import { actionQuestion } from './runtime.js';
import { ScenarioStore } from './store.js';

/** Сделка в Bitrix24 из сценария: настоящие исполнитель и хранилища, подставной Bitrix24. */

const spec: ScenarioSpec = {
  schemaVersion: 1,
  name: 'Заявки в CRM',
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
const webhook = parseBitrix24Webhook(FAKE_BITRIX24_LINK) as Bitrix24Webhook;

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
  const state = { enabled: true, amocrmAsked: 0 };
  const store = new ScenarioStore(sql.runner, () => time.now);
  const links = createBitrix24Store({ secret: 'bitrix24-deal-test-secret-32-chars!' });
  await links.connect('u-a', webhook);
  const fake = createFakeBitrix24();
  const deps = {
    sheets: { withSheet: async () => ({ ok: false as const, code: 'disconnected', retry: false }) },
    notice: { ownerEmail: () => null, log: () => undefined } as unknown as OwnerNoticeDeps,
    crm: {
      amocrm: {
        access: async () => {
          state.amocrmAsked += 1;
          return 'disconnected' as const;
        },
      },
      bitrix24: {
        store: links,
        enabledFor: () => state.enabled,
        fetchImpl: fake.fetchImpl,
        now: () => time.now,
      },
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
  const go = async (
    contact = '+7 700 000 00 00',
    mode: 'live' | 'trial' = 'live',
    question = 'Сколько стоит?',
  ) => {
    count += 1;
    const run = (await store.startRun({
      userId: 'u-a',
      scenarioId: made.id,
      scenarioVersion: 1,
      mode,
      eventKey: `form:${count}`,
      data: { 'event.name': 'Айгерим', 'event.contact': contact, 'event.question': question },
    }))!;
    await runner.kick(run.id);
    return async () => (await store.actionsOf(run.id))[0]!;
  };
  const later = async (ms: number) => {
    time.now += ms;
    await runner.sweep();
  };
  const undo = (id: string) => undoAction({ ...deps, store }, 'u-a', id);
  const deals = () => [...fake.deals.values()];
  const sent = (method: string) => fake.requests.filter((request) => request.method === method);
  return { fake, state, links, go, later, undo, deals, sent };
}

test('сделка с контактом и комментарием; чужая разметка обезврежена; вопрос называет Bitrix24', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const action = await (
    await env.go(undefined, 'live', '[url=https://evil.example]Скидка[/url] <b>')
  )();
  const [deal] = env.deals();
  assert.equal(deal!.title, 'Айгерим: кухня');
  assert.equal(deal!.comments, 'Вопрос: (url=https://evil.example)Скидка(/url) ‹b›');
  assert.deepEqual([deal!.originatorId, deal!.originId], ['ketner', action.id]);
  assert.deepEqual(deal!.contactsId, [901]);
  assert.deepEqual(
    [...env.fake.contacts.values()],
    [
      {
        id: 901,
        name: 'Айгерим',
        phone: [{ valueTypeId: 'WORK', value: '+7 700 000 00 00' }],
      },
    ],
  );
  assert.equal(action.status, 'done');
  assert.equal(action.targetUrl, `https://${webhook.host}/crm/deal/details/${deal!.id}/`);
  assert.match(
    actionQuestion(action),
    /^Создать сделку в Bitrix24\?\nАйгерим: кухня\nКонтакт: \+7/,
  );
  assert.equal(env.state.amocrmAsked, 0);
});

test('контакт уже есть: привязан самый ранний и не изменён', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const known = { name: 'Другое имя', phone: [{ valueTypeId: 'WORK', value: '+77000000000' }] };
  env.fake.contacts.set(40, { id: 40, ...known });
  env.fake.contacts.set(30, { id: 30, ...known });
  await env.go('8 (700) 000-00-00');
  assert.deepEqual(env.deals()[0]!.contactsId, [30]);
  assert.equal(env.sent('crm.contact.add').length, 0);
  assert.deepEqual(env.fake.contacts.get(30), { id: 30, ...known });
});

test('ник и непринятый контакт — в комментарий; проба помечена в названии', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.go('@aigerim', 'trial');
  assert.equal(env.deals()[0]!.title, 'Проба: Айгерим: кухня');
  assert.equal(env.deals()[0]!.comments, 'Вопрос: Сколько стоит?\nКонтакт: @aigerim');

  env.fake.on.set('crm.contact.add', {
    status: 400,
    body: { error: { code: 'BITRIX_REST_V3_EXCEPTION_VALIDATION_DTOVALIDATIONEXCEPTION' } },
  });
  const action = await (await env.go())();
  assert.equal(action.status, 'done');
  assert.equal(env.deals()[1]!.contactsId, undefined);
  assert.match(env.deals()[1]!.comments!, /Контакт: \+7 700 000 00 00$/);
});

test('ответ потерян, а сделка создана: повтор её находит; в пробе — «не знаем»', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.on.set('crm.deal.add', 'lost_after');
  const action = await env.go();
  assert.notEqual((await action()).status, 'done');
  await env.later(2 * MINUTE);
  assert.equal((await action()).status, 'done');
  assert.equal(env.deals().length, 1);
  assert.equal(env.sent('crm.deal.add').length, 1);

  env.fake.on.set('crm.deal.add', 'lost_after');
  assert.equal((await (await env.go(undefined, 'trial'))()).status, 'unknown');
});

test('сделка создана, но прочитать её нельзя: готово, без отмены', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.on.set('crm.deal.get', {
    status: 403,
    body: { error: { code: 'BITRIX_REST_V3_EXCEPTION_ACCESSDENIEDEXCEPTION' } },
  });
  const action = await (await env.go())();
  assert.equal(action.status, 'done');
  assert.ok(action.targetUrl);
  assert.deepEqual(await env.undo(action.id), { result: 'not_available' });
});

test('отказ по существу — без повторов; лимит — повтор позже', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.on.set('crm.deal.add', {
    status: 403,
    body: { error: { code: 'BITRIX_REST_V3_EXCEPTION_ACCESSDENIEDEXCEPTION' } },
  });
  const refused = await (await env.go())();
  assert.deepEqual([refused.status, refused.errorCode], ['failed', 'forbidden']);

  env.fake.on.set('crm.deal.add', { status: 503, body: { error: 'QUERY_LIMIT_EXCEEDED' } });
  const busy = await env.go();
  env.fake.on.clear();
  await env.later(2 * MINUTE);
  assert.equal((await busy()).status, 'done');
  assert.equal(env.deals().length, 1);
});

test('вебхук удалили: сделка ждёт новой ссылки и создаётся; раздел закрыт — запросов нет', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.code = 'newnewnew1234567';
  const action = await env.go();
  assert.equal(env.links.activeOf('u-a')?.status, 'reconnect_required');
  assert.equal(env.links.activeOf('u-a')?.lastErrorCode, 'unauthorized');
  await env.links.connect('u-a', { ...webhook, code: env.fake.code });
  await env.later(2 * MINUTE);
  assert.equal((await action()).status, 'done');

  env.state.enabled = false;
  const sent = env.fake.requests.length;
  assert.notEqual((await (await env.go())()).status, 'done');
  assert.equal(env.fake.requests.length, sent);
});

test('CRM сменили посреди повторов: во второй CRM сделка не появляется', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.next = 'lost';
  const action = await env.go();
  await env.links.disconnect('u-a');
  await env.later(2 * MINUTE);
  assert.notEqual((await action()).status, 'done');
  assert.equal(env.state.amocrmAsked, 0);
  // Новый запуск — уже в amoCRM.
  await env.go();
  assert.equal(env.state.amocrmAsked, 1);
});

test('прежний сбой не портит новую ссылку; тариф Bitrix24 проходит сам', async () => {
  const links = createBitrix24Store({ secret: 'bitrix24-deal-test-secret-32-chars!' });
  await links.connect('u-a', { ...webhook, code: 'newnewnew1234567' });
  await links.noted('u-a', webhook, 'unauthorized');
  await links.noted('u-b', webhook, 'unauthorized');
  assert.equal(links.activeOf('u-a')?.status, 'connected');
  const current = links.webhookOf('u-a')!;
  await links.noted('u-a', current, 'unavailable');
  assert.equal(links.activeOf('u-a')?.lastErrorCode, null);
  await links.noted('u-a', current, 'no_plan');
  assert.deepEqual(
    [links.activeOf('u-a')?.status, links.activeOf('u-a')?.lastErrorCode],
    ['connected', 'no_plan'],
  );
  await links.noted('u-a', current, null);
  assert.equal(links.activeOf('u-a')?.lastErrorCode, null);
});

test('«Закрыть сделку»: на провальную стадию; изменённую и чужую не трогаем', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const first = await (await env.go())();
  assert.deepEqual(await env.undo(first.id), { result: 'undone' });
  assert.equal(env.deals()[0]!.stageId, 'LOSE');
  assert.deepEqual(await env.undo(first.id), { result: 'not_available' });

  const moved = await (await env.go())();
  env.deals()[1]!.opportunity = 5_000;
  assert.deepEqual(await env.undo(moved.id), { result: 'changed', url: moved.targetUrl });
  assert.equal(env.deals()[1]!.stageId, 'NEW');

  const deleted = await (await env.go())();
  env.fake.deals.delete(env.deals()[2]!.id);
  assert.deepEqual(await env.undo(deleted.id), { result: 'undone' });

  const other = await (await env.go())();
  await env.links.connect('u-a', { ...webhook, host: 'other.bitrix24.kz' });
  assert.deepEqual(await env.undo(other.id), { result: 'failed', code: 'other_account' });
  assert.equal(env.sent('crm.deal.update').length, 1);

  await env.links.connect('u-a', webhook);
  await env.later(DEAL_UNDO_MS + MINUTE);
  assert.deepEqual(await env.undo(other.id), { result: 'not_available' });
});
