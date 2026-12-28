/**
 * Записи в Altegio со стороны владельца (docs/ONLINE_BOOKING.md, 3): решение по неясной записи,
 * отмена и итог оборванных запросов. Клиенту говорят только то, что известно точно.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { UNFINISHED_AFTER_MS } from '../../booking-systems/visits.js';
import { createIntegrationConnectionStore } from '../../n8n/connection-store.js';
import { altegioEnv, ELEVEN, NOW, TWO } from '../../testing/altegio-env.js';
import { MemoryBuilderStore } from '../store.js';
import type { Solution } from '../types.js';
import { decisionRequestText, type DecisionRequest } from './notices.js';
import { WorkerRuntime } from './runtime.js';
import { PostgresBookingStore } from './store.js';

async function setup(t: test.TestContext) {
  const env = await altegioEnv(t);
  if (!env) return null;
  const { clock, visits } = env;
  // Разговоры — в памяти Builder: runtime читает их оттуда, а записи — из базы.
  const builder = new MemoryBuilderStore();
  const at = new Date(NOW).toISOString();
  for (const letter of ['a', 'b', 'c']) {
    await builder.createConversation({
      id: `conv-${letter}`,
      solutionId: 'sol-a',
      ownerId: 'u-a',
      visitorId: `v_visitor00000${letter}`,
      messageCount: 0,
      createdAt: at,
      updatedAt: at,
    });
  }
  // Настроек записи у агента нет: с Altegio их могли не заполнять.
  const solution: Solution = {
    id: 'sol-a',
    ownerId: 'u-a',
    type: 'customer_bot',
    template: 'customer_bot',
    bot: { slug: 'a', greeting: '', quickReplies: [], dailyCapCredits: 1_000, corrections: [] },
    status: 'active',
    name: 'Агент',
    currentVersion: 1,
    activeVersion: null,
    source: null,
    createdAt: at,
    updatedAt: at,
    version: 1,
  };
  const requests: DecisionRequest[] = [];
  const booked: string[] = [];
  const bookings = new PostgresBookingStore(env.runner, (run) => env.db.transaction(run));
  const runtime = new WorkerRuntime({
    bookings: () => bookings,
    journal: () => null,
    solutions: () => ({
      getSolution: async (owner, id) =>
        owner === 'u-a' && id === 'sol-a' ? structuredClone(solution) : null,
      updateSolution: async () => null,
      getVersion: async () => null,
      getConversation: (solutionId, id) => builder.getConversation(solutionId, id),
      addBotMessage: (message) => builder.addBotMessage(message),
      setSalesStage: (...args) => builder.setSalesStage(...args),
    }),
    connections: createIntegrationConnectionStore({ secret: 'altegio-owner-test-secret-32-chars' }),
    google: () => null,
    platformEnabled: () => true,
    enabledFor: () => true,
    timeZoneOf: () => 'Asia/Almaty',
    notifyDecision: async (_user, request) => void requests.push(request),
    onBooked: async (booking) => void booked.push(booking.id),
    visits: () => visits,
    now: () => clock.now,
    log: () => {},
  });
  const said = async (letter = 'a') => {
    await runtime.drain();
    return (await builder.botHistory('sol-a', `conv-${letter}`, 50)).map(({ content }) => content);
  };
  /** Запрос на запись ушёл, а ответ не дошёл. */
  const lost = async (letter = 'a', how: 'lose_answer' | 'drop' = 'lose_answer') => {
    env.fake.onChange = how;
    const result = await env.book(letter);
    assert.equal(result.status, 'unclear');
    return (result as Extract<typeof result, { status: 'unclear' }>).booking;
  };
  const decide = (id: string, approve: boolean) => runtime.decide('u-a', null, id, approve, 'ru');
  const cancel = (id: string) => runtime.cancel('u-a', 'sol-a', id, 'ru');
  return {
    ...env,
    runtime,
    requests,
    booked: env.booked,
    started: booked,
    said,
    lost,
    decide,
    cancel,
  };
}
const code = (result: { ok: boolean; code?: string }) => (result.ok ? 'ok' : result.code);

test('неясная запись: владелец подтверждает — клиент узнаёт, в Google ничего не идёт', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const booking = await env.lost();
  const list = await env.runtime.list('u-a', 'sol-a');
  assert.equal(list?.bookings[0]?.external, true);
  assert.equal(code(await env.runtime.decide('u-b', null, booking.id, true, 'ru')), 'not_found');

  const result = await env.decide(booking.id, true);
  assert.ok(result.ok);
  assert.deepEqual(
    [result.booking.status, result.booking.confirmedBy, result.booking.calendarSynced],
    ['confirmed', 'owner', true],
  );
  assert.equal(result.booking.reminderStatus, 'none');
  assert.deepEqual(await env.said(), ['Запись подтверждена: Стрижка, сб, 16 янв, 11:00.']);
  assert.deepEqual(env.started, [booking.id]);
  assert.equal(code(await env.decide(booking.id, false)), 'not_pending');
});

test('неясная запись: владелец отклоняет — клиент может записаться снова', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const booking = await env.lost('a', 'drop');
  assert.ok((await env.decide(booking.id, false)).ok);
  assert.deepEqual(await env.said(), [
    'К сожалению, это время (сб, 16 янв, 11:00) не подтвердили. Напишите — подберём другое.',
  ]);
  assert.equal((await env.book('a')).status, 'ok');
});

test('пока Altegio отвечает, решать нечего', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const booking = await env.lost();
  await env.query(`UPDATE booking_external SET state = 'creating'`);
  assert.equal(code(await env.decide(booking.id, false)), 'still_sending');
  assert.deepEqual(await env.said(), []);
});

test('владелец не решил до визита: клиенту не пишут «не подтвердили»', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const booking = await env.lost();
  env.clock.now = Date.parse(ELEVEN) + 1;
  await env.runtime.sweep();
  const [row] = await env.query<{ status: string }>('SELECT status FROM agent_bookings');
  assert.equal(row!.status, 'expired');
  assert.deepEqual(await env.said(), []);
  assert.equal(code(await env.decide(booking.id, true)), 'not_pending');
});

test('процесс оборвался на записи: владельца просят посмотреть в журнал', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.lost();
  await env.query(`UPDATE booking_external
    SET state = 'creating', updated_at = now() - interval '2 years'`);
  await env.runtime.sweep();
  await env.runtime.sweep();
  await env.runtime.drain();
  assert.equal(env.requests.length, 1);
  const message = decisionRequestText(
    { ...env.requests[0]!, customerName: '<b>Анна' },
    'https://k',
  );
  assert.match(message.text, /Откройте журнал Altegio/);
  assert.match(message.text, /16 янв, 11:00/);
  assert.doesNotMatch(message.text, /</);
  assert.deepEqual(await env.said(), []);
});

test('отмена владельцем уходит в Altegio, клиент получает сообщение', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const booking = await env.booked();
  assert.equal(code(await env.runtime.remove('u-a', 'sol-a', booking.id, 'ru')), 'cancel_first');
  const result = await env.cancel(booking.id);
  assert.ok(result.ok);
  assert.equal(result.message, undefined);
  assert.equal(env.fake.records.size, 0);
  assert.deepEqual(await env.rows(), ['cancelled cancelled']);
  assert.match((await env.said())[0]!, /^Администратор отменил запись: Стрижка/);
  assert.ok((await env.runtime.remove('u-a', 'sol-a', booking.id, 'ru')).ok);
});

test('запись уже убрали в Altegio: в Ketner она закрывается', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const booking = await env.booked();
  env.fake.records.clear();
  assert.ok((await env.cancel(booking.id)).ok);
  assert.deepEqual(await env.rows(), ['cancelled cancelled']);
  assert.equal((await env.said()).length, 1);
});

test('Altegio не отменил: запись остаётся, клиенту ничего', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const booking = await env.booked();
  env.fake.allowChanges = false;
  assert.equal(code(await env.cancel(booking.id)), 'cancel_in_system');
  env.fake.allowChanges = true;
  env.fake.next = { status: 503 };
  assert.equal(code(await env.cancel(booking.id)), 'booking_system_unavailable');
  assert.deepEqual(await env.rows(), ['confirmed created']);
  assert.deepEqual(await env.said(), []);
});

test('номера записи нет: отмена в Ketner и просьба убрать её в Altegio', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const booking = await env.lost();
  await env.decide(booking.id, true);
  const result = await env.cancel(booking.id);
  assert.ok(result.ok);
  assert.match(result.message ?? '', /В Altegio эту запись уберите сами/);
  assert.equal(result.booking.calendarSynced, true);
  assert.equal((await env.said()).length, 2);
});

test('ответ на перенос и отмену потерян: клиент узнаёт итог из обхода', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { fake, visits, runtime, clock, booked } = env;
  const first = await booked('a');
  fake.onChange = 'drop';
  assert.equal((await visits.move('sol-a', first.id, TWO, null)).status, 'unclear');
  await env.query(`UPDATE booking_external SET updated_at = now() - interval '2 years'`);
  clock.now += UNFINISHED_AFTER_MS + 1;
  await runtime.sweep();
  assert.deepEqual(await env.said('a'), [
    'Запись осталась прежней: Стрижка, сб, 16 янв, 11:00. Если нужно перенести или отменить её, напишите.',
  ]);

  await visits.move('sol-a', first.id, TWO, null);
  const [record] = [...fake.records.values()];
  assert.equal(record!.datetime, TWO.slice(0, 19));
  await env.query(`UPDATE booking_external
    SET pending_op = 'move', updated_at = now() - interval '2 years' WHERE state = 'created'`);
  record!.datetime = ELEVEN.slice(0, 19);
  await runtime.sweep();
  assert.equal((await env.said('a'))[1], 'Запись перенесена: Стрижка, сб, 16 янв, 11:00.');

  fake.records.clear();
  await env.query(`UPDATE booking_external
    SET pending_op = 'cancel', updated_at = now() - interval '2 years' WHERE state = 'created'`);
  await runtime.sweep();
  assert.equal((await env.said('a'))[2], 'Запись отменена: Стрижка, сб, 16 янв, 11:00.');
});
