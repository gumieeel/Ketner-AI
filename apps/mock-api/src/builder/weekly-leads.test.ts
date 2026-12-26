import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import type { Mailer, MailMessage } from '../services/mailer.js';
import { defaultConfig } from './service.js';
import { MemoryBuilderStore } from './store.js';
import type { Solution } from './types.js';
import { MemoryBookingStore, type Booking } from './worker/store.js';
import {
  WEEKLY_LEADS_PER_AGENT,
  WEEKLY_UNANSWERED_PER_AGENT,
  groupQuestions,
  previousWeek,
  savedHoursLabel,
  savedMinutes,
  sendWeeklyLeadSummaries,
  weeklyLeadsLetter,
  weeklyValueTelegram,
  type WeeklyLeadsDeps,
} from './weekly-leads.js';

// Неделя 07–13.12.2026 (первая неделя сводки) по UTC+5: с 06.12 19:00 UTC по 13.12 19:00 UTC;
// письма — с 14.12 04:00 UTC по 15.12 19:00 UTC.
const SEND_AT = Date.parse('2026-12-14T04:00:00.000Z');
const IN_WEEK = '2026-12-09T10:00:00.000Z';

test('неделя сводки: понедельник–воскресенье по UTC+5, письма с понедельника 09:00 по вторник 23:59', () => {
  assert.deepEqual(previousWeek(Date.parse('2026-12-14T03:59:59.000Z')), {
    from: '2026-12-06T19:00:00.000Z',
    to: '2026-12-13T19:00:00.000Z',
    key: '2026-12-07',
    due: false,
  });
  assert.equal(previousWeek(SEND_AT).due, true);
  assert.equal(previousWeek(SEND_AT).key, '2026-12-07');
  // Понедельник 00:00 по UTC+5 — уже новая неделя, но 09:00 ещё не наступило.
  const monday = previousWeek(Date.parse('2026-12-13T19:00:00.000Z'));
  assert.equal(monday.key, '2026-12-07');
  assert.equal(monday.due, false);
  // Вторник 23:59:59 по UTC+5 — ещё окно; среда 00:00 — уже нет (поздняя сводка не приходит).
  assert.equal(previousWeek(Date.parse('2026-12-15T18:59:59.000Z')).due, true);
  const wednesday = previousWeek(Date.parse('2026-12-15T19:00:00.000Z'));
  assert.equal(wednesday.key, '2026-12-07');
  assert.equal(wednesday.due, false);
  // Воскресенье 23:59 — прошедшая неделя ещё предыдущая, и окно за неё давно закрыто.
  const sunday = previousWeek(Date.parse('2026-12-13T18:59:59.000Z'));
  assert.equal(sunday.key, '2026-11-30');
  assert.equal(sunday.due, false);
  // Следующая неделя — своё окно: 21.12 09:00 — 22.12 23:59.
  const next = previousWeek(Date.parse('2026-12-21T04:00:00.000Z'));
  assert.equal(next.key, '2026-12-14');
  assert.equal(next.due, true);
});

test('неделя сводки: до 07.12.2026 писем нет — выкладка в среду 09.12 ничего не шлёт', () => {
  // Понедельник 07.12 09:00 — окно за 30.11–06.12, но эта неделя раньше первой.
  const before = previousWeek(Date.parse('2026-12-07T04:00:00.000Z'));
  assert.equal(before.key, '2026-11-30');
  assert.equal(before.due, false);
  // Среда 09.12 (день выкладки) — окно за 30.11–06.12 закрыто и неделя раньше первой.
  assert.equal(previousWeek(Date.parse('2026-12-09T12:00:00.000Z')).due, false);
});

test('сводка: в среду после окна — ничего, даже если заявки были', async () => {
  const late = await world();
  await late.lead('s1', 'alice');
  late.deps.now = () => Date.parse('2026-12-15T19:00:00.000Z');
  assert.equal(await sendWeeklyLeadSummaries(late.deps), null);
  assert.equal(late.mails.length, 0);
});

function bot(id: string, ownerId: string, name: string): Solution {
  return {
    id,
    ownerId,
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: `slug-${id}`,
      greeting: 'Здравствуйте!',
      quickReplies: [],
      dailyCapCredits: 1000,
      corrections: [],
    },
    status: 'active',
    name,
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: IN_WEEK,
    updatedAt: IN_WEEK,
    version: 1,
  } as Solution;
}

async function world(options: { mailError?: Error; mailKind?: Mailer['kind'] } = {}) {
  const store = new MemoryBuilderStore();
  const counters = new MemoryCounterStore();
  for (const [id, ownerId, name] of [
    ['s1', 'alice', 'Цветы <Лиза>'],
    ['s2', 'alice', 'Доставка'],
    ['s3', 'bob', 'Бот Боба'],
    ['s4', 'carol', 'Бот Кэрол'],
    ['s5', 'dave', 'Бот без заявок'],
  ] as const) {
    await store.createSolution(
      bot(id, ownerId, name),
      { solutionId: id, number: 1, config: defaultConfig('Бот', 'ru'), createdAt: IN_WEEK },
      [],
    );
  }
  let seq = 0;
  const lead = (solutionId: string, ownerId: string, fields: Record<string, string> = {}) =>
    store.createLead({
      id: `l${++seq}`,
      solutionId,
      ownerId,
      conversationId: null,
      name: fields.name ?? 'Анна',
      contact: fields.contact ?? '+7 700 000 00 00',
      question: fields.question ?? 'Есть доставка?',
      status: 'new',
      createdAt: fields.at ?? IN_WEEK,
      updatedAt: fields.at ?? IN_WEEK,
    });
  const users: Record<string, { id: string; name: string; email: string }> = {
    alice: { id: 'alice', name: 'Алиса', email: 'alice@example.com' },
    bob: { id: 'bob', name: 'Боб', email: 'bob@example.com' },
    carol: { id: 'carol', name: 'Кэрол', email: 'tg-123@telegram.invalid' },
    dave: { id: 'dave', name: 'Дейв', email: 'dave@example.com' },
  };
  const mails: MailMessage[] = [];
  let failures = options.mailError ? 1 : 0;
  const logs: string[] = [];
  const deps: WeeklyLeadsDeps = {
    store: () => store,
    claims: () => counters,
    users: { findById: (id: string) => (users[id] ?? null) as never },
    optedOut: (userId) => userId === 'bob',
    mailer: {
      kind: options.mailKind ?? 'smtp',
      async send(message) {
        if (failures > 0) {
          failures -= 1;
          throw options.mailError;
        }
        mails.push(message);
      },
    },
    siteUrl: () => 'https://ketner.org/',
    now: () => SEND_AT,
    log: (message) => logs.push(message),
  };
  let conversations = 0;
  /** Разговор: вопрос клиента и ответ бота «ответа нет в данных» (или обычный ответ). */
  const unanswered = async (
    solutionId: string,
    ownerId: string,
    question: string,
    options: { at?: string; noAnswer?: boolean } = {},
  ) => {
    const id = `c${++conversations}`;
    const at = options.at ?? IN_WEEK;
    await store.createConversation({
      id,
      solutionId,
      ownerId,
      visitorId: `v-${id}`,
      messageCount: 0,
      createdAt: at,
      updatedAt: at,
    });
    const base = {
      conversationId: id,
      solutionId,
      ownerId,
      creditsUsd: 0,
      status: 'complete' as const,
    };
    await store.addBotMessage({
      ...base,
      id: `${id}-q`,
      role: 'user',
      content: question,
      model: null,
      offerContact: false,
      createdAt: at,
    });
    await store.addBotMessage({
      ...base,
      id: `${id}-a`,
      role: 'assistant',
      content: 'Это уточнит сотрудник.',
      model: { id: 'auto', name: 'Auto' },
      offerContact: true,
      ...(options.noAnswer === false ? {} : { noAnswer: true }),
      createdAt: new Date(Date.parse(at) + 1000).toISOString(),
    });
  };
  return { store, counters, lead, unanswered, deps, mails, logs };
}

test('сводка: одно письмо владельцу с заявками; выключил, без почты, без заявок — без письма', async () => {
  const { lead, deps, mails } = await world();
  await lead('s1', 'alice', {
    name: 'Анна',
    contact: '+7 701 111 22 33',
    question: 'Сколько стоит?',
  });
  await lead('s1', 'alice', { name: 'Иван', contact: '@ivan', question: '' });
  await lead('s2', 'alice', { name: 'Ольга', contact: 'olga@example.com' });
  await lead('s3', 'bob'); // выключил сводку
  await lead('s4', 'carol'); // вход через Telegram, почты нет
  await lead('s1', 'alice', { at: '2026-12-06T18:59:59.000Z' }); // до недели (по UTC+5)
  await lead('s1', 'alice', { at: '2026-12-13T19:00:00.000Z' }); // уже следующая неделя

  const result = await sendWeeklyLeadSummaries(deps);
  assert.deepEqual(result, {
    week: '2026-12-07',
    sent: 1,
    skipped: 2,
    failed: 0,
    telegramSent: 0,
    telegramFailed: 0,
  });
  assert.equal(mails.length, 1);
  const [mail] = mails;
  assert.equal(mail?.to, 'alice@example.com');
  assert.equal(mail?.subject, 'Агенты за неделю: ответов 0, заявок 3');
  const text = mail!.text;
  assert.match(text, /^Здравствуйте, Алиса!/);
  assert.match(
    text,
    /За неделю с 7 декабря по 13 декабря ваши агенты:\n— ответили клиентам: 0\n— получили заявок: 3\n\n/,
  );
  // Записей и вопросов без ответа не было — их строк нет; ответов нет — нет и оценки времени.
  assert.doesNotMatch(text, /записали|записей|без ответа|примерно/);
  assert.match(text, /«Цветы <Лиза>» — ответов: 0, заявок: 2\n«Доставка» — ответов: 0, заявок: 1/);
  assert.match(text, /1\. Анна · \+7 701 111 22 33 · Сколько стоит\?\n2\. Иван · @ivan\n/);
  assert.match(text, /Заявки в кабинете: https:\/\/ketner\.org\/solutions\/s1/);
  assert.match(text, /1\. Ольга · olga@example\.com · Есть доставка\?/);
  assert.match(text, /Отключить: https:\/\/ketner\.org\/settings$/);
  assert.match(
    mail!.html,
    /«Цветы &#60;Лиза&#62;» — ответов: 0, заявок: 2<br>«Доставка» — ответов: 0, заявок: 1/,
  );

  // Повторный обход той же недели — второго письма нет.
  assert.deepEqual(await sendWeeklyLeadSummaries(deps), {
    week: '2026-12-07',
    sent: 0,
    skipped: 3,
    failed: 0,
    telegramSent: 0,
    telegramFailed: 0,
  });
  assert.equal(mails.length, 1);
});

test('сводка: до понедельника 09:00 и без почтового сервиса — ничего', async () => {
  const early = await world();
  await early.lead('s1', 'alice');
  early.deps.now = () => SEND_AT - 1;
  assert.equal(await sendWeeklyLeadSummaries(early.deps), null);
  assert.equal(early.mails.length, 0);

  const none = await world({ mailKind: 'none' });
  await none.lead('s1', 'alice');
  assert.equal(await sendWeeklyLeadSummaries(none.deps), null);
});

test('сводка: письмо не ушло — отметка снята, следующий обход отправляет; в логе нет адреса', async () => {
  const smtpError = Object.assign(new Error('550 alice@example.com rejected'), {
    code: 'EENVELOPE',
  });
  const { lead, deps, mails, logs } = await world({ mailError: smtpError });
  await lead('s1', 'alice');
  assert.deepEqual(await sendWeeklyLeadSummaries(deps), {
    week: '2026-12-07',
    sent: 0,
    skipped: 0,
    failed: 1,
    telegramSent: 0,
    telegramFailed: 0,
  });
  assert.ok(logs.some((line) => line.includes('EENVELOPE')));
  assert.ok(logs.every((line) => !line.includes('alice@example.com')));
  assert.equal((await sendWeeklyLeadSummaries(deps))?.sent, 1);
  assert.equal(mails.length, 1);
});

test('сводка: что ввёл посетитель — в одну строку, коротко и экранировано; лишние — «и ещё N»', async () => {
  const { lead, deps, mails } = await world();
  await lead('s2', 'alice', {
    name: 'Пётр\nBcc: x@evil.test',
    contact: '<img src=x onerror=alert(1)>',
    question: `Вопрос ${'длинный '.repeat(60)}`,
  });
  for (let index = 0; index < WEEKLY_LEADS_PER_AGENT + 4; index += 1) await lead('s1', 'alice');
  await sendWeeklyLeadSummaries(deps);
  const mail = mails[0]!;
  assert.match(
    mail.text,
    /1\. Пётр Bcc: x@evil\.test · <img src=x onerror=alert\(1\)> · Вопрос длинный/,
  );
  assert.ok(!mail.html.includes('<img'));
  assert.match(mail.html, /&#60;img src=x onerror=alert\(1\)&#62;/);
  const question = mail.text.match(/· (Вопрос длинный[^\n]*)/)?.[1] ?? '';
  assert.ok(question.length <= 200 && question.endsWith('…'));
  assert.match(mail.text, /«Цветы <Лиза>» — ответов: 0, заявок: 24/);
  assert.match(mail.text, /20\. Анна/);
  assert.doesNotMatch(mail.text, /21\. Анна/);
  assert.match(mail.text, /И ещё 4 — в кабинете: https:\/\/ketner\.org\/solutions\/s1/);
  // Агент с бо́льшим числом заявок — первым.
  assert.ok(
    mail.text.indexOf('«Цветы <Лиза>» — ответов: 0, заявок: 24') <
      mail.text.indexOf('«Доставка» — ответов: 0, заявок: 1'),
  );
});

test('письмо сводки без имени владельца и без заявок у агента в списке', () => {
  const letter = weeklyLeadsLetter({
    week: { from: '2026-12-06T19:00:00.000Z', to: '2026-12-13T19:00:00.000Z' },
    agents: [
      {
        solutionId: 's9',
        name: 'Бот',
        answers: 0,
        bookings: 0,
        reminders: 0,
        returned: 0,
        count: 1,
        leads: [],
        unanswered: 0,
        questions: [],
      },
    ],
    site: 'https://ketner.org',
  });
  assert.match(letter.text, /^Здравствуйте!/);
  assert.match(letter.text, /И ещё 1 — в кабинете: https:\/\/ketner\.org\/solutions\/s9/);
});

// ── Вопросы без ответа ────────────────────────────────────────────────────────────────────────

test('сводка: владелец без заявок, но с вопросами без ответа — письмо с вопросами', async () => {
  const { unanswered, deps, mails } = await world();
  await unanswered('s5', 'dave', 'Возите в Астану?');
  await unanswered('s5', 'dave', 'возите в астану', { at: '2026-12-08T10:00:00.000Z' });
  await unanswered('s5', 'dave', 'Есть парковка?');
  await unanswered('s5', 'dave', 'Обычный вопрос', { noAnswer: false }); // ответ нашёлся
  await unanswered('s5', 'dave', 'Старый вопрос', { at: '2026-12-06T18:00:00.000Z' }); // до недели
  await unanswered('s3', 'bob', 'Где вы?'); // Боб выключил сводку

  const result = await sendWeeklyLeadSummaries(deps);
  assert.deepEqual(result, {
    week: '2026-12-07',
    sent: 1,
    skipped: 1,
    failed: 0,
    telegramSent: 0,
    telegramFailed: 0,
  });
  const mail = mails[0]!;
  assert.equal(mail.to, 'dave@example.com');
  // Ответов в неделе — 4 (три «нет в данных» и один обычный).
  assert.equal(mail.subject, 'Агенты за неделю: ответов 4, заявок 0, без ответа 3');
  assert.match(
    mail.text,
    /ваши агенты:\n— ответили клиентам: 4\n— получили заявок: 0\n— не нашли ответа в ваших данных: 3\n\n/,
  );
  assert.match(mail.text, /«Бот без заявок» — ответов: 4, заявок: 0, без ответа: 3/);
  assert.match(
    mail.text,
    /Вопросы без ответа \(3\):\n— Возите в Астану\? ×2\n— Есть парковка\?\nДобавьте ответы/,
  );
  assert.doesNotMatch(mail.text, /Заявки в кабинете/);
  assert.doesNotMatch(mail.text, /Обычный вопрос|Старый вопрос/);
  assert.match(
    mail.text,
    /в «Диалогах» или в «Исправленных ответах»: https:\/\/ketner\.org\/solutions\/s5/,
  );
  assert.match(
    mail.text,
    /если за неделю агенты отвечали клиентам, записывали, напоминали или получали заявки\./,
  );
});

test('сводка: заявки и вопросы без ответа — в одном письме; вопрос посетителя экранирован', async () => {
  const { lead, unanswered, deps, mails } = await world();
  await lead('s1', 'alice', { name: 'Анна', contact: '@anna', question: 'Букет?' });
  await lead('s2', 'alice');
  await unanswered('s1', 'alice', '<script>alert(1)</script> есть доставка ночью?');

  await sendWeeklyLeadSummaries(deps);
  assert.equal(mails.length, 1);
  const mail = mails[0]!;
  assert.equal(mail.subject, 'Агенты за неделю: ответов 1, заявок 2, без ответа 1');
  assert.match(
    mail.text,
    /— ответили клиентам: 1\n— получили заявок: 2\n— не нашли ответа в ваших данных: 1/,
  );
  assert.match(
    mail.text,
    /«Цветы <Лиза>» — ответов: 1, заявок: 1, без ответа: 1\n«Доставка» — ответов: 0, заявок: 1, без ответа: 0/,
  );
  assert.match(
    mail.text,
    /1\. Анна · @anna · Букет\?\nЗаявки в кабинете: https:\/\/ketner\.org\/solutions\/s1\nВопросы без ответа \(1\):/,
  );
  assert.ok(!mail.html.includes('<script>'));
  assert.match(mail.html, /&#60;script&#62;alert\(1\)&#60;\/script&#62; есть доставка ночью\?/);
});

test('вопросы без ответа: одинаковые — вместе, сначала частые; не больше лимита', () => {
  const at = (minute: number) => `2026-12-09T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const grouped = groupQuestions(
    [
      { question: 'Где вы?', createdAt: at(9) },
      { question: 'Есть парковка?', createdAt: at(8) },
      { question: '  есть   ПАРКОВКА!! ', createdAt: at(7) },
      { question: 'Ёлки продаёте?', createdAt: at(6) },
      { question: 'елки продаете', createdAt: at(5) },
      { question: 'Есть парковка', createdAt: at(4) },
      { question: '???', createdAt: at(3) },
      ...Array.from({ length: 8 }, (_, index) => ({
        question: `Вопрос ${index}`,
        createdAt: at(index),
      })),
    ],
    WEEKLY_UNANSWERED_PER_AGENT,
  );
  assert.deepEqual(grouped, [
    { question: 'Есть парковка?', times: 3 },
    { question: 'Ёлки продаёте?', times: 2 },
    { question: 'Где вы?', times: 1 },
    { question: 'Вопрос 7', times: 1 },
    { question: 'Вопрос 6', times: 1 },
  ]);
});

test('сводка: служебный бот-канарейка (skipSolutions) — не в письме, даже с заявками и вопросами', async () => {
  const { lead, unanswered, deps, mails } = await world();
  await lead('s1', 'alice');
  await lead('s2', 'alice');
  await unanswered('s2', 'alice', 'Сколько стоит проверка канарейки?');
  await unanswered('s5', 'dave', 'Сколько стоит проверка канарейки?');
  deps.skipSolutions = async () => new Set(['s2', 's5']);

  const result = await sendWeeklyLeadSummaries(deps);
  // У Дейва остался только бот-канарейка — письма нет совсем.
  assert.deepEqual(result, {
    week: '2026-12-07',
    sent: 1,
    skipped: 0,
    failed: 0,
    telegramSent: 0,
    telegramFailed: 0,
  });
  assert.equal(mails.length, 1);
  assert.equal(mails[0]!.to, 'alice@example.com');
  assert.equal(mails[0]!.subject, 'Агенты за неделю: ответов 0, заявок 1');
  assert.doesNotMatch(mails[0]!.text, /Доставка|канарейк/);
});

// ── Отчёт о пользе (4a) ───────────────────────────────────────────────────────────────────────

test('отчёт о пользе: оценка времени — по нормам, вниз до получаса; меньше получаса — без строки', () => {
  assert.equal(savedMinutes(40, 3), 95);
  assert.equal(savedMinutes(40, 3, 7), 102);
  assert.equal(savedHoursLabel(29), null);
  assert.equal(savedHoursLabel(30), '0,5 ч');
  assert.equal(savedHoursLabel(59), '0,5 ч');
  assert.equal(savedHoursLabel(60), '1 ч');
  assert.equal(savedHoursLabel(95), '1,5 ч');
});

test('отчёт о пользе: только ответы и записи, без заявок — письмо с ответами, записями и оценкой', async () => {
  const { store, deps, mails, unanswered } = await world();
  // 40 обычных ответов агента у Дейва за неделю.
  for (let index = 0; index < 40; index += 1)
    await unanswered('s5', 'dave', `Вопрос ${index}`, { noAnswer: false });
  // Ответ владельца и уведомление — не ответы агента.
  for (const [id, author] of [
    ['own', 'owner'],
    ['note', 'notice'],
  ] as const) {
    await store.addBotMessage({
      id,
      conversationId: 'c1',
      solutionId: 's5',
      ownerId: 'dave',
      role: 'assistant',
      content: 'Здравствуйте, это владелец.',
      model: null,
      offerContact: false,
      author,
      creditsUsd: 0,
      status: 'complete',
      createdAt: IN_WEEK,
    });
  }
  const bookings = new MemoryBookingStore();
  const booking = (id: string, over: Partial<Booking>): Booking => ({
    id,
    userId: 'dave',
    solutionId: 's5',
    conversationId: null,
    channel: 'telegram',
    serviceKey: 'cut',
    serviceName: 'Стрижка',
    startsAt: '2026-12-20T10:00:00.000Z',
    endsAt: '2026-12-20T11:00:00.000Z',
    customerName: 'Анна',
    customerContact: null,
    status: 'confirmed',
    confirmedBy: 'auto',
    rescheduledFrom: null,
    pendingChange: null,
    decisionUntil: null,
    calendarSynced: true,
    reminderStatus: 'none',
    remindAt: null,
    visitOutcome: null,
    createdAt: IN_WEEK,
    updatedAt: IN_WEEK,
    ...over,
  });
  for (const row of [
    booking('b1', {}),
    booking('b2', { confirmedBy: 'owner' }),
    booking('b3', { status: 'cancelled' }), // записал, потом отменили — запись всё равно была
    booking('b4', { confirmedBy: null, status: 'declined' }), // владелец отказал
    booking('b5', { rescheduledFrom: 'b1' }), // перенос — та же запись
    booking('b6', { createdAt: '2026-12-06T18:00:00.000Z' }), // до недели
  ])
    bookings.rows.set(row.id, row);
  deps.bookings = () => bookings;

  assert.deepEqual(await sendWeeklyLeadSummaries(deps), {
    week: '2026-12-07',
    sent: 1,
    skipped: 0,
    failed: 0,
    telegramSent: 0,
    telegramFailed: 0,
  });
  const mail = mails[0]!;
  assert.equal(mail.to, 'dave@example.com');
  assert.equal(mail.subject, 'Агенты за неделю: ответов 40, записей 3, заявок 0');
  assert.match(
    mail.text,
    /ваши агенты:\n— ответили клиентам: 40\n— записали клиентов: 3\n— получили заявок: 0\nЭто примерно 1,5 ч вашего времени \(оценка: 2 мин на ответ, 5 мин на запись\)\.\n\n/,
  );
  assert.match(mail.text, /«Бот без заявок» — ответов: 40, записей: 3, заявок: 0\n\n/);
  // Ни заявок, ни вопросов без ответа — отдельного абзаца агента нет.
  assert.doesNotMatch(mail.text, /«Бот без заявок»:/);
});

test('отчёт о пользе: записи без других событий — имя агента «Агент», канарейка не считается', async () => {
  const { deps, mails } = await world();
  const bookings = new MemoryBookingStore();
  const base = {
    userId: 'dave',
    conversationId: null,
    channel: 'telegram',
    serviceKey: 'cut',
    serviceName: 'Стрижка',
    startsAt: '2026-12-20T10:00:00.000Z',
    endsAt: '2026-12-20T11:00:00.000Z',
    customerName: 'Анна',
    customerContact: null,
    status: 'confirmed',
    confirmedBy: 'auto',
    rescheduledFrom: null,
    pendingChange: null,
    decisionUntil: null,
    calendarSynced: true,
    reminderStatus: 'none',
    remindAt: null,
    visitOutcome: null,
    createdAt: IN_WEEK,
    updatedAt: IN_WEEK,
  } satisfies Omit<Booking, 'id' | 'solutionId'>;
  bookings.rows.set('b1', { ...base, id: 'b1', solutionId: 's5' });
  bookings.rows.set('b2', { ...base, id: 'b2', solutionId: 'canary' });
  deps.bookings = () => bookings;
  deps.skipSolutions = async () => new Set(['canary']);

  await sendWeeklyLeadSummaries(deps);
  assert.equal(mails.length, 1);
  assert.equal(mails[0]!.subject, 'Агенты за неделю: ответов 0, записей 1, заявок 0');
  assert.match(mails[0]!.text, /«Агент» — ответов: 0, записей: 1, заявок: 0/);
  // 5 минут — меньше получаса: оценки нет.
  assert.doesNotMatch(mails[0]!.text, /примерно/);
});

test('отчёт о пользе: имя и всё, что ввёл посетитель, экранировано в HTML', () => {
  const letter = weeklyLeadsLetter({
    userName: '<b>Алиса</b>',
    week: { from: '2026-12-06T19:00:00.000Z', to: '2026-12-13T19:00:00.000Z' },
    agents: [
      {
        solutionId: 's1',
        name: '<a href="https://evil.test">Бот</a>',
        answers: 15,
        bookings: 1,
        reminders: 0,
        returned: 0,
        count: 0,
        leads: [],
        unanswered: 0,
        questions: [],
      },
    ],
    site: 'https://ketner.org',
  });
  assert.ok(!letter.html.includes('<a href') && !letter.html.includes('<b>'));
  assert.match(letter.html, /&#60;a href=&#34;https:\/\/evil\.test&#34;&#62;Бот&#60;\/a&#62;/);
  assert.match(letter.html, /Здравствуйте, &#60;b&#62;Алиса&#60;\/b&#62;!/);
  // 15 × 2 + 1 × 5 = 35 минут — полчаса.
  assert.match(letter.text, /Это примерно 0,5 ч вашего времени/);
});

test('4b: напоминания и вернувшиеся клиенты — в письме и в боте; нулей нет; канарейка не считается', async () => {
  const { deps, mails } = await world();
  const sent: string[] = [];
  deps.telegram = {
    canNotify: () => true,
    notifyOwner: async (_userId, html) => {
      sent.push(html);
    },
  };
  deps.skipSolutions = async () => new Set(['canary']);
  let counts = [
    { ownerId: 'dave', solutionId: 's5', sent: 35, returned: 4 },
    { ownerId: 'dave', solutionId: 'canary', sent: 9, returned: 9 },
  ];
  deps.followups = () => ({ followupCountsBetween: async () => counts });
  await sendWeeklyLeadSummaries(deps);
  assert.equal(mails[0]!.subject, 'Агенты за неделю: ответов 0, вернулись 4, заявок 0');
  assert.match(
    mails[0]!.text,
    /— ответили клиентам: 0\n— напомнили замолчавшим клиентам: 35\n— вернули замолчавших клиентов: 4\n— получили заявок: 0\nЭто примерно 0,5 ч вашего времени \(оценка: 2 мин на ответ, 1 мин на напоминание\)\./,
  );
  assert.match(mails[0]!.text, /«Агент» — ответов: 0, вернулись: 4, заявок: 0/);
  assert.match(sent[0]!, /Напомнили замолчавшим клиентам: 35\nВернули замолчавших клиентов: 4\n/);

  // Напомнили, но никто не вернулся: «вернули: 0» не пишем.
  const quiet = await world();
  counts = [{ ownerId: 'dave', solutionId: 's5', sent: 2, returned: 0 }];
  quiet.deps.followups = () => ({ followupCountsBetween: async () => counts });
  await sendWeeklyLeadSummaries(quiet.deps);
  assert.match(quiet.mails[0]!.text, /напомнили замолчавшим клиентам: 2/);
  assert.doesNotMatch(quiet.mails[0]!.text, /верну/);
});

test('почта в отчёте: строка, оценка времени; без агентов — письмо только о почте; сбой почты не мешает', async () => {
  const { lead, deps, mails, logs } = await world();
  await lead('s1', 'alice');
  const sent: string[] = [];
  deps.telegram = {
    canNotify: () => true,
    notifyOwner: async (_userId, html) => void sent.push(html),
  };
  deps.mail = () => ({
    weekCounts: async (from, to) => {
      assert.deepEqual([from, to], ['2026-12-06T19:00:00.000Z', '2026-12-13T19:00:00.000Z']);
      return [
        { userId: 'alice', triaged: 40, answered: 7 },
        { userId: 'dave', triaged: 31, answered: 0 },
        { userId: 'bob', triaged: 5, answered: 0 }, // выключил сводку
      ];
    },
  });
  await sendWeeklyLeadSummaries(deps);
  assert.deepEqual(mails.map((mail) => mail.to).sort(), ['alice@example.com', 'dave@example.com']);
  const alice = mails.find((mail) => mail.to === 'alice@example.com')!;
  assert.equal(alice.subject, 'Агенты за неделю: ответов 0, заявок 1, писем разобрано 40');
  assert.match(
    alice.text,
    /— получили заявок: 1\nПочта: разобрано писем — 40, ваших ответов по готовым черновикам — 7\.\nЭто примерно 1 ч вашего времени \(оценка: 1 мин на письмо, 3 мин на ответ письмом\)\./,
  );
  const dave = mails.find((mail) => mail.to === 'dave@example.com')!;
  assert.equal(dave.subject, 'Почта за неделю: разобрано писем 31, ответов 0');
  assert.match(
    dave.text,
    /^Здравствуйте, Дейв!\n\nИтоги недели с 7 декабря по 13 декабря\.\nПочта: разобрано писем — 31, [^\n]+ — 0\.\nЭто примерно 0,5 ч вашего времени \(оценка: 1 мин на письмо\)\.\n\nОтчёт приходит/,
  );
  assert.doesNotMatch(dave.text, /агенты:|заявок:/);
  assert.equal(
    sent[1],
    '📊 <b>Итоги недели</b> — с 7 декабря по 13 декабря\nПочта: разобрано писем — 31, ваших ответов по готовым черновикам — 0\nЭто примерно 0,5 ч вашего времени (оценка: 1 мин на письмо).',
  );

  const broken = await world();
  await broken.lead('s1', 'alice');
  broken.deps.mail = () => ({
    weekCounts: async () => {
      throw Object.assign(new Error('нет таблицы'), { code: '42P01' });
    },
  });
  assert.equal((await sendWeeklyLeadSummaries(broken.deps))?.sent, 1);
  assert.doesNotMatch(broken.mails[0]!.text, /Почта/);
  assert.ok(broken.logs.some((line) => line.includes('42P01')));
  assert.equal(
    logs.some((line) => line.includes('не посчитана')),
    false,
  );
});

// ── Короткий отчёт в боте Ketner (4a-2) ───────────────────────────────────────────────────────

test('отчёт в боте: числа недели, агенты строкой, имена экранированы для Telegram HTML', () => {
  const agent = (name: string, answers: number, bookings = 0, count = 0, unanswered = 0) => ({
    name,
    answers,
    bookings,
    reminders: 0,
    returned: 0,
    count,
    unanswered,
  });
  const html = weeklyValueTelegram({
    week: { from: '2026-12-06T19:00:00.000Z', to: '2026-12-13T19:00:00.000Z' },
    agents: [
      agent('<a href="https://evil.test">Цветы</a> & <b>Ко</b>', 30, 3, 2, 1),
      agent('', 10),
      ...Array.from({ length: 5 }, (_, index) => agent(`Бот ${index}`, 0)),
    ],
  });
  assert.equal(
    html,
    [
      '📊 <b>Итоги недели</b> — с 7 декабря по 13 декабря',
      'Агенты ответили клиентам: 40',
      'Записали клиентов: 3',
      'Заявок: 2',
      'Не нашли ответа в ваших данных: 1',
      'Это примерно 1,5 ч вашего времени (оценка: 2 мин на ответ, 5 мин на запись).',
      '',
      '«&#60;a href=&#34;https://evil.test&#34;&#62;Цветы&#60;/a&#62; &#38; &#60;b&#62;Ко&#60;/b&#62;» — ответов 30, записей 3, заявок 2',
      '«Агент» — ответов 10, записей 0, заявок 0',
      '«Бот 0» — ответов 0, записей 0, заявок 0',
      '«Бот 1» — ответов 0, записей 0, заявок 0',
      '«Бот 2» — ответов 0, записей 0, заявок 0',
      'И ещё агентов: 2',
      '',
      'Заявки и вопросы без ответа — в кабинете.',
    ].join('\n'),
  );
  // Один агент, без записей, заявок и вопросов: без списка агентов и без строки про кабинет.
  assert.equal(
    weeklyValueTelegram({
      week: { from: '2026-12-06T19:00:00.000Z', to: '2026-12-13T19:00:00.000Z' },
      agents: [agent('Бот', 5)],
    }),
    '📊 <b>Итоги недели</b> — с 7 декабря по 13 декабря\nАгенты ответили клиентам: 5\nЗаявок: 0',
  );
});

test('отчёт в боте: и с почтой, и без неё (вход через Telegram); выключил — нет; повтор — нет', async () => {
  const { lead, unanswered, deps, mails } = await world();
  await lead('s1', 'alice');
  await lead('s3', 'bob'); // выключил сводку
  await lead('s4', 'carol'); // почты нет, Telegram есть
  await unanswered('s5', 'dave', 'Есть парковка?'); // Telegram не привязан
  const sent: Array<{ userId: string; html: string }> = [];
  deps.telegram = {
    canNotify: (userId) => userId !== 'dave',
    async notifyOwner(userId, html) {
      sent.push({ userId, html });
    },
  };

  assert.deepEqual(await sendWeeklyLeadSummaries(deps), {
    week: '2026-12-07',
    sent: 2,
    skipped: 2,
    failed: 0,
    telegramSent: 2,
    telegramFailed: 0,
  });
  assert.deepEqual(sent.map((item) => item.userId).sort(), ['alice', 'carol']);
  assert.match(sent.find((item) => item.userId === 'carol')!.html, /Заявок: 1/);
  assert.deepEqual(mails.map((mail) => mail.to).sort(), ['alice@example.com', 'dave@example.com']);

  // Повторный обход той же недели — ни письма, ни сообщения.
  const again = await sendWeeklyLeadSummaries(deps);
  assert.equal(again?.telegramSent, 0);
  assert.equal(again?.sent, 0);
  assert.equal(sent.length, 2);
});

test('отчёт в боте: не ушло — отметка снята, следующий обход отправляет; без почтового сервиса — только бот', async () => {
  const { lead, deps, mails, logs } = await world({ mailKind: 'none' });
  await lead('s1', 'alice');
  let failures = 1;
  const sent: string[] = [];
  deps.telegram = {
    canNotify: () => true,
    async notifyOwner(userId) {
      if (failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('Telegram не принял alice'), { code: 'ETELEGRAM' });
      }
      sent.push(userId);
    },
  };
  assert.deepEqual(await sendWeeklyLeadSummaries(deps), {
    week: '2026-12-07',
    sent: 0,
    skipped: 0,
    failed: 0,
    telegramSent: 0,
    telegramFailed: 1,
  });
  assert.ok(logs.some((line) => line.includes('ETELEGRAM')));
  assert.equal((await sendWeeklyLeadSummaries(deps))?.telegramSent, 1);
  assert.deepEqual(sent, ['alice']);
  assert.equal(mails.length, 0);
});
