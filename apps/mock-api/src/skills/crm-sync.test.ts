import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { parseBitrix24Webhook, type Bitrix24Webhook } from '../bitrix24/api.js';
import { createBitrix24Store } from '../bitrix24/store.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { ScenarioStore } from '../scenarios/store.js';
import {
  FAKE_AMOCRM_HOST,
  FAKE_PIPELINE,
  FAKE_STAGE,
  createFakeAmocrm,
} from '../testing/fake-amocrm.js';
import { FAKE_BITRIX24_LINK, createFakeBitrix24 } from '../testing/fake-bitrix24.js';
import { openTestSql } from '../testing/sql.js';
import { crmLink } from './crm-link.js';
import { CrmSetup } from './crm-setup.js';
import { suggestStages, type CrmKind } from './crm-stages.js';
import { CrmStore, crmActionId } from './crm-store.js';
import { CrmSync } from './crm-sync.js';
import { DealStore } from './deal-store.js';
import { newDeal, type Deal } from './deals.js';

/** Сделки «Продаж» в amoCRM и Bitrix24: база настоящая, обе CRM — подделки. */

const NOW = Date.UTC(2027, 0, 13, 9);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const webhook = parseBitrix24Webhook(FAKE_BITRIX24_LINK) as Bitrix24Webhook;

test('этапы по названиям: вперёд по воронке, непонятное — на предыдущий', () => {
  const stages = (...names: string[]) => names.map((name) => ({ id: name, name }));
  const suggest = (...names: string[]) => Object.values(suggestStages(stages(...names)));
  assert.deepEqual(suggest('Новая заявка', 'Переговоры', 'Отправили КП', 'Договор', 'Монтаж'), [
    'Новая заявка',
    'Переговоры',
    'Отправили КП',
    'Договор',
  ]);
  assert.deepEqual(suggest('Одна'), ['Одна', 'Одна', 'Одна', 'Одна']);
  // «Договор» стоит раньше «КП»: назад не идём.
  assert.deepEqual(suggest('Вход', 'Договор', 'КП'), ['Вход', 'Вход', 'КП', 'КП']);
});

async function setup(t: TestContext, kind: CrmKind) {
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
  const state = { open: true, template: false, allowed: true, host: FAKE_AMOCRM_HOST };
  const amo = createFakeAmocrm();
  amo.now = () => clock.now;
  const bitrix = createFakeBitrix24();
  const links = createBitrix24Store({ secret: 'crm-sync-test-secret-32-characters!' });
  if (kind === 'bitrix24') await links.connect('u-a', webhook);
  const link = (userId: string) =>
    crmLink(
      {
        amocrm: {
          access: async () =>
            kind === 'amocrm' && userId === 'u-a'
              ? { host: state.host, accessToken: amo.accessToken }
              : 'disconnected',
          fetchImpl: amo.fetchImpl,
          now: () => clock.now,
        },
        bitrix24: {
          store: links,
          enabledFor: () => true,
          fetchImpl: bitrix.fetchImpl,
          now: () => clock.now,
        },
      },
      userId,
    );
  const deals = new DealStore(sql.runner, () => clock.now);
  const journal = new ScenarioStore(sql.runner, () => clock.now);
  const store = new CrmStore(sql.runner, () => clock.now);
  const deps = {
    store: () => store,
    link,
    templateOn: () => state.template,
    now: () => clock.now,
  };
  const crm = new CrmSetup(deps);
  const sync = () =>
    new CrmSync({
      ...deps,
      deals: () => deals,
      enabledFor: () => state.open,
      allowed: async () => state.allowed,
    });
  await deals.saveSettings('u-a', { enabled: true });
  const sweep = async (after = MINUTE) => {
    clock.now += after;
    await sync().sweep();
  };
  /** Включить с этапами, которые предложил Ketner. */
  const enable = async (pipelineId?: number) => {
    const offered = await crm.stages('u-a');
    assert.ok(offered.ok);
    const id = pipelineId ?? offered.value.pipelineId;
    const stages = offered.value.pipelines.find((pipeline) => pipeline.id === id)!.suggested;
    assert.deepEqual(await crm.save('u-a', { enabled: true, pipelineId: id, stages }), {
      ok: true,
    });
  };
  const add = async (change: Partial<Deal> = {}) => {
    const deal: Deal = {
      ...newDeal(
        'u-a',
        {
          at: new Date(clock.now).toISOString(),
          agentId: 'sol-a',
          conversationId: null,
          sourceKey: null,
          source: 'form',
          title: 'Ремонт ванной',
          name: 'Марат',
          contact: '+7 700 000 00 00',
        },
        'new',
      ),
      ...change,
    };
    assert.ok(await deals.create(deal));
    return deal;
  };
  const get = async (deal: Deal) => (await deals.get('u-a', deal.id))!;
  const row = async (deal: Deal) =>
    (
      await q<Record<string, unknown>>(
        `SELECT action, status, counted, error_code, details, target_url FROM ai_actions WHERE id = $1`,
        [crmActionId(deal.id)],
      )
    )[0]!;
  return { q, journal, clock, state, amo, bitrix, deals, store, crm, sweep, enable, add, get, row };
}

test('amoCRM: создана один раз, этап и сумма идут следом, старые сделки не трогаем', async (t) => {
  const h = await setup(t, 'amocrm');
  if (!h) return;
  await h.add({ title: 'Была до включения' });
  h.clock.now += MINUTE;
  assert.deepEqual(await h.crm.view('u-a'), {
    crm: 'amocrm',
    account: FAKE_AMOCRM_HOST,
    enabled: false,
    problem: null,
  });
  await h.enable();
  assert.equal((await h.crm.view('u-b')).crm, null);

  const deal = await h.add();
  await h.sweep();
  await h.sweep();
  const [made] = [...h.amo.deals.values()];
  assert.equal(h.amo.deals.size, 1);
  assert.match(made!.name, /^Ремонт ванной · /);
  assert.deepEqual([made!.pipeline_id, made!.status_id], [FAKE_PIPELINE, FAKE_STAGE]);
  assert.match(JSON.stringify(made!.contacts), /\+7 700 000 00 00/);
  assert.equal((await h.get(deal)).crmRef, `${FAKE_AMOCRM_HOST}/${made!.id}`);
  const row = await h.row(deal);
  assert.deepEqual([row.status, row.counted], ['done', true]);
  assert.equal(row.target_url, `https://${FAKE_AMOCRM_HOST}/leads/detail/${made!.id}`);

  // Цена и этап; правка со старой копией сделки связь с CRM не стирает.
  await h.deals.edit('u-a', deal.id, { amount: 450_000.4, stage: 'offered' });
  await h.sweep();
  assert.deepEqual([made!.price, made!.status_id], [450_000, 8002]);
  assert.ok((await h.get(deal)).crmRef);
  await h.deals.edit('u-a', deal.id, { stage: 'won' });
  await h.sweep();
  assert.equal(made!.status_id, 142);
  // Ничего не изменилось — ни одного запроса.
  const asked = h.amo.requests.length;
  await h.sweep();
  assert.equal(h.amo.requests.length, asked);
  // Чужая валюта — не число в CRM.
  const dollars = await h.add({ amount: 900, currency: 'USD' });
  await h.sweep();
  assert.equal(h.amo.deals.size, 2);
  assert.equal([...h.amo.deals.values()][1]!.price, 0);
  assert.ok((await h.get(dollars)).crmRef);
});

test('amoCRM: сдвинули или удалили руками — Ketner не спорит, контакт дописывает', async (t) => {
  const h = await setup(t, 'amocrm');
  if (!h) return;
  await h.enable();
  const deal = await h.add({ customerContact: null });
  await h.sweep();
  const [made] = [...h.amo.deals.values()];
  made!.status_id = 8002;
  await h.deals.edit('u-a', deal.id, {
    stage: 'won',
    amount: 1_000,
    customerContact: '+7 701 111 11 11',
  });
  await h.sweep();
  assert.deepEqual([made!.status_id, made!.price], [8002, 1_000], 'этап — их, сумма — наша');
  assert.match(made!.notes.at(-1)!, /Контакт: \+7 701 111 11 11/);
  const notes = made!.notes.length;
  await h.deals.edit('u-a', deal.id, { title: 'Другое' });
  await h.sweep();
  assert.equal(made!.notes.length, notes, 'контакт — один раз');

  made!.is_deleted = true;
  await h.deals.edit('u-a', deal.id, { amount: 2_000 });
  await h.sweep();
  await h.sweep();
  assert.equal(made!.price, 1_000);
  assert.equal(h.amo.deals.size, 1, 'удалённую заново не создаём');
});

test('amoCRM: ответ потерян — вторая не создаётся; примечание не прошло — этап не «чужой»', async (t) => {
  const h = await setup(t, 'amocrm');
  if (!h) return;
  await h.enable();
  h.amo.nextCreate = 'lost';
  const deal = await h.add({ customerContact: null });
  await h.sweep();
  assert.equal((await h.row(deal)).status, 'running');
  await h.sweep();
  assert.equal((await h.get(deal)).crmRef, null, 'пауза ещё не прошла');
  await h.sweep(10 * MINUTE);
  assert.equal(h.amo.deals.size, 1);
  assert.ok((await h.get(deal)).crmRef);

  const [made] = [...h.amo.deals.values()];
  h.amo.noteStatus = 500;
  await h.deals.edit('u-a', deal.id, { stage: 'offered', customerContact: 'a@b.kz' });
  await h.sweep();
  assert.equal(made!.status_id, 8002);
  h.amo.noteStatus = null;
  await h.sweep(11 * MINUTE);
  assert.match(made!.notes.at(-1)!, /a@b\.kz/);
  await h.deals.edit('u-a', deal.id, { stage: 'won' });
  await h.sweep();
  assert.equal(made!.status_id, 142);
});

test('amoCRM: сутки без ответа — «не создана», отказ — сразу; причина видна владельцу', async (t) => {
  const h = await setup(t, 'amocrm');
  if (!h) return;
  await h.enable();
  h.amo.apiStatus = 402;
  const deal = await h.add();
  await h.sweep();
  h.clock.now += 20 * MINUTE;
  await h.journal.closeInterruptedMessages();
  assert.equal((await h.row(deal)).status, 'running', 'обход оборванных отправок её не трогает');
  await h.sweep(25 * HOUR);
  assert.deepEqual(
    [(await h.row(deal)).status, (await h.crm.view('u-a')).problem],
    ['failed', 'payment_required'],
  );
  h.amo.apiStatus = null;
  h.amo.nextCreate = 400;
  const next = await h.add();
  await h.sweep();
  assert.equal((await h.row(next)).error_code, 'rejected');
  await h.sweep(HOUR);
  assert.equal(h.amo.deals.size, 0, 'отказанное не повторяем');
});

test('сделку сценария берём, а не создаём вторую; пока сценарий идёт — ждём', async (t) => {
  const h = await setup(t, 'amocrm');
  if (!h) return;
  await h.enable();
  const scenario = await h.journal.create({
    userId: 'u-a',
    agentId: 'sol-a',
    spec: {
      schemaVersion: 1,
      name: 'Заявки',
      event: { type: 'form.submitted' },
      steps: [
        { key: 'deal', do: 'record.create_external', title: '{event.name}', approval: 'auto' },
      ],
    },
    source: 'described',
    createdBy: 'ai',
  });
  const run = (await h.journal.startRun({
    userId: 'u-a',
    scenarioId: scenario.id,
    scenarioVersion: 1,
    mode: 'live',
    eventKey: 'form:1',
    data: {},
  }))!;
  const deal = await h.add({ sourceKey: 'form:1', amount: 700, currency: 'KZT' });
  await h.sweep();
  assert.equal(h.amo.deals.size, 0);

  h.amo.deals.set(5, {
    id: 5,
    name: 'Марат · K-x',
    price: 0,
    pipeline_id: FAKE_PIPELINE,
    status_id: FAKE_STAGE,
    created_at: 0,
    is_deleted: false,
    contacts: [],
    notes: [],
  });
  await h.q(
    `UPDATE scenario_runs SET status = 'done', finished_at = now(), lease_until = NULL WHERE id = $1`,
    [run.id],
  );
  await h.q(
    `INSERT INTO ai_actions (id, user_id, scenario_id, run_id, step_key, origin, action, status,
       details, target_ref, created_at)
     VALUES ('ac${'v'.repeat(24)}', 'u-a', $1, $2, 'deal', 'scenario',
       'record.create_external', 'done', $3::text::jsonb, $4, $5::timestamptz)`,
    [
      scenario.id,
      run.id,
      JSON.stringify({
        crm: 'amocrm',
        amount: null,
        contact: '+7 700 000 00 00',
        pipelineId: FAKE_PIPELINE,
        statusId: FAKE_STAGE,
      }),
      `${FAKE_AMOCRM_HOST}/5`,
      new Date(h.clock.now).toISOString(),
    ],
  );
  await h.sweep();
  assert.equal(h.amo.deals.size, 1);
  assert.equal((await h.get(deal)).crmRef, `${FAKE_AMOCRM_HOST}/5`);
  assert.equal((await h.row(deal)).action, 'deal.crm');
  await h.sweep();
  assert.equal(h.amo.deals.get(5)!.price, 700, 'сумму, которой сценарий не знал, передали');
  // Второй сделке того же клиента чужая ссылка не достаётся.
  await h.add({ sourceKey: 'form:2' });
  await h.sweep();
  assert.equal(h.amo.deals.size, 2);
});

test('когда не создаём: выключено, шаблон, лимит, другой аккаунт, разговор ещё не прочитан', async (t) => {
  const h = await setup(t, 'amocrm');
  if (!h) return;
  h.state.template = true;
  const offered = await h.crm.stages('u-a');
  assert.ok(offered.ok);
  const { pipelineId, stages } = offered.value;
  const choice = { enabled: true as const, pipelineId, stages };
  assert.deepEqual(await h.crm.save('u-a', choice), { ok: false, code: 'template_on' });
  h.state.template = false;
  assert.deepEqual(
    await h.crm.save('u-a', { ...choice, stages: { ...choice.stages, new: '142' } }),
    { ok: false, code: 'stage_missing' },
  );
  await h.enable();
  await h.q(
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
     VALUES ('c-1', 'sol-a', 'u-a', 'tg:1')`,
  );
  await h.add({ conversationId: 'c-1', customerContact: null });
  await h.sweep();
  assert.equal(h.amo.deals.size, 0, 'ждём, пока ИИ прочитает разговор');
  h.state.template = true;
  await h.sweep(31 * MINUTE);
  assert.equal((await h.crm.view('u-a')).problem, 'template_on');
  h.state.template = false;
  h.state.allowed = false;
  await h.sweep();
  h.state.allowed = true;
  h.state.open = false;
  await h.sweep();
  h.state.open = true;
  h.state.host = 'other.amocrm.ru';
  await h.sweep();
  assert.deepEqual([(await h.crm.view('u-a')).enabled, h.amo.deals.size], [false, 0]);
  h.state.host = FAKE_AMOCRM_HOST;
  await h.crm.save('u-a', { enabled: false });
  await h.sweep();
  assert.equal(h.amo.deals.size, 0);
  await h.enable();
  await h.sweep();
  assert.equal(h.amo.deals.size, 0, 'включили заново — старые не догоняем');
  const lost = await h.add({ stage: 'lost', closedAt: new Date(NOW).toISOString() });
  await h.sweep();
  assert.equal((await h.get(lost)).crmRef, null);
});

test('Bitrix24: своя воронка, этап вместе с воронкой, контакт — в ленту без разметки', async (t) => {
  const h = await setup(t, 'bitrix24');
  if (!h) return;
  await h.enable(5);
  const deal = await h.add({ customerContact: null, amount: 100, currency: 'KZT' });
  await h.sweep();
  const [made] = [...h.bitrix.deals.values()];
  assert.deepEqual([made!.categoryId, made!.stageId, made!.opportunity], [5, 'C5:NEW', 100]);
  assert.equal(made!.originId, crmActionId(deal.id));
  await h.deals.edit('u-a', deal.id, { stage: 'lost', customerContact: '[b]@marat[/b]' });
  await h.sweep();
  assert.equal(made!.stageId, 'C5:LOSE');
  assert.deepEqual(h.bitrix.timeline, [{ deal: made!.id, text: 'Контакт: (b)@marat(/b)' }]);
  // Вернули в работу — вернулась и там.
  await h.deals.edit('u-a', deal.id, { stage: 'talking' });
  await h.sweep();
  assert.equal(made!.stageId, 'C5:NEW');
  h.bitrix.deals.clear();
  await h.deals.edit('u-a', deal.id, { amount: 5 });
  await h.sweep();
  assert.equal(h.bitrix.deals.size, 0);
  assert.deepEqual(((await h.row(deal)).details as { mark: { gone?: true } }).mark.gone, true);
});
