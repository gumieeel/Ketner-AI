import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import { MemoryBookingStore, type Booking, type VisitOutcome } from '../builder/worker/store.js';
import type { CommandReply } from './run.js';
import { VisitMarks } from './visits.js';

/** Вечерний вопрос «кто не пришёл»: один раз в день, по часам записи, только своим владельцам. */

const id = (letter: string) => `bk${letter.repeat(24)}`;
const iso = (at: number) => new Date(at).toISOString();
const HOUR = 60 * 60_000;
/** 20:05 в Алматы. */
const EVENING = Date.parse('2026-12-24T15:05:00Z');

function setup() {
  const state = { now: EVENING, enabled: true, linked: true, broken: false, reviews: false };
  const store = new MemoryBookingStore(() => state.now);
  const sent: Array<[string, CommandReply]> = [];
  const counters = new MemoryCounterStore();
  const marks = new VisitMarks({
    enabledFor: () => state.enabled,
    bookings: () => store,
    mark: (userId, visit, outcome: VisitOutcome | null) =>
      store.markVisit(userId, null, visit, outcome, state.now),
    timeZoneOf: async () => 'Asia/Almaty',
    claims: () => counters,
    askHow: () => (state.reviews ? { text: 'Спросить', callback_data: 'cm:h:ask' } : null),
    canNotify: () => state.linked,
    send: async (userId, message) => {
      if (state.broken) throw new Error('network');
      sent.push([userId, message]);
    },
    now: () => state.now,
  });
  const add = (letter: string, start: number, patch: Partial<Booking> = {}) => {
    const visit = {
      id: id(letter),
      userId: 'u-a',
      solutionId: 'sol-a',
      conversationId: null,
      serviceName: 'Стрижка',
      customerName: `Клиент ${letter}`,
      startsAt: iso(start),
      endsAt: iso(start + HOUR),
      status: 'confirmed',
      visitOutcome: null,
      ...patch,
    } as Booking;
    store.rows.set(visit.id, visit);
  };
  const at = (now: number) => {
    state.now = now;
    return marks.tick();
  };
  const outcome = (letter: string) => store.rows.get(id(letter))?.visitOutcome;
  return { state, store, sent, marks, add, at, outcome };
}

test('вечером — один вопрос владельцу обо всех прошедших записях дня', async () => {
  const { add, at, sent, marks, outcome, state } = setup();
  add('a', EVENING - 6 * HOUR, { customerName: '<b>Дана</b>' });
  add('b', EVENING - 4 * HOUR);
  add('c', EVENING - 3 * HOUR);
  // Отменённая, будущая, уже отмеченная и позавчерашняя — не спрашиваем.
  add('d', EVENING - 5 * HOUR, { status: 'cancelled' });
  add('e', EVENING + HOUR);
  add('f', EVENING - 5 * HOUR, { visitOutcome: 'came' });
  add('g', EVENING - 40 * HOUR);
  assert.equal(await at(EVENING - HOUR), 0, 'ещё не вечер');
  assert.equal(await at(EVENING), 1);
  assert.equal(await at(EVENING + HOUR), 0, 'второй раз за день — нет');
  const [[owner, message]] = sent as [[string, CommandReply]];
  assert.equal(owner, 'u-a');
  assert.equal(message.html.match(/•/g)?.length, 3);
  assert.ok(!message.html.includes('<b>Дана'), 'имя клиента экранировано');
  const buttons = message.buttons
    .flat()
    .map((item) => 'callback_data' in item && item.callback_data);
  assert.deepEqual(
    buttons.slice(0, 3),
    ['a', 'b', 'c'].map((letter) => `cm:n:${id(letter)}`),
  );
  assert.ok(buttons.every((data) => String(data).length <= 64));

  const press = (data: string, user = 'u-a') => {
    const [, action, value] = data.split(':') as [string, string, string];
    return marks.button(user, action, value);
  };
  assert.match((await press(`cm:n:${id('b')}`, 'u-x'))!.html, /уже нет/);
  assert.equal(outcome('b'), null, 'чужой не отметит');
  assert.match((await press(`cm:n:${id('b')}`))!.html, /визита не было/);
  assert.equal(outcome('b'), 'no_show');
  // Запись, закончившаяся после вопроса, в «остальные» не входит.
  state.now = EVENING + 3 * HOUR;
  state.reviews = true;
  const rest = (await press(String(buttons[3])))!;
  assert.match(rest.html, /визитов: 2/);
  assert.match(JSON.stringify(rest.buttons), /cm:h:ask/);
  assert.doesNotMatch(JSON.stringify(await press(`cm:n:${id('b')}`)), /cm:h:ask/, 'кого не было');
  assert.deepEqual(['a', 'b', 'c', 'e', 'g'].map(outcome), ['came', 'no_show', 'came', null, null]);
  assert.match((await press(String(buttons[3])))!.html, /уже отмечены/);
  await press(`cm:c:${id('b')}`);
  assert.equal(outcome('b'), 'came', 'ошибку можно исправить');
  for (const data of ['cm:a:999999999', 'cm:a:x', `cm:a:${Math.ceil(state.now / 60_000) + 9}`]) {
    assert.match((await press(data))!.html, /устарела/);
  }
});

test('закрыто, Telegram не привязан, сбой: без отметки «спросили»', async () => {
  const { add, at, sent, state } = setup();
  add('a', EVENING - 6 * HOUR);
  state.enabled = false;
  assert.equal(await at(EVENING), 0);
  state.enabled = true;
  state.linked = false;
  assert.equal(await at(EVENING + 11 * 60_000), 0);
  state.linked = true;
  state.broken = true;
  assert.equal(await at(EVENING + 22 * 60_000), 0);
  state.broken = false;
  assert.equal(await at(EVENING + 33 * 60_000), 1);
  const buttons = sent[0]![1].buttons.flat().map((item) => item.text);
  assert.deepEqual(buttons, ['✅ Визит был', 'Не было'], 'один визит — один вопрос');
});

test('записей слишком много: «остальные пришли» не предлагаем', async () => {
  const { store, add, at, sent } = setup();
  add('a', EVENING - 6 * HOUR);
  const [visit] = [...store.rows.values()];
  for (let at = 0; at < 30; at += 1) {
    const name = `bk${String(at).padStart(24, '0')}`;
    store.rows.set(name, { ...visit!, id: name });
  }
  assert.equal(await at(EVENING), 1);
  const [, message] = sent[0]!;
  assert.equal(message.buttons.length, 30);
  assert.match(message.html, /И ещё 1/);
  assert.ok(message.html.length < 4_096);
});
