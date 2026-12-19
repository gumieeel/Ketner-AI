/**
 * «Входящие», шаг 3a (docs/PRODUCT_V2.md, раздел 3): одна лента того, что ждёт владельца, из уже
 * существующих источников — новой таблицы нет.
 *
 * - `draft` — агент предлагает ответ («Черновик», `bot_reply_drafts` в `pending`);
 * - `booking` — запись, перенос или отмена ждут решения (`agent_bookings`, `pending_change`);
 * - `reply` — владелец ведёт разговор сам («Ответить самому»), а последним написал клиент;
 * - `lead` — клиент оставил контакт и ждёт звонка (`bot_leads` в `new`, последние 7 дней).
 *
 * Действия — существующие адреса кабинета (черновики, записи, «Ответить самому», заявки). Лента
 * только владельца: каждая выборка — по `ownerId` из сессии. Всё, что написал клиент, отдаётся как
 * есть — простой текст; кабинет показывает его текстом, без HTML.
 */

import type { BookingStore, Booking } from './worker/store.js';
import type { BuilderStore } from './store.js';
import type { BotConversation, BotMessage, Solution } from './types.js';
import { conversationChannel, humanReplying, takeoverUntil } from './owner-takeover.js';

/** Сколько агентов владельца просматривается (больше у одного владельца не бывает на тарифах). */
export const INBOX_MAX_BOTS = 20;
/** Разговоров на агента для «ждёт вашего ответа»: свежие — первыми. */
export const INBOX_CONVERSATIONS = 100;
/** Заявки «ждёт звонка» — за последние 7 дней. */
export const INBOX_LEAD_DAYS = 7;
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
      channel: InboxChannel;
      change: 'create' | 'reschedule' | 'cancel';
      customerName: string;
      serviceName: string;
      startsAt: string;
      endsAt: string;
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
    });

export interface InboxView {
  items: InboxItem[];
  counts: { draft: number; booking: number; reply: number; lead: number };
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
  now: Date;
}

const clip = (text: string) =>
  text.length > INBOX_TEXT_CHARS ? `${text.slice(0, INBOX_TEXT_CHARS - 1)}…` : text;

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
  const deadline = (item: InboxItem) => item.kind === 'draft' || item.kind === 'booking';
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

  items.sort(order);
  const counts = { draft: 0, booking: 0, reply: 0, lead: 0 };
  for (const item of items) counts[item.kind] += 1;
  return {
    items: items.slice(0, INBOX_LIMIT),
    counts,
    truncated: items.length > INBOX_LIMIT || allBots.length > INBOX_MAX_BOTS,
  };
}
