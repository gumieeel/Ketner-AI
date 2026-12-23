/**
 * Напоминание замолчавшему клиенту — владельцу в боте Ketner (docs/PRODUCT_V2.md, 1.4, шаг 1e-2b):
 * текст уведомления, кнопки и ответы на нажатия.
 *
 * - шаг бота в режиме «Черновик»: «Отправить» (уходит от имени владельца) и «Не напоминать»;
 * - шаг владельца: текст копируется нажатием, владелец отправляет его сам; «Я отправил» и
 *   «Не напоминать».
 *
 * В `callback_data` — только действие и id напоминания (31 байт из 64); чьё оно, проверяет
 * `BusinessFollowups`. Текст клиента и название агента экранированы.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import type { FollowupDecision } from './business-followups.js';
import type { FollowupDeliveryKind } from './followup-store.js';

/** Префикс кнопок напоминания. */
export const FOLLOWUP_CALLBACK = 'fu:';
export const FOLLOWUP_CALLBACK_DATA = /^fu:([sox]):(fu[0-9a-v]{24})$/;
/** `s` — отправить, `o` — владелец отправил сам, `x` — не напоминать. */
export type FollowupAction = 's' | 'o' | 'x';

const QUESTION_CHARS = 300;

const cut = (value: string, limit: number) =>
  value.length > limit ? `${value.slice(0, limit)}…` : value;

export interface FollowupNotice {
  id: string;
  delivery: FollowupDeliveryKind;
  html: string;
  solutionId: string;
  conversationId: string;
}

export function followupOwnerText(input: {
  agentName: string;
  delivery: FollowupDeliveryKind;
  /** Чат клиента: ссылка работает, если клиент не скрыл профиль, иначе — просто слово. */
  chatId: number;
  question: string;
  content: string;
  /** Шаг бота: до какого времени можно отправить (уже по времени бизнеса). */
  until?: string;
}): string {
  const lines = [
    `🔔 <b>Клиент замолчал — «${escapeHtml(cut(input.agentName, 100))}»</b>`,
    `<a href="tg://user?id=${input.chatId}">Клиент</a>: «${escapeHtml(cut(input.question, QUESTION_CHARS))}»`,
    `Напоминание:\n<code>${escapeHtml(input.content)}</code>`,
    input.delivery === 'bot'
      ? `Без вас не отправим.${input.until ? ` Отправить можно до ${input.until}.` : ''}`
      : 'Отправьте его сами: нажмите на текст, чтобы скопировать, и вставьте в чат с клиентом.',
  ];
  return lines.join('\n\n');
}

export function followupButtons(
  id: string,
  delivery: FollowupDeliveryKind,
): Array<{ text: string; callback_data: string }> {
  return [
    delivery === 'bot'
      ? { text: '✅ Отправить', callback_data: `fu:s:${id}` }
      : { text: '✅ Я отправил', callback_data: `fu:o:${id}` },
    { text: '🔕 Не напоминать', callback_data: `fu:x:${id}` },
  ];
}

/** Ответ на нажатие. `closed` — решать больше нечего: кнопки снимаются. */
export function followupAnswer(
  action: FollowupAction,
  decision: FollowupDecision,
): { ok: boolean; message: string; closed: boolean } {
  if (decision.ok) {
    const message = {
      s: '✅ Отправлено клиенту',
      o: '✅ Отмечено: вы отправили сами',
      x: '🔕 Больше не напоминаем в этом разговоре',
    }[action];
    return { ok: true, message, closed: true };
  }
  if (decision.code === 'not_found') {
    return { ok: false, message: 'Напоминание не найдено', closed: false };
  }
  return { ok: false, message: refusal(decision), closed: true };
}

function refusal(decision: Exclude<FollowupDecision, { ok: true }>): string {
  if (decision.code === 'decided') {
    switch (decision.status) {
      case 'cancelled':
        return 'Клиент уже написал — напоминание не нужно';
      case 'sent':
        return 'Уже отправлено';
      case 'owner_sent':
        return 'Уже отмечено: вы отправили сами';
      case 'failed':
        return 'Telegram не подтвердил отправку — проверьте чат с клиентом';
      default:
        return 'Напоминание уже снято';
    }
  }
  switch (decision.reason) {
    case 'error':
      return 'Telegram не подтвердил отправку — проверьте чат с клиентом';
    case 'window_closed':
      return 'Не отправлено: прошло 24 часа после сообщения клиента. Напишите ему сами';
    case 'opt_out':
      return 'Не отправлено: клиент просил не писать';
    case 'taken_over':
    case 'handed_over':
      return 'Не отправлено: вы уже ведёте этот разговор сами';
    case 'booked':
      return 'Не отправлено: клиент уже записался';
    case 'closed':
      return 'Не отправлено: разговор закрыт или чат исключён';
    default:
      return 'Не отправлено: напоминания или подключение Telegram выключены';
  }
}
