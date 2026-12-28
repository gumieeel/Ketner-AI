import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildInbox,
  INBOX_LIMIT,
  INBOX_MAIL_CHARS,
  INBOX_MAIL_LIMIT,
  INBOX_TEXT_CHARS,
  type InboxDeps,
} from './inbox.js';
import type { WaitingLetter } from '../mail/mail-store.js';
import type { Followup } from '../telegram/followup-store.js';
import type { Booking } from './worker/store.js';
import type { BotConversation, BotLead, BotMessage, BotReplyDraft, Solution } from './types.js';

const NOW = new Date('2026-12-19T10:00:00.000Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
const OWNER = 'u-owner';

function solution(id: string, type: Solution['type'] = 'customer_bot'): Solution {
  return {
    id,
    ownerId: OWNER,
    type,
    name: `Агент ${id}`,
    ...(type === 'customer_bot'
      ? { bot: { slug: id, greeting: '', quickReplies: [], dailyCapCredits: 10, corrections: [] } }
      : {}),
  } as unknown as Solution;
}

function conversation(id: string, extra: Partial<BotConversation> = {}): BotConversation {
  return {
    id,
    solutionId: 'bot-a',
    ownerId: OWNER,
    visitorId: id.startsWith('tg') ? `tg:${id}` : `v_${id}`,
    messageCount: 2,
    createdAt: at(-120),
    updatedAt: at(-5),
    ...extra,
  };
}

function message(
  id: string,
  conversationId: string,
  role: BotMessage['role'],
  content: string,
  minutes: number,
): BotMessage {
  return {
    id,
    conversationId,
    solutionId: 'bot-a',
    ownerId: OWNER,
    role,
    content,
    model: null,
    offerContact: false,
    creditsUsd: 0,
    status: 'complete',
    createdAt: at(minutes),
  };
}

function draft(id: string, conversationId: string, questionMessageId: string, decideIn: number) {
  return {
    id,
    ownerId: OWNER,
    solutionId: 'bot-a',
    conversationId,
    questionMessageId,
    content: 'Стрижка стоит 1500 ₽.',
    offerContact: false,
    status: 'pending',
    decideUntil: at(decideIn),
    decidedAt: null,
    sentMessageId: null,
    ownerChat: null,
    editPromptMessageId: null,
    createdAt: at(-1),
    updatedAt: at(-1),
  } satisfies BotReplyDraft;
}

function booking(id: string, extra: Partial<Booking>): Booking {
  return {
    id,
    userId: OWNER,
    solutionId: 'bot-a',
    conversationId: 'c-book',
    channel: 'web',
    serviceKey: 'cut',
    serviceName: 'Стрижка',
    startsAt: at(24 * 60),
    endsAt: at(24 * 60 + 60),
    customerName: 'Анна',
    customerContact: null,
    status: 'confirmed',
    confirmedBy: 'auto',
    rescheduledFrom: null,
    pendingChange: null,
    decisionUntil: null,
    calendarSynced: false,
    reminderStatus: 'none',
    remindAt: null,
    visitOutcome: null,
    createdAt: at(-30),
    updatedAt: at(-30),
    ...extra,
  };
}

function lead(
  id: string,
  status: BotLead['status'],
  minutes: number,
  question = 'Перезвоните',
): BotLead {
  return {
    id,
    solutionId: 'bot-a',
    ownerId: OWNER,
    conversationId: null,
    name: 'Иван',
    contact: '+7 700 000 00 00',
    question,
    status,
    createdAt: at(minutes),
    updatedAt: at(minutes),
  };
}

const SINCE_MINUTE = 60_000;

function deps(
  overrides: Partial<{
    solutions: Solution[];
    drafts: BotReplyDraft[];
    conversations: BotConversation[];
    messages: BotMessage[];
    leads: BotLead[];
    bookings: Booking[] | null;
    followups: Followup[] | null;
    letters: WaitingLetter[] | null;
  }> = {},
) {
  const calls: string[] = [];
  const data = {
    solutions: [solution('bot-a')],
    drafts: [] as BotReplyDraft[],
    conversations: [] as BotConversation[],
    messages: [] as BotMessage[],
    leads: [] as BotLead[],
    bookings: [] as Booking[] | null,
    followups: null as Followup[] | null,
    letters: null as WaitingLetter[] | null,
    ...overrides,
  };
  const value: InboxDeps = {
    now: NOW,
    store: {
      async listSolutions(ownerId) {
        calls.push(`solutions:${ownerId}`);
        return ownerId === OWNER ? data.solutions : [];
      },
      async listPendingDrafts(ownerId, solutionId) {
        return data.drafts.filter(
          (item) => item.ownerId === ownerId && item.solutionId === solutionId,
        );
      },
      async getConversation(_solutionId, id) {
        return data.conversations.find((item) => item.id === id) ?? null;
      },
      async listBotMessages(ownerId, _solutionId, conversationId) {
        calls.push(`messages:${conversationId}`);
        return data.messages.filter(
          (item) => item.ownerId === ownerId && item.conversationId === conversationId,
        );
      },
      async listConversations(ownerId, solutionId) {
        return data.conversations.filter(
          (item) => item.ownerId === ownerId && item.solutionId === solutionId,
        );
      },
      async listLeads(ownerId, solutionId) {
        return data.leads.filter(
          (item) => item.ownerId === ownerId && item.solutionId === solutionId,
        );
      },
    },
    followups:
      data.followups === null
        ? null
        : {
            async listReady(userId, limit) {
              calls.push('followups');
              return data.followups!.filter((item) => item.userId === userId).slice(0, limit);
            },
          },
    mail:
      data.letters === null
        ? null
        : {
            async waiting(userId, since, limit) {
              calls.push(`mail:${userId}:${since}`);
              return userId === OWNER ? data.letters!.slice(0, limit) : [];
            },
          },
    bookings:
      data.bookings === null
        ? null
        : {
            async listForOwner(userId, solutionId) {
              return data.bookings!.filter(
                (item) => item.userId === userId && item.solutionId === solutionId,
              );
            },
          },
  };
  return { value, calls };
}

test('«Входящие»: черновики, записи на решении, «ждёт ответа», новые заявки — по порядку', async () => {
  const takeover = { by: OWNER, since: at(-20), activeAt: at(-10) };
  const { value } = deps({
    solutions: [solution('bot-a'), solution('helper', 'assistant')],
    conversations: [
      conversation('c-draft'),
      conversation('tg-reply', { takeover }),
      conversation('c-answered', { takeover }),
      conversation('c-expired', { takeover: { by: OWNER, since: at(-90), activeAt: at(-60) } }),
    ],
    messages: [
      message('m1', 'c-draft', 'user', 'Сколько стоит стрижка?', -2),
      message('m2', 'tg-reply', 'user', 'Вы тут?', -3),
      message('m3', 'c-answered', 'user', 'Привет', -9),
      {
        ...message('m4', 'c-answered', 'assistant', 'Здравствуйте, это Анна', -8),
        author: 'owner',
      },
      message('m5', 'c-expired', 'user', 'Алло', -40),
    ],
    drafts: [
      draft('dr-late', 'c-draft', 'm1', 12),
      draft('dr-soon', 'c-draft', 'm1', 3),
      draft('dr-gone', 'c-draft', 'm1', -1),
    ],
    bookings: [
      booking('bk-new', {
        status: 'awaiting_owner',
        pendingChange: 'create',
        decisionUntil: at(5),
      }),
      booking('bk-cancel', { pendingChange: 'cancel', decisionUntil: at(60) }),
      booking('bk-ok', {}),
      booking('bk-old', {
        status: 'awaiting_owner',
        pendingChange: 'create',
        decisionUntil: at(-1),
      }),
    ],
    leads: [
      lead('ld-new', 'new', -30),
      lead('ld-older', 'new', -6 * 24 * 60),
      lead('ld-done', 'done', -10),
      lead('ld-stale', 'new', -8 * 24 * 60),
    ],
  });
  const inbox = await buildInbox(OWNER, value);
  assert.deepEqual(
    inbox.items.map((item) => `${item.kind}:${'id' in item ? item.id : item.conversationId}`),
    [
      // Со сроком — ближайший первым.
      'draft:dr-soon',
      'booking:bk-new',
      'draft:dr-late',
      'booking:bk-cancel',
      // Без срока — новые первыми.
      'reply:tg-reply',
      'lead:ld-new',
      'lead:ld-older',
    ],
  );
  assert.deepEqual(inbox.counts, { draft: 2, booking: 2, followup: 0, reply: 1, lead: 2, mail: 0 });
  assert.equal(inbox.truncated, false);

  const first = inbox.items[0]!;
  assert.equal(first.kind, 'draft');
  if (first.kind === 'draft') {
    assert.equal(first.question, 'Сколько стоит стрижка?');
    assert.equal(first.proposal, 'Стрижка стоит 1500 ₽.');
    assert.equal(first.solutionName, 'Агент bot-a');
    assert.equal(first.channel, 'web');
  }
  const reply = inbox.items.find((item) => item.kind === 'reply');
  assert.ok(reply && reply.kind === 'reply');
  assert.equal(reply.channel, 'telegram');
  assert.equal(reply.lastMessage, 'Вы тут?');
  assert.equal(
    reply.until,
    new Date(Date.parse(takeover.activeAt) + 30 * SINCE_MINUTE).toISOString(),
  );
  const cancel = inbox.items.find((item) => item.kind === 'booking' && item.id === 'bk-cancel');
  assert.ok(cancel && cancel.kind === 'booking');
  assert.equal(cancel.change, 'cancel');
});

test('«Входящие»: только владелец; без агента-работника — без записей; длинный текст обрезан', async () => {
  const long = 'а'.repeat(INBOX_TEXT_CHARS + 50);
  const { value } = deps({
    bookings: null,
    leads: [lead('ld-long', 'new', -1, long)],
  });
  const own = await buildInbox(OWNER, value);
  assert.equal(own.items.length, 1);
  const item = own.items[0]!;
  assert.ok(item.kind === 'lead');
  assert.equal(item.question.length, INBOX_TEXT_CHARS);
  assert.ok(item.question.endsWith('…'));
  // Текст клиента — как есть, без HTML-разметки и без экранирования (кабинет показывает текстом).
  const { value: html } = deps({
    leads: [lead('ld-html', 'new', -1, '<b>Срочно</b> & <a href="x">')],
  });
  const [htmlItem] = (await buildInbox(OWNER, html)).items;
  assert.ok(htmlItem?.kind === 'lead');
  assert.equal(htmlItem.question, '<b>Срочно</b> & <a href="x">');

  const stranger = await buildInbox('u-stranger', value);
  assert.deepEqual(stranger, {
    items: [],
    counts: { draft: 0, booking: 0, followup: 0, reply: 0, lead: 0, mail: 0 },
    truncated: false,
  });
});

test('«Входящие»: не больше INBOX_LIMIT карточек, история разговора читается один раз', async () => {
  const leads = Array.from({ length: INBOX_LIMIT + 5 }, (_, index) =>
    lead(`ld-${index}`, 'new', -index - 1),
  );
  const conversations = [conversation('c-1')];
  const messages = [message('m1', 'c-1', 'user', 'Вопрос', -2)];
  const drafts = [draft('dr-1', 'c-1', 'm1', 10)];
  const { value, calls } = deps({ leads, conversations, messages, drafts });
  const inbox = await buildInbox(OWNER, value);
  assert.equal(inbox.items.length, INBOX_LIMIT);
  assert.equal(inbox.counts.lead, INBOX_LIMIT + 5);
  assert.equal(inbox.truncated, true);
  assert.equal(inbox.items[0]?.kind, 'draft');
  assert.equal(calls.filter((call) => call === 'messages:c-1').length, 1);
});

function followup(id: string, extra: Partial<Followup> = {}): Followup {
  return {
    id,
    userId: OWNER,
    solutionId: 'bot-a',
    conversationId: 'c-silent',
    anchorMessageId: 'm1',
    step: 1,
    dueAt: at(-10),
    delivery: 'bot',
    status: 'drafted',
    skipReason: null,
    content: 'Здравствуйте! Ваш вопрос ещё актуален?',
    sentMessageId: null,
    repliedAt: null,
    createdAt: at(-1200),
    updatedAt: at(-10),
    ...extra,
  };
}

test('«Входящие»: готовые напоминания — со сроком; без настройки агента и просроченные не видны', async () => {
  const reminding = solution('bot-a');
  reminding.bot!.followups = { enabled: true };
  const data = {
    solutions: [reminding, solution('bot-b')],
    conversations: [
      conversation('c-silent', { visitorId: 'tgb:777' }),
      conversation('c-b', { visitorId: 'tgb:778', solutionId: 'bot-b' }),
    ],
    // Окно Telegram закрывается через час — раньше, чем два часа на решение.
    messages: [message('m1', 'c-silent', 'user', 'Сколько <b>стоит</b>?', -23 * 60)],
    followups: [
      followup('fu-owner', { step: 2, delivery: 'owner', dueAt: at(-60) }),
      followup('fu-bot'),
      followup('fu-late', { step: 3, delivery: 'owner', dueAt: at(-8 * 24 * 60) }),
      followup('fu-other-agent', { solutionId: 'bot-b', conversationId: 'c-b' }),
      followup('fu-gone', { conversationId: 'c-deleted' }),
    ],
  };
  const inbox = await buildInbox(OWNER, deps(data).value);
  assert.deepEqual(
    inbox.items.map((item) => ('id' in item ? item.id : '')),
    ['fu-bot', 'fu-owner'],
  );
  assert.equal(inbox.counts.followup, 2);
  const [bot, owner] = inbox.items;
  assert.ok(bot?.kind === 'followup' && owner?.kind === 'followup');
  assert.equal(bot.decideUntil, at(60));
  assert.equal(bot.question, 'Сколько <b>стоит</b>?');
  assert.equal(bot.chatUrl, 'tg://user?id=777');
  assert.equal(bot.channel, 'telegram');
  assert.equal(owner.decideUntil, at(7 * 24 * 60 - 60));

  // Ни один агент не напоминает — таблица напоминаний не читается.
  const off = deps({ ...data, solutions: [solution('bot-b')] });
  assert.deepEqual((await buildInbox(OWNER, off.value)).items, []);
  assert.ok(!off.calls.includes('followups'));
});

const letter = (id: string, extra: Partial<WaitingLetter> = {}): WaitingLetter => ({
  id,
  account: 'owner@example.com',
  receivedAt: at(-10),
  fromAddress: 'daria@example.com',
  fromName: 'Дарья',
  replyTo: null,
  subject: 'Вопрос',
  text: 'Сколько стоит стрижка?',
  sorted: true,
  summary: 'Дарья спрашивает цену',
  draft: 'Здравствуйте! 5 000 ₸.',
  ...extra,
});

test('«Входящие»: письма — среди заявок по времени, адрес ответа виден, чужому пусто', async () => {
  const hostile = '<b>Срочно</b> <a href="https://evil.example">сюда</a>';
  const { value, calls } = deps({
    leads: [lead('ld', 'new', -20)],
    letters: [
      letter('em-form', {
        fromAddress: 'no-reply@site.example',
        replyTo: 'client@example.com',
        text: `${hostile}${'а'.repeat(INBOX_MAIL_CHARS)}`,
      }),
      letter('em-robot', {
        fromAddress: 'no-reply@site.example',
        draft: null,
        receivedAt: at(-30),
      }),
      letter('em-raw', { sorted: false, summary: null, draft: null, receivedAt: at(-40) }),
    ],
  });
  const inbox = await buildInbox(OWNER, value);
  assert.deepEqual(
    inbox.items.map((item) => ('id' in item ? item.id : '')),
    ['em-form', 'ld', 'em-robot', 'em-raw'],
  );
  assert.equal(inbox.counts.mail, 3);
  assert.equal(inbox.truncated, false);
  assert.ok(calls.includes(`mail:${OWNER}:${at(-7 * 24 * 60)}`));
  const [form, , robot, raw] = inbox.items;
  assert.ok(form?.kind === 'mail' && robot?.kind === 'mail' && raw?.kind === 'mail');
  assert.equal(form.replyTo, 'client@example.com');
  assert.ok(form.text!.startsWith(hostile), 'текст письма — как есть, показывает его кабинет');
  assert.equal(form.text!.length, INBOX_MAIL_CHARS);
  assert.equal(robot.replyTo, null);
  assert.equal(raw.sorted, false);
  assert.deepEqual((await buildInbox('u-stranger', value)).items, []);

  const many = deps({
    letters: Array.from({ length: INBOX_MAIL_LIMIT + 1 }, (_, index) => letter(`em-${index}`)),
  });
  const full = await buildInbox(OWNER, many.value);
  assert.equal(full.items.length, INBOX_MAIL_LIMIT);
  assert.equal(full.truncated, true);
});
