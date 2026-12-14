/**
 * «Ответить самому» (docs/OWNER_TAKEOVER.md): владелец ведёт разговор сам, агент молчит.
 * Здесь — срок, каналы и тексты; переходы состояния — в BotService и хранилище.
 */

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
  if (conversation.visitorId.startsWith('wa:')) return 'whatsapp' as const;
  return 'web' as const;
}

/** WhatsApp — следующим шагом после пилота (раздел 8). */
export function takeoverSupported(conversation: Pick<BotConversation, 'visitorId'>): boolean {
  return conversationChannel(conversation) !== 'whatsapp';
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

/**
 * Уведомление владельцу в Telegram (бот Ketner): клиент написал, пока разговор у владельца.
 * Бот Ketner шлёт с parse_mode HTML, поэтому текст клиента, имя бота и ссылка экранированы
 * (как в leadTelegramText): иначе клиент вставит владельцу свою ссылку, а любой `<` заставит
 * Telegram отклонить сообщение. Обрезка — до экранирования, чтобы не разрезать `&#60;`.
 */
export function takeoverAlertText(name: string, question: string, link: string): string {
  const short =
    question.length > TAKEOVER_ALERT_CHARS
      ? `${question.slice(0, TAKEOVER_ALERT_CHARS)}…`
      : question;
  return [
    `Клиент написал в разговоре, который вы ведёте сами («${escapeHtml(name)}»):`,
    `«${escapeHtml(short)}»`,
    '',
    `Ответить: ${escapeHtml(link)}`,
  ].join('\n');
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
