/**
 * «Входящие», шаг 3a (docs/PRODUCT_V2.md, раздел 3): одна лента того, что ждёт владельца, из уже
 * существующих источников — новой таблицы нет.
 *
 * - `draft` — агент предлагает ответ («Черновик», `bot_reply_drafts` в `pending`);
 * - `booking` — запись, перенос или отмена ждут решения (`agent_bookings`, `pending_change`);
 * - `followup` — готово напоминание замолчавшему клиенту личного чата (`conversation_followups` в
 *   `drafted`): отправит бот или сам владелец;
 * - `reply` — владелец ведёт разговор сам («Ответить самому»), а последним написал клиент;
 * - `lead` — клиент оставил контакт и ждёт звонка (`bot_leads` в `new`, последние 7 дней);
 * - `mail` — письму нужен ответ или Ketner его не разобрал (`email_messages`, последние 7 дней). Ketner
 *   сам не отправляет: владелец отвечает из своей почты.
 *
 * Действия — адреса кабинета (черновики, записи, напоминания, «Ответить самому», заявки). Лента
 * только владельца: каждая выборка — по `ownerId` из сессии. Всё, что написал клиент, отдаётся как
 * есть — простой текст; кабинет показывает его текстом, без HTML.
 */

import { followupDeadline, followupsOn } from '../telegram/business-followups.js';
import type { MailStore } from '../mail/mail-store.js';
import { isRobot } from '../mail/triage.js';
import type { FollowupStore } from '../telegram/followup-store.js';
import type { Booking, BookingChannel, BookingStore } from './worker/store.js';
import type { BuilderStore } from './store.js';
import type { BotConversation, BotMessage, Solution } from './types.js';
import { conversationChannel, humanReplying, takeoverUntil } from './owner-takeover.js';

/** Сколько агентов владельца просматривается (больше у одного владельца не бывает на тарифах). */
export const INBOX_MAX_BOTS = 20;
/** Разговоров на агента для «ждёт вашего ответа»: свежие — первыми. */
export const INBOX_CONVERSATIONS = 100;
/** Заявки «ждёт звонка» — за последние 7 дней. */
export const INBOX_LEAD_DAYS = 7;
/** Письма — за последние 7 дней, не больше 50 за раз. */
export const INBOX_MAIL_DAYS = 7;
export const INBOX_MAIL_LIMIT = 50;
/** Письмо целиком может быть длинным: остальное — в почте владельца. */
export const INBOX_MAIL_CHARS = 2_000;
/** Текст клиента в карточке — первые 300 символов (как в уведомлении о черновике). */
export const INBOX_TEXT_CHARS = 300;
/** Карточек в ответе. */
export const INBOX_LIMIT = 100;

export type InboxChannel = 'web' | 'telegram' | 'whatsapp';

interface InboxBase {
  solutionId: string;
  solutionName: string;
  /** Для сортировки и показа: срок решения или время события. */
  at: string;
}

export type InboxItem =
  | (InboxBase & {
      kind: 'draft';
      id: string;
      conversationId: string;
      channel: InboxChannel;
      /** Вопрос клиента, на который отвечает черновик. */
      question: string;
      /** Что предлагает агент. */
      proposal: string;
      offerContact: boolean;
      decideUntil: string;
    })
  | (InboxBase & {
      kind: 'booking';
      id: string;
      conversationId: string | null;
      channel: BookingChannel;
      change: 'create' | 'reschedule' | 'cancel';
      customerName: string;
      serviceName: string;
      startsAt: string;
      endsAt: string;
      decideUntil: string;
      /** Система бизнеса не ответила: владелец смотрит, есть ли там запись. */
      external?: boolean;
    })
  | (InboxBase & {
      kind: 'followup';
      id: string;
      conversationId: string;
      channel: InboxChannel;
      step: 1 | 2 | 3;
      /** Кто отправляет: бот по кнопке или сам владелец в своём чате. */
      delivery: 'bot' | 'owner';
      /** Последнее сообщение клиента. */
      question: string;
      proposal: string;
      /** Чат с клиентом в Telegram (открывается, если клиент не скрыл профиль). */
      chatUrl: string | null;
      decideUntil: string;
    })
  | (InboxBase & {
      kind: 'reply';
      conversationId: string;
      channel: InboxChannel;
      /** Последнее сообщение клиента. */
      lastMessage: string;
      lastAt: string;
      /** Когда разговор сам вернётся агенту, если владелец не ответит. */
      until: string;
    })
  | (InboxBase & {
      kind: 'lead';
      id: string;
      conversationId: string | null;
      name: string;
      contact: string;
      question: string;
      createdAt: string;
    })
  | {
      kind: 'mail';
      id: string;
      at: string;
      /** Ящик владельца, куда пришло письмо. */
      account: string;
      fromName: string | null;
      fromAddress: string;
      /** Куда отвечать: может отличаться от отправителя. `null` — некуда (`no-reply@…`). */
      replyTo: string | null;
      subject: string | null;
      /** `false` — Ketner письмо не разобрал. */
      sorted: boolean;
      summary: string | null;
      text: string | null;
      /** Готовый ответ; `null` — Ketner не взялся его писать. */
      proposal: string | null;
    };

export interface InboxView {
  items: InboxItem[];
  counts: Record<InboxItem['kind'], number>;
  /** Карточек больше, чем отдано (`INBOX_LIMIT`), или агентов больше `INBOX_MAX_BOTS`. */
  truncated: boolean;
}

export interface InboxDeps {
  store: Pick<
    BuilderStore,
    | 'listSolutions'
    | 'listPendingDrafts'
    | 'getConversation'
    | 'listBotMessages'
    | 'listConversations'
    | 'listLeads'
  >;
  /** Записи клиентов; `null` — агент-работник не настроен. */
  bookings: Pick<BookingStore, 'listForOwner'> | null;
  /** Напоминания замолчавшим клиентам; `null` — выключены. */
  followups: Pick<FollowupStore, 'listReady'> | null;
  /** Письма; `null` — почта владельцу не открыта. */
  mail: Pick<MailStore, 'waiting'> | null;
  now: Date;
}

const clip = (text: string, max = INBOX_TEXT_CHARS) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** Ждёт ответа на запрос владельца: срок решения ещё не прошёл. */
function bookingPending(
  booking: Booking,
  now: number,
): booking is Booking & {
  pendingChange: NonNullable<Booking['pendingChange']>;
  decisionUntil: string;
} {
  return (
    booking.pendingChange !== null &&
    booking.decisionUntil !== null &&
    Date.parse(booking.decisionUntil) > now
  );
}

/** Сверху — со сроком (ближайший первым), затем «ждёт ответа» и заявки (новые первыми). */
function order(a: InboxItem, b: InboxItem): number {
  const deadline = (item: InboxItem) =>
    item.kind === 'draft' || item.kind === 'booking' || item.kind === 'followup';
  if (deadline(a) !== deadline(b)) return deadline(a) ? -1 : 1;
  if (deadline(a)) return Date.parse(a.at) - Date.parse(b.at);
  return Date.parse(b.at) - Date.parse(a.at);
}

export async function buildInbox(ownerId: string, deps: InboxDeps): Promise<InboxView> {
  const now = deps.now.getTime();
  const allBots = (await deps.store.listSolutions(ownerId)).filter(
    (solution): solution is Solution => solution.type === 'customer_bot' && Boolean(solution.bot),
  );
  const bots = allBots.slice(0, INBOX_MAX_BOTS);
  const leadsSince = now - INBOX_LEAD_DAYS * 86_400_000;
  const items: InboxItem[] = [];
  const ready = bots.some(followupsOn)
    ? ((await deps.followups?.listReady(ownerId, INBOX_LIMIT)) ?? [])
    : [];

  for (const bot of bots) {
    const base = { solutionId: bot.id, solutionName: bot.name };
    const conversations = await deps.store.listConversations(ownerId, bot.id, INBOX_CONVERSATIONS);
    const byId = new Map(conversations.map((item) => [item.id, item]));
    const conversationOf = async (id: string): Promise<BotConversation | null> =>
      byId.get(id) ?? (await deps.store.getConversation(bot.id, id));
    const messagesOf = new Map<string, Promise<BotMessage[]>>();
    const messages = (conversationId: string) => {
      let found = messagesOf.get(conversationId);
      if (!found) {
        found = deps.store.listBotMessages(ownerId, bot.id, conversationId);
        messagesOf.set(conversationId, found);
      }
      return found;
    };

    for (const draft of await deps.store.listPendingDrafts(ownerId, bot.id)) {
      if (Date.parse(draft.decideUntil) <= now) continue;
      const conversation = await conversationOf(draft.conversationId);
      const question = (await messages(draft.conversationId)).find(
        (message) => message.id === draft.questionMessageId,
      );
      items.push({
        ...base,
        kind: 'draft',
        id: draft.id,
        conversationId: draft.conversationId,
        channel: conversation ? conversationChannel(conversation) : 'web',
        question: clip(question?.content ?? ''),
        proposal: draft.content,
        offerContact: draft.offerContact,
        decideUntil: draft.decideUntil,
        at: draft.decideUntil,
      });
    }

    for (const conversation of conversations) {
      if (!humanReplying(conversation, deps.now)) continue;
      const history = await messages(conversation.id);
      const last = history[history.length - 1];
      if (!last || last.role !== 'user') continue;
      items.push({
        ...base,
        kind: 'reply',
        conversationId: conversation.id,
        channel: conversationChannel(conversation),
        lastMessage: clip(last.content),
        lastAt: last.createdAt,
        until: takeoverUntil(conversation) ?? last.createdAt,
        at: last.createdAt,
      });
    }

    for (const followup of followupsOn(bot) ? ready : []) {
      if (followup.solutionId !== bot.id || !followup.content) continue;
      const conversation = await conversationOf(followup.conversationId);
      if (!conversation) continue;
      const question = (await messages(followup.conversationId)).find(
        (message) => message.id === followup.anchorMessageId,
      );
      const until = followupDeadline(followup, question?.createdAt ?? null);
      if (until <= now) continue;
      const chatId = /^tgb:(\d+)$/.exec(conversation.visitorId)?.[1];
      const decideUntil = new Date(until).toISOString();
      items.push({
        ...base,
        kind: 'followup',
        id: followup.id,
        conversationId: followup.conversationId,
        channel: conversationChannel(conversation),
        step: followup.step,
        delivery: followup.delivery,
        question: clip(question?.content ?? ''),
        proposal: followup.content,
        chatUrl: chatId ? `tg://user?id=${chatId}` : null,
        decideUntil,
        at: decideUntil,
      });
    }

    if (deps.bookings) {
      for (const booking of await deps.bookings.listForOwner(ownerId, bot.id, now, 200)) {
        if (!bookingPending(booking, now)) continue;
        items.push({
          ...base,
          kind: 'booking',
          id: booking.id,
          conversationId: booking.conversationId,
          channel: booking.channel,
          change: booking.pendingChange,
          customerName: booking.customerName,
          serviceName: booking.serviceName,
          startsAt: booking.startsAt,
          endsAt: booking.endsAt,
          decideUntil: booking.decisionUntil,
          ...(booking.external ? { external: true } : {}),
          at: booking.decisionUntil,
        });
      }
    }

    for (const lead of await deps.store.listLeads(ownerId, bot.id, 200)) {
      if (lead.status !== 'new' || Date.parse(lead.createdAt) < leadsSince) continue;
      items.push({
        ...base,
        kind: 'lead',
        id: lead.id,
        conversationId: lead.conversationId,
        name: lead.name,
        contact: lead.contact,
        question: clip(lead.question),
        createdAt: lead.createdAt,
        at: lead.createdAt,
      });
    }
  }

  const mailSince = new Date(now - INBOX_MAIL_DAYS * 86_400_000).toISOString();
  // На одно больше предела: видно, что показано не всё.
  const letters = (await deps.mail?.waiting(ownerId, mailSince, INBOX_MAIL_LIMIT + 1)) ?? [];
  for (const letter of letters.slice(0, INBOX_MAIL_LIMIT)) {
    const replyTo = letter.replyTo ?? letter.fromAddress;
    items.push({
      kind: 'mail',
      id: letter.id,
      at: letter.receivedAt,
      account: letter.account,
      fromName: letter.fromName,
      fromAddress: letter.fromAddress,
      replyTo: isRobot(replyTo) ? null : replyTo,
      subject: letter.subject,
      sorted: letter.sorted,
      summary: letter.summary,
      text: letter.text === null ? null : clip(letter.text, INBOX_MAIL_CHARS),
      proposal: letter.draft,
    });
  }

  items.sort(order);
  const counts = { draft: 0, booking: 0, followup: 0, reply: 0, lead: 0, mail: 0 };
  for (const item of items) counts[item.kind] += 1;
  return {
    items: items.slice(0, INBOX_LIMIT),
    counts,
    truncated:
      items.length > INBOX_LIMIT ||
      allBots.length > INBOX_MAX_BOTS ||
      letters.length > INBOX_MAIL_LIMIT,
  };
}
