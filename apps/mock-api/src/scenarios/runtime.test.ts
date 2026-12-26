import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { createFakeScenarioSheets } from '../testing/fake-scenario-sheets.js';
import { openTestSql } from '../testing/sql.js';
import type { ScenarioSpec } from './format.js';
import { actionQuestion, createScenarioRuntime } from './runtime.js';
import { ScenarioStore } from './store.js';

/** Вопрос владельцу и его ответ кнопкой: что написано, кто решает, сколько раз выполнится. */

const spec: ScenarioSpec = {
  schemaVersion: 1,
  name: 'Заявки',
  event: { type: 'form.submitted' },
  steps: [
    {
      key: 'row',
      do: 'sheet.append_row',
      values: [{ column: 'Имя', value: '{event.name}' }],
      approval: 'owner',
    },
  ],
};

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
  const store = new ScenarioStore(sql.runner);
  const google = createFakeScenarioSheets();
  const state = { telegram: true, slow: null as Promise<void> | null, enabled: true };
  const asked: Array<{ html: string; id: string }> = [];
  const messages: string[] = [];
  const runtime = createScenarioRuntime({
    store: () => store,
    enabled: () => state.enabled,
    siteUrl: () => 'https://example.com',
    decisionWaitMs: 300,
    sheets: {
      withSheet: async (_userId, run) => {
        await state.slow;
        return { ok: true, value: await run({ accessToken: 't', spreadsheetId: 'sheet-1' }) };
      },
    },
    notice: {
      ownerEmail: () => null,
      telegram: {
        canNotify: () => true,
        notifyOwner: async (_userId, html) => messages.push(html),
      },
      log: () => undefined,
    },
    askInTelegram: async (_userId, html, id) => {
      if (!state.telegram) throw new Error('нет связи');
      asked.push({ html, id });
    },
    fetchImpl: google.fetchImpl,
  });
  const made = await store.create({
    userId: 'u-a',
    agentId: 'sol-a',
    spec,
    source: 'starter',
    createdBy: 'starter',
  });
  await store.trialPassed('u-a', made.id, 1);
  await store.enable('u-a', made.id, made.version, 1);
  let count = 0;
  const lead = async (name: string) => {
    count += 1;
    const run = await store.startRun({
      userId: 'u-a',
      scenarioId: made.id,
      scenarioVersion: 1,
      mode: 'live',
      eventKey: `form:${count}`,
      data: { 'event.name': name },
    });
    await runtime.runner()!.kick(run!.id);
  };
  return { store, google, state, asked, messages, runtime, lead };
}

test('вопрос говорит, что будет сделано; «да» выполняет один раз, чужой не решает', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.lead('<a href="x">Тимур');
  const { html, id } = env.asked[0]!;
  assert.match(html, /Добавить строку в таблицу\?\nИмя: &#60;a href=/);
  assert.equal((await env.runtime.decide('u-b', id, true)).ok, false);
  assert.equal(env.google.state.writes, 0);
  assert.deepEqual(await env.runtime.decide('u-a', id, true), { ok: true, message: 'Готово' });
  assert.equal((await env.runtime.decide('u-a', id, true)).ok, false, 'второе нажатие');
  assert.equal(env.google.state.writes, 1);

  await env.lead('Айгерим');
  const no = await env.runtime.decide('u-a', env.asked[1]!.id, false);
  assert.equal(no.message, 'Отклонено — действие не выполнено');
  assert.equal(env.google.state.writes, 1);
});

test('сервис отвечает долго: на нажатие отвечаем сразу, действие доделывается', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.lead('Тимур');
  let release = () => {};
  env.state.slow = new Promise((resolve) => (release = resolve));
  const answer = await env.runtime.decide('u-a', env.asked[0]!.id, true);
  assert.deepEqual(answer, { ok: true, message: 'Принято, выполняем' });
  release();
  for (let n = 0; n < 100; n += 1) {
    if ((await env.store.action('u-a', env.asked[0]!.id))?.status === 'done') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await env.store.action('u-a', env.asked[0]!.id))?.status, 'done');
});

test('кнопки не дошли — обычное сообщение со ссылкой; сценарии выключены — решения нет', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.state.telegram = false;
  await env.lead('Тимур');
  assert.match(env.messages[0]!, /ждёт вашего решения[\s\S]*Тимур[\s\S]*https:\/\/example\.com/);
  env.state.enabled = false;
  const [action] = await env.store.journal('u-a', { limit: 1 });
  assert.equal((await env.runtime.decide('u-a', action!.id, true)).ok, false);
  assert.equal(env.google.state.writes, 0);
});

test('самый длинный вопрос помещается в сообщение Telegram', () => {
  const columns = Array.from({ length: 15 }, () => 'к'.repeat(60));
  const cells = columns.map(() => 'я'.repeat(2_000));
  const text = actionQuestion({ action: 'sheet.append_row', details: { columns, cells } });
  assert.ok(text.length + 300 < 4_096);
});
