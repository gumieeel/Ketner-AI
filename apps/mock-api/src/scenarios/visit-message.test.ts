import assert from 'node:assert/strict';
import test from 'node:test';
import type { BotConversation } from '../builder/types.js';
import type { Booking } from '../builder/worker/store.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import type { ScenarioActionDeps } from './actions.js';
import { scenarioActions } from './actions.js';
import type { ScenarioSpec } from './format.js';
import { ScenarioRunner, unsupportedSteps } from './runner.js';
import { actionQuestion } from './runtime.js';
import { ScenarioStore, type AiAction } from './store.js';

/** Сообщение клиенту о визите: одобряют слова, уходит одно, а нельзя написать — текст у владельца. */

const NOW = Date.parse('2026-12-24T10:00:00Z');
const HOUR = 60 * 60_000;
const BOOKING = `bk${'a'.repeat(24)}`;

const spec = (
  event: 'booking.missed' | 'booking.created' = 'booking.missed',
  approval: 'auto' | 'owner' = 'owner',
): ScenarioSpec => ({
  schemaVersion: 1,
  name: 'Не пришёл',
  event: { type: event },
  steps: [{ key: 'hi', do: 'message.send', write: 'Предложи другое время', approval }],
});

async function setup(
  t: test.TestContext,
  event: 'booking.missed' | 'booking.created',
  approval: 'auto' | 'owner' = 'owner',
) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  await sql.runner.query(
    `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
     VALUES ('sol-a', 'u-a', 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
  );
  await sql.runner.query(
    `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id)
     VALUES ('c-1', 'sol-a', 'u-a', 'tg:1')`,
  );
  const state = { now: NOW, reach: 'can_send', result: 'sent', composed: 0 };
  const visit = {
    id: BOOKING,
    userId: 'u-a',
    solutionId: 'sol-a',
    conversationId: 'c-1',
    status: 'confirmed',
    visitOutcome: event === 'booking.missed' ? 'no_show' : null,
    startsAt: new Date(NOW + (event === 'booking.missed' ? -HOUR : HOUR)).toISOString(),
  } as Booking;
  const written: string[] = [];
  const shown: Array<{ html: string; buttons: number }> = [];
  const asked: AiAction[] = [];
  const store = new ScenarioStore(sql.runner, () => state.now);
  const handlers = scenarioActions(
    {
      sheets: {} as ScenarioActionDeps['sheets'],
      notice: {
        telegram: { canNotify: () => true, notifyOwner: async () => undefined },
      } as unknown as ScenarioActionDeps['notice'],
      now: () => state.now,
      reply: {
        composeReply: async ({ visit: facts }) => {
          state.composed += 1;
          return { text: `Ждали вас <b>: ${facts?.service}`, ai: true };
        },
        sendWithLinks: async (_userId, html, buttons) => {
          shown.push({ html, buttons: buttons.length });
        },
      },
      visitMessages: {
        booking: async (_agentId, id) => (id === BOOKING ? visit : null),
        conversation: async () => ({ id: 'c-1', visitorId: 'tg:1' }) as BotConversation,
        reach: async () => state.reach,
        write: async (_booking, text) => {
          written.push(text);
          return state.result;
        },
      },
    },
    () => store,
  );
  const runner = new ScenarioRunner({
    store,
    handlers,
    languageOf: () => 'ru',
    askOwner: async (_scenario, action) => asked.push(action),
    onFailed: async () => undefined,
    now: () => state.now,
  });
  const made = await store.create({
    userId: 'u-a',
    agentId: 'sol-a',
    spec: spec(event, approval),
    source: 'described',
    createdBy: 'ai',
  });
  let count = 0;
  /** Событие одной записи приходит один раз, поэтому прошлый запуск убираем. */
  const start = async (mode: 'live' | 'trial' = 'live') => {
    count += 1;
    if (mode === 'live') {
      await sql.runner.query(`DELETE FROM scenario_runs WHERE mode = 'live'`);
    }
    const run = (await store.startRun({
      userId: 'u-a',
      scenarioId: made.id,
      scenarioVersion: 1,
      mode,
      eventKey: mode === 'trial' ? `trial:${count}` : `missed:${BOOKING}`,
      conversationId: mode === 'trial' ? null : 'c-1',
      data: {
        'event.name': 'Дана <i>',
        'event.contact': '+77000000000',
        'event.service': 'Стрижка',
        'event.starts_at': 'чт, 24 дек, 15:00',
      },
    }))!;
    await runner.kick(run.id);
    return { run, action: (await store.actionsOf(run.id))[0]! };
  };
  await start('trial');
  await store.enable('u-a', made.id, made.version, 1);
  const again = async (id: string) => (await store.action('u-a', id))!;
  return { sql, state, visit, written, shown, asked, store, runner, handlers, start, again };
}

test('владелец одобряет сам текст; после «Да» он уходит один раз', async (t) => {
  const env = await setup(t, 'booking.missed');
  if (!env) return;
  // Проба: клиенту ничего, владельцу — готовый текст с визитом.
  assert.equal(env.written.length, 0);
  assert.match(env.shown[0]!.html, /^<b>Проба: [^]*Визит: Стрижка, чт, 24 дек, 15:00/);
  assert.ok(!env.shown[0]!.html.includes('<i>'), 'чужое экранировано');

  const { run, action } = await env.start();
  assert.equal(action.status, 'waiting_owner');
  assert.equal(env.asked.length, 1);
  assert.equal(
    actionQuestion(action),
    'Отправить клиенту: Дана <i>?\nЖдали вас <b>: Стрижка',
    'экранирует тот, кто отправляет',
  );
  assert.equal(env.written.length, 0, 'без «Да» не уходит');
  const composed = env.state.composed;
  await env.runner.decide('u-a', action.id, true);
  assert.deepEqual(env.written, ['Ждали вас <b>: Стрижка']);
  assert.equal(env.state.composed, composed, 'второй раз текст не пишем: одобрен этот');
  assert.equal((await env.again(action.id)).status, 'done');
  assert.equal((await env.store.run('u-a', run.id))!.status, 'done');
  assert.equal(await env.store.actionsThisMonth('u-a'), 1, 'проба не в счёт');
});

test('в шаге стоит «сам» — владельца всё равно спрашиваем', async (t) => {
  for (const event of ['booking.missed', 'booking.created'] as const) {
    const env = await setup(t, event, 'auto');
    if (!env) return;
    const { action } = await env.start();
    await env.runner.sweep();
    assert.equal((await env.again(action.id)).status, 'waiting_owner', event);
    assert.equal(env.asked.length, 1);
    assert.equal(env.written.length, 0, 'без «Да» не уходит');
    await env.runner.decide('u-a', action.id, true);
    assert.equal(env.written.length, 1);
  }
});

test('«Нет» и изменившийся визит — сообщения нет', async (t) => {
  const env = await setup(t, 'booking.missed');
  if (!env) return;
  const declined = await env.start();
  await env.runner.decide('u-a', declined.action.id, false);
  const { action } = await env.start();
  env.visit.visitOutcome = null;
  await env.runner.decide('u-a', action.id, true);
  assert.equal(env.written.length, 0);
  assert.equal((await env.again(action.id)).errorCode, 'outdated');
  const late = await env.start();
  assert.equal(late.action.errorCode, 'outdated', 'и не спрашиваем');
  assert.equal(env.asked.length, 2);
});

test('написать первым нельзя — готовый текст владельцу; просил не писать — никому', async (t) => {
  const env = await setup(t, 'booking.created');
  if (!env) return;
  env.state.reach = 'web';
  const { run, action } = await env.start();
  assert.equal(action.action, 'reply.draft');
  assert.equal(action.status, 'done');
  assert.deepEqual([env.shown.length, env.shown[1]!.buttons], [2, 2]);
  assert.equal((await env.store.run('u-a', run.id))!.status, 'done');
  env.state.reach = 'stopped';
  const silent = await env.start();
  assert.deepEqual([silent.action.status, silent.action.errorCode], ['failed', 'stopped']);
  assert.equal(env.shown.length, 2);
  assert.equal(env.asked.length + env.written.length, 0);
});

test('о пропуске — раз в неделю, вместе с командой «напиши всем»; исход неясен — не повторяем', async (t) => {
  const env = await setup(t, 'booking.missed');
  if (!env) return;
  const first = await env.start();
  const second = await env.store.startMessage({
    userId: 'u-a',
    agentId: 'sol-a',
    conversationId: 'c-1',
    visitorId: 'tg:1',
    batchId: env.store.newBatch(),
    details: {},
  });
  assert.ok(second, 'ждёт решения — ещё не написали');
  await env.runner.decide('u-a', first.action.id, true);
  assert.equal((await env.again(first.action.id)).errorCode, 'written_recently');
  assert.equal(env.written.length, 0);

  env.state.now += 8 * 24 * HOUR;
  const later = await env.start();
  env.state.result = 'error';
  await env.runner.decide('u-a', later.action.id, true);
  assert.equal((await env.again(later.action.id)).status, 'unknown');
  await env.runner.sweep();
  assert.equal(env.written.length, 1);
  assert.equal(await env.store.writtenRecently('u-a', 'sol-a', 'tg:1'), true);
});

test('в обычном разговоре клиенту пишет агент: такой шаг включить нельзя', async (t) => {
  const env = await setup(t, 'booking.missed');
  if (!env) return;
  assert.deepEqual(unsupportedSteps(spec(), env.handlers), []);
  const chat: ScenarioSpec = { ...spec(), event: { type: 'chat.started' } };
  assert.deepEqual(unsupportedSteps(chat, env.handlers), ['hi']);
});
