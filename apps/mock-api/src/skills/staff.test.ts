import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import type { CommandReply } from '../owner-commands/run.js';
import { STAFF_EDITS_PER_MINUTE, createStaffRouter } from '../routes/staff.js';
import {
  STAFF_MEMBERS,
  loadStaffSet,
  staffHoldoutLocked,
  staffMisses,
} from '../scripts/eval-staff.js';
import { TelegramBotService } from '../telegram/bot.js';
import { openTestSql } from '../testing/sql.js';
import { StaffCommands } from './staff-commands.js';
import { staffSchema, staffUserMessage, type NewTask } from './staff-parse.js';
import { StaffStore } from './staff-store.js';
import { aboutStaff, dueOf, dueText, secretHash } from './staff.js';

/** Сотрудники и поручения: владелец, сотрудник, сроки, кабинет, бот. База настоящая, модели нет. */

const ZONE = 'Asia/Almaty'; // UTC+5
/** Среда, 13 января 2027, 14:00 в Алматы. */
const NOW = Date.UTC(2027, 0, 13, 9);
const HOUR = 3_600_000;
const HOSTILE = '<a href="https://evil.example">x</a>';

test('срок: день без часа — к вечеру, прошедшее — не срок', () => {
  const due = (date: string | null, time: string | null, now = NOW) =>
    dueOf({ date, time }, now, ZONE);
  assert.equal(due(null, null), null);
  assert.equal(due(null, '15:00'), NOW + HOUR);
  assert.equal(due('2027-01-14', null), NOW + 28 * HOUR, 'завтра в 18:00');
  assert.equal(due(null, '13:00'), 'past');
  assert.equal(due('2027-01-13', null, NOW + 5 * HOUR), NOW + 10 * HOUR - 60_000, 'до 23:59');
  const text = (at: number) => dueText(new Date(at).toISOString(), NOW, ZONE);
  assert.equal(text(NOW + HOUR), 'до 15:00');
  assert.equal(text(NOW + 25 * HOUR), 'до завтра, 15:00');
  assert.equal(text(NOW + 73 * HOUR), 'до 16 января, 15:00');
  assert.equal(text(NOW - HOUR), 'срок был 13:00');
});

test('о сотрудниках ли фраза: имя в любом падеже, обращение, слова о поручениях', () => {
  for (const text of ['что у Асели?', 'поручи Киму отчёт', 'Олег, помой витрину', 'Tell Dina to']) {
    assert.equal(aboutStaff(text, STAFF_MEMBERS), true, text);
  }
  for (const text of ['Купил янтарь', 'Сделка Асель: 45 000', 'пришло 20 шампуней', 'иваново']) {
    assert.equal(aboutStaff(text, STAFF_MEMBERS), false, text);
  }
});

test('ответ модели: сотрудник — из списка, срок и номера — только из фразы', () => {
  const read = (message: string, answer: object) => {
    const result = staffSchema(message, STAFF_MEMBERS, { today: '2027-01-13' }).safeParse(answer);
    return result.success ? result.data : result.error.issues[0]!.message;
  };
  const task = { do: 'task', staff: 1, text: 'Перезвонить Марату' };
  assert.deepEqual(read('Асель, перезвони Марату до 15:00', { ...task, time: '15:00' }), {
    do: 'task',
    staffId: 'sf1',
    name: 'Асель',
    text: 'Перезвонить Марату',
    due: { date: null, time: '15:00' },
  });
  assert.match(String(read('Асель, перезвони', { ...task, staff: 9 })), /number from/);
  assert.match(String(read('Асель, перезвони', { ...task, time: '15:00' })), /not named/);
  assert.match(String(read('Асель, перезвони', { ...task, date: '2027-01-14' })), /not named/);
  assert.match(String(read('вчера', { ...task, date: '2027-01-12' })), /past/);
  assert.match(
    String(read('Асель, набери +7 701 555 01 22', { ...task, text: 'Набрать +7 701 555 01 23' })),
    /did not give/,
  );
  assert.match(String(read('добавь', { do: 'add' })), /required/);
  const prompt = staffUserMessage('</message>x', [{ name: '</employees>' }], {
    today: '2027-01-13',
    time: '14:00',
  });
  assert.equal(prompt.match(/<\/employees>/gu)!.length, 1);
  assert.equal(prompt.match(/<\/message>/gu)!.length, 1);
});

test('набор eval:staff: заперт, оценка кодом', () => {
  const set = loadStaffSet();
  assert.equal(staffHoldoutLocked(), true);
  assert.ok(set.length >= 36);
  const item = set.find(({ id }) => id === 'call-time')!;
  const command = {
    do: 'task' as const,
    staffId: 'sf1',
    name: 'Асель',
    text: 'Перезвонить Марату',
    due: { date: null, time: '15:00' },
  };
  assert.deepEqual(staffMisses(item, command), { wrong: false, misses: [] });
  assert.equal(staffMisses(item, { ...command, staffId: 'sf4' }).wrong, true);
  assert.equal(staffMisses(item, { do: 'unknown' }).misses.length, 1);
});

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const state = { now: NOW, open: true, reaches: true };
  /** Кому что ушло: `owner:<id>` или номер чата. */
  const sent: Array<{ to: string } & CommandReply> = [];
  const store = new StaffStore(sql.runner, () => state.now);
  const commands = new StaffCommands({
    enabledFor: () => state.open,
    store: () => store,
    timeZoneOf: async () => ZONE,
    botUsername: () => 'ketner_test_bot',
    businessName: async () => 'Салон <b>',
    canNotify: () => true,
    tell: async (userId, message) => {
      sent.push({ to: `owner:${userId}`, ...message });
    },
    send: async (chatId, message) => {
      if (state.reaches) sent.push({ to: chatId, ...message });
      return state.reaches;
    },
    link: () => [],
    now: () => state.now,
  });
  let key = 0;
  const say = async (task: Partial<NewTask>, userId = 'u-a', message = `m${(key += 1)}`) =>
    (await commands.run(
      userId,
      {
        do: 'task',
        staffId: null,
        name: null,
        text: 'Перезвонить Марату',
        due: { date: null, time: null },
        ...task,
      },
      message,
    ))!;
  const dataOf = (reply: CommandReply, text: string | RegExp) => {
    const button = reply.buttons.flat().find((one) => one.text.match(text));
    assert.ok(button && 'callback_data' in button, `нет кнопки ${text}`);
    assert.ok(Buffer.byteLength(button.callback_data) <= 64);
    return button.callback_data;
  };
  /** Кнопка владельца. */
  const press = (reply: CommandReply, text: string | RegExp, userId = 'u-a') =>
    commands.button(userId, dataOf(reply, text).split(':').slice(2));
  const secretOf = (reply: CommandReply) => /start=staff_(\S+)$/u.exec(reply.html)![1]!;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  /** Добавить и подключить. */
  const hire = async (name: string, chatId: string, userId = 'u-a') => {
    const invited = (await commands.run(userId, { do: 'add', name }, null))!;
    await commands.join(chatId, secretOf(invited), null);
    const member = (await store.members(userId)).find((one) => one.name === name)!;
    sent.length = 0;
    return member.id;
  };
  return { sql, state, sent, store, commands, say, dataOf, press, secretOf, settle, hire };
}

test('подключение: ссылка на один раз, в базе только отпечаток, старая не работает', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const invited = (await h.commands.run('u-a', { do: 'add', name: HOSTILE }, null))!;
  assert.doesNotMatch(invited.html, /<a /);
  const secret = h.secretOf(invited);
  assert.ok(`staff_${secret}`.length <= 64, 'предел Telegram');
  const [row] = await h.sql.runner.query<Record<string, unknown>>('SELECT * FROM staff_members');
  assert.equal(row!.invite_hash, secretHash(secret));
  assert.doesNotMatch(JSON.stringify(row), new RegExp(secret));

  // Поручение до подключения ждёт и приходит сразу после «Начать».
  const { id } = (await h.store.members('u-a'))[0]!;
  const early = await h.say({ staffId: id });
  assert.match(early.html, /ещё не в боте/);
  assert.equal(h.sent.length, 0);

  assert.match((await h.commands.join('100', 'wrong', null)).html, /не работает/);
  const hello = await h.commands.join('100', secret, 'asel');
  assert.match(hello.html, /поручения от «Салон &#60;b&#62;»/);
  assert.doesNotMatch(hello.html, /<a /);
  await h.settle();
  assert.deepEqual(
    h.sent.map(({ to }) => to),
    ['owner:u-a', '100'],
  );
  assert.match(h.sent[0]!.html, /теперь в боте \(@asel\)/);
  assert.match((await h.commands.join('200', secret, null)).html, /не работает/, 'второй раз');

  // Тот же человек под другим именем — нет; у другого бизнеса — да.
  const again = (await h.commands.run('u-a', { do: 'add', name: 'Дина' }, null))!;
  assert.match((await h.commands.join('100', h.secretOf(again), null)).html, /уже подключены/);
  const other = (await h.commands.run('u-b', { do: 'add', name: 'Асель' }, null))!;
  assert.match((await h.commands.join('100', h.secretOf(other), null)).html, /Здравствуйте/);

  // Через неделю ссылка не работает; новая отменяет прежнюю.
  const dina = (await h.store.members('u-a')).find(({ name }) => name === 'Дина')!;
  const fresh = (await h.commands.button('u-a', ['i', dina.id]))!;
  assert.match((await h.commands.join('300', h.secretOf(again), null)).html, /не работает/);
  assert.match((await h.commands.button('u-b', ['i', dina.id]))!.html, /убран/, 'чужой');
  h.state.now += 8 * 24 * HOUR;
  assert.match((await h.commands.join('300', h.secretOf(fresh), null)).html, /не работает/);
});

test('поручение: доходит, повтор не удваивает, чужой чат не отметит', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const asel = await h.hire('Асель', '100');
  await h.hire('Чужой', '200', 'u-b');
  const given = await h.say(
    { staffId: asel, text: `Позвонить ${HOSTILE}`, due: { date: null, time: '16:00' } },
    'u-a',
    'same',
  );
  assert.match(given.html, /Передал\. Асель: Позвонить[\s\S]+до 16:00/);
  await h.say({ staffId: asel }, 'u-a', 'same');
  assert.equal(h.sent.length, 1, 'то же сообщение Telegram');
  const [task] = h.sent;
  assert.equal(task!.to, '100');
  assert.doesNotMatch(task!.html + given.html, /<a /);

  assert.match((await h.commands.answer('200', h.dataOf(task!, 'Сделано'))).html, /Уже отмечено/);
  assert.equal((await h.store.open('u-a')).length, 1);
  const trouble = await h.commands.answer('100', h.dataOf(task!, 'Не успеваю'));
  assert.match(trouble.html, /Передал руководителю/);
  assert.equal(h.sent.at(-1)!.to, 'owner:u-a');
  assert.match(h.sent.at(-1)!.html, /Асель не успевает/);
  const told = h.sent.length;
  await h.commands.answer('100', h.dataOf(task!, 'Не успеваю'));
  assert.equal(h.sent.length, told, 'владельцу — один раз');

  const list = (await h.commands.run('u-a', { do: 'open', staffId: null }, null))!;
  assert.match(list.html, /Асель:\n• ⚠️ Позвонить[\s\S]+\(не успевает\)/);
  assert.match(
    (await h.commands.run('u-b', { do: 'open', staffId: null }, null))!.html,
    /Открытых поручений нет/,
  );
  assert.match((await h.commands.answer('100', h.dataOf(task!, 'Сделано'))).html, /✅ Сделано/);
  assert.match((await h.commands.answer('100', h.dataOf(task!, 'Сделано'))).html, /Уже/);
  assert.match((await h.press(given, 'Отменить'))!.html, /уже закрыто/);

  // Чужой сотрудник, прошедший срок, недошедшее сообщение.
  assert.match((await h.say({ staffId: asel }, 'u-b')).html, /Кому/);
  assert.equal(
    await h.store.assign('u-b', {
      staffId: asel,
      text: 'x',
      dueAt: null,
      remindAt: null,
      sourceKey: null,
    }),
    null,
  );
  assert.match(
    (await h.say({ staffId: asel, due: { date: null, time: '10:00' } })).html,
    /уже прошёл/,
  );
  h.state.reaches = false;
  assert.match((await h.say({ staffId: asel })).html, /не дошло/);
  h.state.reaches = true;

  const second = await h.say({ staffId: asel, text: 'Заказать краску' });
  assert.match((await h.press(second, 'Отменить', 'u-b'))!.html, /уже закрыто/, 'чужой владелец');
  h.sent.length = 0;
  assert.match((await h.press(second, 'Отменить'))!.html, /Отменил: Асель, Заказать краску/);
  assert.match(h.sent[0]!.html, /^Отменено: Заказать краску$/);
  h.state.open = false;
  assert.equal(await h.commands.button('u-a', ['x', 'st1']), null);
  assert.equal(await h.commands.message('100', 'привет'), null);
});

test('не ясно кому — кнопки; незнакомого можно добавить', async (t) => {
  const h = await setup(t);
  if (!h) return;
  assert.match((await h.say({})).html, /Сотрудников пока нет/);
  const asel = await h.hire('Асель', '100');
  const who = await h.say({ name: `Олег ${HOSTILE}` });
  assert.doesNotMatch(who.html, /<a /);
  assert.match((await h.press(who, 'Асель', 'u-b'))!.html, /устарела/);
  assert.match((await h.press(who, 'Асель'))!.html, /Передал\. Асель/);
  assert.match((await h.press(who, 'Асель'))!.html, /устарела/, 'второе нажатие');
  assert.equal((await h.store.open('u-a'))[0]!.staffId, asel);

  const added = (await h.press(await h.say({ name: 'Олег' }), 'Добавить «Олег»'))!;
  assert.match(added.html, /Олег ещё не в боте/);
  assert.match((await h.press(added, 'Ссылка'))!.html, /start=staff_/);
  assert.equal((await h.store.members('u-a')).length, 2);

  const plan = (command: Parameters<StaffCommands['planned']>[1]) =>
    h.commands.planned('u-a', command);
  assert.match((await plan({ do: 'add', name: HOSTILE }))!, /Добавить сотрудника «&#60;a/);
  assert.equal(await plan({ do: 'open', staffId: null }), null);
});

test('сотрудник: видит только своё, /stop, уволенному бот не отвечает', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const asel = await h.hire('Асель', '100');
  const dina = await h.hire('Дина', '200');
  await h.say({ staffId: asel, text: 'Своё дело' });
  await h.say({ staffId: dina, text: 'Чужое дело' });
  const own = (await h.commands.message('100', 'что у меня?'))!;
  assert.match(own.html, /1\. Своё дело/);
  assert.doesNotMatch(own.html, /Чужое/);
  assert.equal(await h.commands.message('999', 'привет'), null, 'незнакомый чат');

  const [task] = await h.store.ofChat('100');
  assert.equal(await h.store.remove('u-b', asel), null, 'чужой владелец');
  assert.match((await h.commands.button('u-a', ['r', asel]))!.html, /Убрал: Асель/);
  assert.equal(await h.commands.message('100', 'привет'), null);
  assert.match((await h.commands.answer('100', `sf:d:${task!.id}`)).html, /Уже отмечено/);
  assert.equal((await h.store.task('u-a', task!.id))!.status, 'cancelled');
  h.sent.length = 0;
  assert.match((await h.say({ staffId: asel })).html, /Кому/);
  assert.equal(h.sent.length, 0);

  assert.match((await h.commands.message('200', '/stop'))!.html, /больше не приходят/);
  assert.match(h.sent.at(-1)!.html, /Дина больше не получает/);
  assert.equal(await h.commands.message('200', 'привет'), null);
  assert.equal((await h.store.members('u-a'))[0]!.joined, false, 'в списке остаётся');
});

test('сроки: за час — сотруднику, в срок — владельцу, по одному разу', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const asel = await h.hire('Асель', '100');
  const oleg = (await h.store.add('u-a', 'Олег', secretHash('x')))!;
  await h.say({ staffId: asel, text: 'Звонок', due: { date: null, time: '16:00' } });
  await h.say({ staffId: oleg.id, text: 'Краска', due: { date: null, time: '16:00' } });
  await h.say({ staffId: asel, text: 'Без срока' });
  h.sent.length = 0;
  const sweep = async (at: number) => {
    h.sent.length = 0;
    h.state.now = at;
    await Promise.all([h.commands.sweep(), h.commands.sweep()]);
    await h.commands.sweep();
    return h.sent.map(({ to, html }) => `${to} ${html.replace(/<[^>]+>/gu, '')}`);
  };
  assert.deepEqual(await sweep(NOW + 0.9 * HOUR), []);
  assert.deepEqual(await sweep(NOW + 1.1 * HOUR), ['100 Скоро срок\nЗвонок — до 16:00']);
  const late = await sweep(NOW + 2.1 * HOUR);
  assert.equal(late.length, 2);
  assert.ok(late.every((line) => line.startsWith('owner:u-a ⏰ Не отмечено')));
  assert.match(
    late.find((line) => line.includes('Краска'))!,
    /до сотрудника не дошло/,
  );
  assert.deepEqual(await sweep(NOW + 2.2 * HOUR), []);
  assert.match(
    (await h.press(h.sent[0] ?? (await h.say({ staffId: asel })), 'Отменить'))!.html,
    /Отменил/,
  );
});

test('подключился в ту же минуту, когда пора напомнить, — одно сообщение; не ушло — не передано', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const invited = (await h.commands.run('u-a', { do: 'add', name: 'Асель' }, null))!;
  const [member] = await h.store.members('u-a');
  await h.say({ staffId: member!.id, text: 'Звонок', due: { date: null, time: '16:00' } });
  h.sent.length = 0;
  h.state.now = NOW + 1.1 * HOUR;
  const toStaff = () => h.sent.filter(({ to }) => to === '100').length;

  h.state.reaches = false;
  await h.commands.join('100', h.secretOf(invited), null);
  await h.settle();
  assert.equal((await h.store.open('u-a'))[0]!.delivered, false);
  h.state.reaches = true;

  // Обе отправки прочитали поручение, пока оно не передано.
  const [waiting] = await h.store.ofChat('100');
  assert.equal(waiting!.delivered, false);
  assert.deepEqual(
    (
      await Promise.all([h.store.takeDelivery(waiting!.id), h.store.takeDelivery(waiting!.id)])
    ).sort(),
    [false, true],
  );
  await h.store.undelivered(waiting!.id);
  await Promise.all([h.commands.sweep(), h.commands.sweep()]);
  assert.equal(toStaff(), 1);
  assert.equal((await h.store.open('u-a'))[0]!.delivered, true);
});

test('подключение и обход вместе: поручение приходит один раз', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const invited = (await h.commands.run('u-a', { do: 'add', name: 'Асель' }, null))!;
  const [member] = await h.store.members('u-a');
  await h.say({ staffId: member!.id, text: 'Звонок', due: { date: null, time: '16:00' } });
  h.sent.length = 0;
  h.state.now = NOW + 1.1 * HOUR;
  // Поручения для «сразу после приветствия» прочитаны, а отправка ещё впереди.
  await h.commands.join('100', h.secretOf(invited), null);
  await h.commands.sweep();
  await h.settle();
  assert.equal(h.sent.filter(({ to }) => to === '100').length, 1);
});

test('срок хранения: через 12 месяцев нет ни убранного сотрудника, ни закрытых поручений', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const asel = await h.hire('Асель', '100');
  const oleg = await h.hire('Олег', '200');
  await h.say({ staffId: asel, text: 'Сделанное' });
  await h.say({ staffId: asel, text: 'Открытое' });
  await h.say({ staffId: oleg, text: 'Поручение Олегу' });
  const done = (await h.store.open('u-a')).find(({ text }) => text === 'Сделанное')!;
  await h.store.close('u-a', done.id, 'done');
  await h.store.remove('u-a', oleg);
  const left = async (days: number) => {
    h.state.now = NOW + days * 24 * HOUR;
    await h.commands.sweep();
    const [row] = await h.sql.runner.query<{ people: string; tasks: string }>(
      `SELECT (SELECT string_agg(name, ',') FROM staff_members) AS people,
              (SELECT string_agg(text, ',' ORDER BY text) FROM staff_tasks) AS tasks`,
    );
    return [row!.people.split(',').sort(), row!.tasks];
  };
  assert.deepEqual(await left(360), [['Асель', 'Олег'], 'Открытое,Поручение Олегу,Сделанное']);
  assert.deepEqual(await left(370), [['Асель'], 'Открытое']);
});

test('вечером — один итог: сделано сегодня и просрочено', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const asel = await h.hire('Асель', '100');
  await h.say({ staffId: asel, text: 'Первое' });
  await h.commands.answer('100', h.dataOf(h.sent[0]!, 'Сделано'));
  await h.say({ staffId: asel, text: 'Второе', due: { date: null, time: '15:00' } });
  await h.store.assign('u-b', {
    staffId: (await h.store.add('u-b', 'Ян', secretHash('y')))!.id,
    text: 'Тихое',
    dueAt: null,
    remindAt: null,
    sourceKey: null,
  });
  h.state.now = NOW + 4 * HOUR;
  await h.commands.sweep();
  h.sent.length = 0;
  h.state.now = NOW + 5.2 * HOUR; // 19:12
  await h.commands.sweep();
  assert.equal(h.sent.length, 1, 'у u-b говорить не о чем');
  assert.match(h.sent[0]!.html, /Сделано: 1<\/b>\nАсель:\n• Первое/);
  assert.match(h.sent[0]!.html, /Просрочено: 1<\/b>[\s\S]+⏰ Второе[\s\S]+Всего не сделано: 1$/);
  h.state.now += HOUR;
  await h.commands.sweep();
  assert.equal(h.sent.length, 1, 'второй раз за вечер — нет');

  // Выключили: завтра итога нет; включили — снова есть, и день не забыт.
  const off = (await h.press(h.sent[0]!, 'Не присылать'))!;
  assert.match(off.html, /больше не пришлю/);
  h.state.now += 24 * HOUR - 0.5 * HOUR;
  await h.commands.sweep();
  assert.equal(h.sent.length, 1);
  await h.press(off, 'Присылать снова');
  h.state.now += HOUR / 4;
  await h.commands.sweep();
  assert.equal(h.sent.length, 2);
});

test('кабинет: сотрудник, ссылка, поручение; чужое и лишнее — нет', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createStaffRouter({
      enabledFor: () => h.state.open,
      store: () => h.store,
      commands: () => h.commands,
      botUsername: () => 'ketner_test_bot',
      now: () => h.state.now,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  type Answer = {
    members: Array<{ id: string; name: string; joined: boolean }>;
    member: { id: string; name: string };
    link: string;
    open: Array<{ text: string; late: boolean }>;
    done: Array<{ text: string }>;
    evening: boolean;
    task: { id: string; delivered: boolean };
  };
  const call = async (method: string, path = '', body?: object, user: string | null = 'u-a') => {
    const response = await fetch(`http://127.0.0.1:${port}/staff${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, json: (await response.json()) as Answer };
  };
  assert.equal((await call('GET', '', undefined, null)).status, 401);
  const made = await call('POST', '', { name: '  Асель  Омарова ' });
  assert.equal(made.status, 201);
  assert.equal(made.json.member.name, 'Асель Омарова');
  const { id } = made.json.member;
  const [, secret] = made.json.link.split('start=staff_');
  await h.commands.join('100', secret!, null);
  assert.equal((await call('POST', `/${id}/invite`)).status, 404, 'уже подключён');
  assert.equal((await call('POST', '', { name: ' ' })).status, 400);
  const page = JSON.stringify((await call('GET')).json);
  assert.doesNotMatch(page, /"100"|chat|hash/i, 'номер чата и отпечаток наружу не идут');

  const key = 'b3c1e6de-7c0f-4b6f-9a4e-0c7f4f1d2a11';
  const task = { staffId: id, text: 'Отчёт', dueAt: '2027-01-13T15:00:00+05:00', key };
  h.sent.length = 0;
  const given = await call('POST', '/tasks', task);
  assert.deepEqual([given.status, given.json.task.delivered], [201, true]);
  assert.equal((await call('POST', '/tasks', task)).json.task.id, given.json.task.id);
  assert.equal(h.sent.length, 1, 'двойное нажатие');
  const past = { ...task, dueAt: '2027-01-13T13:00:00+05:00' };
  assert.equal((await call('POST', '/tasks', past)).status, 400);

  // Чужое: не видно, не меняется.
  assert.deepEqual((await call('GET', '', undefined, 'u-b')).json.members, []);
  assert.equal((await call('PATCH', `/${id}`, { name: 'x' }, 'u-b')).status, 404);
  assert.equal((await call('POST', `/${id}/remove`, {}, 'u-b')).status, 404);
  assert.equal((await call('POST', `/${id}/invite`, {}, 'u-b')).status, 404);
  assert.equal((await call('POST', '/tasks', task, 'u-b')).status, 404);
  const taskPath = `/tasks/${given.json.task.id}`;
  assert.equal((await call('PATCH', taskPath, { status: 'done' }, 'u-b')).status, 404);

  h.state.now += 2 * HOUR;
  assert.equal((await call('GET')).json.open[0]!.late, true);
  assert.equal((await call('PATCH', taskPath, { status: 'done' })).status, 200);
  assert.equal((await call('PATCH', taskPath, { status: 'cancelled' })).status, 404);
  const after = (await call('GET')).json;
  assert.deepEqual([after.open.length, after.done[0]!.text], [0, 'Отчёт']);
  assert.equal((await call('PATCH', `/${id}`, { name: 'Асель' })).json.member.name, 'Асель');
  assert.equal(after.evening, true);
  assert.equal((await call('PATCH', '/settings', { evening: 'нет' })).status, 400);
  assert.equal((await call('PATCH', '/settings', { evening: false })).status, 200);
  assert.equal((await call('GET')).json.evening, false);
  assert.equal((await call('GET', '', undefined, 'u-b')).json.evening, true);
  assert.equal((await call('POST', `/${id}/remove`)).status, 200);
  assert.deepEqual((await call('GET')).json.members, []);

  h.state.now += 60_000;
  for (let at = 0; at < STAFF_EDITS_PER_MINUTE; at += 1) await call('PATCH', '/none', {});
  assert.equal((await call('PATCH', '/none', {})).status, 429);
  h.state.open = false;
  assert.equal((await call('GET')).status, 503);
});

test('Telegram: сотрудник без аккаунта — ссылка, кнопка, текст, /stop; владелец — как раньше', async (t) => {
  const texts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(url)).pathname.endsWith('/sendMessage')) {
      texts.push(JSON.parse(String(init!.body)).text);
    }
    return Response.json({ ok: true, result: { message_id: 7 } });
  });
  let linked = false;
  const bot = new TelegramBotService({
    botToken: '123456:TEST-TOKEN',
    userStore: { findByTelegramChatId: () => (linked ? { id: 'u-a' } : undefined) } as never,
    subscriptionStore: {} as never,
    invoiceStore: {} as never,
  });
  const calls: string[] = [];
  const heard = (line: string): CommandReply => {
    calls.push(line);
    return { html: line, buttons: [] };
  };
  bot.attachStaff({
    join: async (chatId, secret, username) => heard(`join ${chatId} ${secret} ${username}`),
    message: async (chatId, text) =>
      linked && text !== '/stop' ? null : heard(`${chatId} ${text}`),
    answer: async (chatId, data) => heard(`answer ${chatId} ${data}`),
  });
  const send = (text: string, type = 'private') =>
    bot.processUpdate({
      update_id: 1,
      message: {
        message_id: 5,
        date: 0,
        chat: { id: 9, type },
        from: { id: 9, username: 'asel' },
        text,
      },
    } as never);
  await send('/start staff_Abc-_1');
  await send('что у меня?');
  await send('/stop');
  await bot.processUpdate({
    update_id: 2,
    callback_query: {
      id: 'c',
      from: { id: 9 },
      message: { message_id: 5, chat: { id: 9 } },
      data: 'sf:d:st1',
    },
  } as never);
  assert.deepEqual(calls, ['join 9 Abc-_1 asel', '9 что у меня?', '9 /stop', 'answer 9 sf:d:st1']);
  assert.deepEqual(texts, calls);
  await send('/start staff_Abc-_1', 'group');
  assert.equal(calls.length, 4, 'в группе ссылка не работает');
  linked = true;
  await send('Кто что не сделал?');
  assert.equal(calls.length, 4, 'владелец — не сотрудник');
});
