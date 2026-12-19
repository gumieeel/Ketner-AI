/**
 * «Ответить самому» (docs/OWNER_TAKEOVER.md): владелец ведёт разговор сам, агент молчит.
 * Здесь — срок, каналы и тексты; переходы состояния — в BotService и хранилище.
 */

import { createHash } from 'node:crypto';
import type { Language } from '../types.js';
import { escapeHtml } from './lead-notify.js';
import type { BotConversation, BotMessage } from './types.js';

/** Без действий владельца разговор сам возвращается агенту (раздел 2). */
export const TAKEOVER_IDLE_MS = 30 * 60_000;
/** Уведомление владельцу «клиент написал» — не чаще раза на разговор (раздел 6). */
export const TAKEOVER_ALERT_MS = 5 * 60_000;
/** Сколько символов вопроса клиента в уведомлении владельцу. */
export const TAKEOVER_ALERT_CHARS = 200;

/** Канал разговора по id посетителя: `tg:` — Telegram, `wa:` — WhatsApp, иначе страница бота. */
export type TakeoverChannel = 'web' | 'telegram' | 'whatsapp';

export function conversationChannel(conversation: Pick<BotConversation, 'visitorId'>) {
  if (conversation.visitorId.startsWith('tg:')) return 'telegram' as const;
  // Личный чат владельца в Telegram Business (docs/PRODUCT_V2.md, 1.3) — тоже Telegram.
  if (isBusinessChat(conversation)) return 'telegram' as const;
  if (conversation.visitorId.startsWith('wa:')) return 'whatsapp' as const;
  return 'web' as const;
}

/**
 * Разговор из личного чата владельца (Telegram Business, `tgb:<chat_id>`): ответы — только через
 * «Черновик», уведомлений и автоматических фраз клиенту нет (docs/PRODUCT_V2.md, 1.6).
 */
export function isBusinessChat(conversation: Pick<BotConversation, 'visitorId'>): boolean {
  return conversation.visitorId.startsWith('tgb:');
}

/** Когда разговор сам вернётся агенту; `null` — разговор у агента. */
export function takeoverUntil(conversation: Pick<BotConversation, 'takeover'>): string | null {
  const takeover = conversation.takeover;
  if (!takeover) return null;
  return new Date(Date.parse(takeover.activeAt) + TAKEOVER_IDLE_MS).toISOString();
}

/** Разговор сейчас у владельца: колонки заполнены и срок не истёк. */
export function humanReplying(conversation: Pick<BotConversation, 'takeover'>, now: Date): boolean {
  const until = takeoverUntil(conversation);
  return until !== null && now.getTime() < Date.parse(until);
}

/** Граница «истёк»: активность раньше неё — разговор уже не у владельца. */
export function staleBefore(now: Date): string {
  return new Date(now.getTime() - TAKEOVER_IDLE_MS).toISOString();
}

/** Состояние для кабинета: с какого момента и когда вернётся; `null` — у агента. */
export function takeoverView(conversation: Pick<BotConversation, 'takeover'>, now: Date) {
  if (!conversation.takeover || !humanReplying(conversation, now)) return null;
  return { since: conversation.takeover.since, until: takeoverUntil(conversation)! };
}

const text = (language: Language, ru: string, en: string) => (language === 'en' ? en : ru);

/** Уведомления клиенту (раздел 5). */
export function takeoverNotice(
  kind: 'takeover' | 'released',
  name: string,
  language: Language,
): string {
  return kind === 'takeover'
    ? text(
        language,
        `К разговору подключился сотрудник «${name}». Дальше вам отвечает человек.`,
        `A member of the ${name} team has joined. A person is replying to you now.`,
      )
    : text(
        language,
        `Дальше снова отвечает ИИ-помощник «${name}».`,
        `The ${name} AI assistant is answering again.`,
      );
}

/** Начало уведомления владельцу: по нему бот узнаёт ответ владельца на уведомление. */
export const TAKEOVER_ALERT_START = 'Клиент написал в разговоре, который вы ведёте сами';
/** Начало вопроса «Ответить клиенту» (`force_reply`). */
export const TAKEOVER_PROMPT_START = '✍️ Ответ клиенту';
/** Ответ владельца из Telegram — тот же предел, что в кабинете (ownerReplyBodySchema). */
export const TAKEOVER_REPLY_CHARS = 1000;

/**
 * Уведомление владельцу в Telegram (бот Ketner): клиент написал, пока разговор у владельца.
 * Бот Ketner шлёт с parse_mode HTML, поэтому текст клиента, имя бота и ссылка экранированы
 * (как в leadTelegramText): иначе клиент вставит владельцу свою ссылку, а любой `<` заставит
 * Telegram отклонить сообщение. Обрезка — до экранирования, чтобы не разрезать `&#60;`.
 *
 * Ссылка на разговор — последней строкой: по ней ответ владельца на это сообщение находит разговор
 * (`takeoverLinkOf`), без отдельной таблицы и после перезапуска сервера.
 */
export function takeoverAlertText(name: string, question: string, link: string): string {
  const short =
    question.length > TAKEOVER_ALERT_CHARS
      ? `${question.slice(0, TAKEOVER_ALERT_CHARS)}…`
      : question;
  return [
    `${TAKEOVER_ALERT_START} («${escapeHtml(name)}»):`,
    `«${escapeHtml(short)}»`,
    '',
    'Ответьте на это сообщение — ответ уйдёт клиенту.',
    `Разговор: ${escapeHtml(link)}`,
  ].join('\n');
}

/** Вопрос «Ответить клиенту» с `force_reply` (HTML, имя экранировано); ссылка — как в уведомлении. */
export function takeoverPromptText(name: string, link: string): string {
  return [
    `${TAKEOVER_PROMPT_START} («${escapeHtml(name)}»): напишите его ответом на это сообщение (до ${TAKEOVER_REPLY_CHARS} символов).`,
    `Разговор: ${escapeHtml(link)}`,
  ].join('\n');
}

/** Ссылка на разговор в «Диалогах» кабинета (уведомления, черновики, письма). */
export function conversationLink(site: string, solutionId: string, conversationId: string): string {
  return `${site}/solutions/${solutionId}?conversation=${encodeURIComponent(conversationId)}#conversations`;
}

const LINK_ID = '[A-Za-z0-9_-]{1,64}';
const TAKEOVER_LINK = new RegExp(
  `/solutions/(${LINK_ID})\\?conversation=(${LINK_ID})(?:#conversations)?\\s*$`,
);

/**
 * Разговор из текста сообщения бота Ketner (уведомление или вопрос «Ответить клиенту»): только
 * эти два вида сообщений и только ссылка последней строкой. Владелец ли это разговора, проверяет
 * сервис (takeoverTarget) — текст лишь указывает, о каком разговоре речь.
 */
export function takeoverLinkOf(
  text: string | undefined,
): { solutionId: string; conversationId: string } | null {
  if (!text) return null;
  if (!text.startsWith(TAKEOVER_ALERT_START) && !text.startsWith(TAKEOVER_PROMPT_START)) {
    return null;
  }
  const found = TAKEOVER_LINK.exec(text);
  return found ? { solutionId: found[1]!, conversationId: found[2]! } : null;
}

/**
 * `clientMessageId` ответа из Telegram: один и тот же для повторной доставки того же сообщения
 * (Telegram повторяет вебхук) — второй раз клиенту не уйдёт. Вид — UUID, как у кабинета.
 */
export function telegramReplyId(chatId: number | string, messageId: number): string {
  const hex = createHash('sha256').update(`tg-reply:${chatId}:${messageId}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/** Итог доставки ответа владельца — для сообщения бота Ketner. */
export function deliveryNote(delivery: string | undefined): string {
  switch (delivery) {
    case 'sent':
    case 'in_chat':
      return '✅ Отправлено клиенту.';
    case 'blocked':
      return 'Сохранено в разговоре, но не доставлено: клиент заблокировал бота.';
    case 'no_channel':
      return 'Сохранено в разговоре, но не доставлено: канал клиента отключён.';
    case 'outside_window':
      return 'Сохранено в разговоре, но не доставлено: в WhatsApp можно ответить только в течение 24 часов после последнего сообщения клиента. Ответите, когда клиент напишет снова.';
    case 'stopped':
      return 'Сохранено в разговоре, но не доставлено: клиент отписался в WhatsApp («стоп»).';
    default:
      return 'Сохранено в разговоре, но доставить клиенту не получилось. Проверьте канал в кабинете.';
  }
}

/**
 * История для модели после возврата (раздел 3): уведомления не идут, ответы владельца — с пометкой,
 * чтобы модель не принимала их за свои слова.
 */
export function modelTurn(
  message: Pick<BotMessage, 'role' | 'content' | 'author'>,
  language: Language,
): { role: 'user' | 'assistant'; content: string } | null {
  if (message.author === 'notice') return null;
  if (message.author === 'owner') {
    return {
      role: 'assistant',
      content: `${text(language, '[Ответил сотрудник]', '[A staff member replied]')} ${message.content}`,
    };
  }
  return { role: message.role, content: message.content };
}
