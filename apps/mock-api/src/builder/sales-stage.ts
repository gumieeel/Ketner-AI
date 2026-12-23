/**
 * Этап продажи в личном чате владельца (docs/PRODUCT_V2.md, 1.4; столбцы `sales_stage` и
 * `followups_opt_out_at`, миграция 0027). Этап ставит код по событиям, а не модель:
 *
 * - `qualify` — агент ответил клиенту: выясняем задачу;
 * - `price` — в ушедшем ответе названа цена (сумма с валютой);
 * - `booked` — запись создана (подтверждена или ждёт владельца);
 * - `handed_over` — ответ передал вопрос человеку, владелец написал сам или нажал «Ответить самому»;
 * - `closed` — клиент попросил не писать.
 *
 * Переходы — `SALES_FROM`: из какого этапа событие его меняет; хранилище проверяет это той же
 * командой, что пишет этап. Запись не теряется: после `booked` ни цена, ни ответ владельца этап не
 * меняют. Закрытый разговор открывает только новое сообщение клиента. Просьба не писать остаётся
 * навсегда: отвечать агент может, напоминать — нет.
 */

import { handsOverInText } from './contact-policy.js';

export const SALES_STAGES = ['qualify', 'price', 'booked', 'handed_over', 'closed'] as const;
export type SalesStage = (typeof SALES_STAGES)[number];

/** Из каких этапов событие переводит в этот; `null` — этапа ещё не было. */
export const SALES_FROM: Record<SalesStage, ReadonlyArray<SalesStage | null>> = {
  qualify: [null, 'handed_over'],
  price: [null, 'qualify', 'handed_over'],
  booked: [null, 'qualify', 'price', 'handed_over', 'closed'],
  handed_over: [null, 'qualify', 'price'],
  closed: [null, 'qualify', 'price', 'handed_over'],
};

const PRICE =
  /(\d[\d\s.,]*(тыс(яч\p{L}*|\.)?\s*)?(₸|₽|₴|\$|€|(тг|тенге|теңге|руб\p{L}*|р|сом\p{L}*|грн|долл\p{L}*|евро|kzt|rub|usd|eur|tenge|dollars?|euros?)(?!\p{L})))|([$€₸₽₴]\s?\d)/iu;

/** В тексте названа цена: число с валютой. */
export function namesPrice(text: string): boolean {
  return PRICE.test(text);
}

/** Этап после ответа, который ушёл клиенту. Передача человеку важнее цены в том же ответе. */
export function stageOfReply(text: string, offerContact: boolean): SalesStage {
  if (offerContact || handsOverInText(text)) return 'handed_over';
  return namesPrice(text) ? 'price' : 'qualify';
}

/** Просьба целиком из одного слова: «стоп, а сколько стоит?» — не она. */
const OPT_OUT_WHOLE = /^(стоп|stop|отписка|тоқта|керек емес|unsubscribe)$/iu;
const OPT_OUT_PHRASE = new RegExp(
  [
    'не\\s+(надо\\s+|нужно\\s+)?(мне\\s+)?(больше\\s+)?(мне\\s+)?(пиш(и|ите)|писать|беспоко(й|йте|ить))',
    '(хватит|прекратите|перестаньте)\\s+(мне\\s+)?писать',
    'не\\s?актуально',
    'не\\s?интересно',
    'отписаться|отпишите',
    'жазба(ңыз|ңыздар)?',
    "(don['’]?t|do\\s+not|stop)\\s+(writ(e|ing)|messag(e|ing)|text(ing)?|contact(ing)?|bother(ing)?)",
    '(not|no\\s+longer)\\s+(interested|relevant)',
    'leave\\s+me\\s+alone',
  ]
    .map((part) => `(?<!\\p{L})(${part})(?!\\p{L})`)
    .join('|'),
  'iu',
);
/** «Почему вы мне не пишите?» — клиент, наоборот, ждёт ответа. */
const COMPLAINT = /(?<!\p{L})(почему|зачем|чего|why)(?!\p{L})/iu;

/**
 * Клиент просит не писать («не пишите», «не актуально», «стоп»). Ошибка в эту сторону дешёвая — не
 * уйдёт напоминание, — поэтому правило скорее широкое.
 */
export function asksNotToWrite(text: string): boolean {
  if (OPT_OUT_WHOLE.test(text.replace(/[\s.!,)(]+/gu, ' ').trim())) return true;
  return text
    .split(/(?<=[.!?\n])\s*/u)
    .some((sentence) => OPT_OUT_PHRASE.test(sentence) && !COMPLAINT.test(sentence));
}
