/**
 * Отмена записи — только после отдельного «да» клиента. Отмену не вернуть, а на слово модели, что
 * клиент согласен, полагаться нельзя: на внутренней проверке она отменила запись в ответ на «да, всё
 * верно». Первый вызов инструмента задаёт вопрос, отменяет второй — уже в другом ответе и если клиент
 * не сказал «нет».
 */
import type { ToolOutcome } from '../../agent-core/types.js';

/** Сколько ждём «да» на вопрос об отмене. */
const ASKED_MS = 60 * 60_000;

export const CANCEL_DESCRIPTION =
  "Cancel one of the customer's own bookings (id from my_bookings). Call it only when the customer asks to cancel. The first call cancels nothing and returns the question to ask; after the customer answers yes, call it again.";

/** Вопросы «точно отменить?»: id записи → когда. Живёт дольше одного ответа; перезапуск — спросим снова. */
export type CancelQuestions = Map<string, number>;

const word = (words: string) => new RegExp(`(?<!\\p{L})(?:${words})(?!\\p{L})`, 'u');
/** «Оставьте запись как есть»: сильнее любых слов об отмене. */
const KEEP = word(
  'не (?:надо|нужно|стоит|отмен\\p{L}*|удал\\p{L}*)|оставь(?:те)?|остав(?:ить|ляем|ляйте)|в силе|(?<!не )(?:приду|прид[её]м|буду)|жоқ|ні|(?:don.?t|do not|not) cancel|keep|leave it|never ?mind',
);
const CANCEL = word(
  'отмен\\p{L}*|удал\\p{L}*|уберите|не (?:приду|прид[её]м|смогу|сможем)|cancel\\p{L}*|remove',
);
/** Сообщение только из этих слов — ответ на что-то другое, а не просьба отменить. */
const AGREE =
  /^(?:да|ага|угу|ок|окей|хорошо|спасибо|благодарю|верно|вс[её]|так|правильно|подтверждаю|конечно|отлично|супер|ладно|понятно|пожалуйста|большое|yes|yep|ok|okay|sure|thanks?|you|correct|right|great|fine|confirm|please|иә|рахмет|дякую)$/u;
const NO = word('нет|неа|no|nope');

/**
 * Клиент в последнем сообщении против отмены или только спрашивает о ней («а если отменю, будет
 * штраф?»). На проверке модель отменила запись после «ой, нет, не надо, приду».
 */
export function keepsBooking(message: string): boolean {
  const text = message.toLowerCase().replace(/\s+/g, ' ');
  const stated = text.replace(/[^.!?]*\?/g, ' ').trim();
  if (!stated) return true;
  return KEEP.test(stated) || (NO.test(stated) && !CANCEL.test(stated));
}

/** «Да, всё верно, спасибо»: об отмене ни слова. */
export function onlyAgrees(message: string): boolean {
  const words = message.toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.every((item) => AGREE.test(item));
}

/** Проверка одного ответа бота; `message` — сообщение клиента, на которое он отвечает. */
export function cancelGuard(asked: CancelQuestions, now: () => number, message: string) {
  const askedNow = new Set<string>();
  /**
   * null — можно отменять: об этой записи спросили в одном из прежних ответов, и клиент не против.
   * Иначе — ответ модели; `visit` — услуга и время.
   */
  return (id: string, visit: string): ToolOutcome | null => {
    const at = asked.get(id);
    const waiting = at !== undefined && now() - at <= ASKED_MS;
    if (waiting && !askedNow.has(id)) {
      asked.delete(id);
      if (!keepsBooking(message)) return null;
      return {
        content: `NOT cancelled: the customer did not agree to cancel. The booking stands: ${visit}. Tell the customer so, or answer their question.`,
        meta: { result: 'kept', bookingId: id },
      };
    }
    if (!waiting && onlyAgrees(message)) {
      return {
        content: `NOT cancelled: the customer did not ask to cancel. The booking stands: ${visit}. Tell the customer so. If they do want to cancel, they should say it in their own words.`,
        meta: { result: 'not_requested', bookingId: id },
      };
    }
    if (asked.size > 5_000) asked.clear();
    asked.set(id, now());
    askedNow.add(id);
    return {
      content: `NOT cancelled yet. If the customer asked to cancel, ask them to confirm: ${visit}. When they answer yes, call cancel again. If they did not ask to cancel, the booking stands.`,
      meta: { result: 'confirm_first', bookingId: id },
    };
  };
}
