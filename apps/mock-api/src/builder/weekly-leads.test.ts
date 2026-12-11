import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import type { Mailer, MailMessage } from '../services/mailer.js';
import { defaultConfig } from './service.js';
import { MemoryBuilderStore } from './store.js';
import type { Solution } from './types.js';
import {
  WEEKLY_LEADS_PER_AGENT,
  previousWeek,
  sendWeeklyLeadSummaries,
  weeklyLeadsLetter,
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
  return { store, counters, lead, deps, mails, logs };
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
  assert.deepEqual(result, { week: '2026-12-07', sent: 1, skipped: 2, failed: 0 });
  assert.equal(mails.length, 1);
  const [mail] = mails;
  assert.equal(mail?.to, 'alice@example.com');
  assert.equal(mail?.subject, 'Заявки за неделю: 3');
  const text = mail!.text;
  assert.match(text, /^Здравствуйте, Алиса!/);
  assert.match(text, /За неделю с 7 декабря по 13 декабря ваши агенты получили заявок: 3\./);
  assert.match(text, /«Цветы <Лиза>» — 2\n«Доставка» — 1/);
  assert.match(text, /1\. Анна · \+7 701 111 22 33 · Сколько стоит\?\n2\. Иван · @ivan\n/);
  assert.match(text, /Заявки в кабинете: https:\/\/ketner\.org\/solutions\/s1/);
  assert.match(text, /1\. Ольга · olga@example\.com · Есть доставка\?/);
  assert.match(text, /Отключить: https:\/\/ketner\.org\/settings$/);
  assert.match(mail!.html, /«Цветы &#60;Лиза&#62;» — 2<br>«Доставка» — 1/);

  // Повторный обход той же недели — второго письма нет.
  assert.deepEqual(await sendWeeklyLeadSummaries(deps), {
    week: '2026-12-07',
    sent: 0,
    skipped: 3,
    failed: 0,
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
  assert.match(mail.text, /«Цветы <Лиза>» — 24/);
  assert.match(mail.text, /20\. Анна/);
  assert.doesNotMatch(mail.text, /21\. Анна/);
  assert.match(mail.text, /И ещё 4 — в кабинете: https:\/\/ketner\.org\/solutions\/s1/);
  // Агент с бо́льшим числом заявок — первым.
  assert.ok(mail.text.indexOf('«Цветы <Лиза>» — 24') < mail.text.indexOf('«Доставка» — 1'));
});

test('письмо сводки без имени владельца и без заявок у агента в списке', () => {
  const letter = weeklyLeadsLetter({
    week: { from: '2026-12-06T19:00:00.000Z', to: '2026-12-13T19:00:00.000Z' },
    agents: [{ solutionId: 's9', name: 'Бот', count: 1, leads: [] }],
    site: 'https://ketner.org',
  });
  assert.match(letter.text, /^Здравствуйте!/);
  assert.match(letter.text, /И ещё 1 — в кабинете: https:\/\/ketner\.org\/solutions\/s9/);
});
