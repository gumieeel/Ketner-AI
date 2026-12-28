/** Валюта в словах (docs/SKILLS_V4.md, 3.1). Число валюты не знает: нужна та, что названа рядом. */

export const CURRENCIES = ['KZT', 'RUB', 'USD', 'EUR', 'KGS', 'UZS', 'BYN', 'UAH'] as const;
export type Currency = (typeof CURRENCIES)[number];
export const DEFAULT_CURRENCY: Currency = 'KZT';

/** «450 000 ₸»: в сообщениях бота. */
export const moneyText = (amount: number, currency: string) =>
  new Intl.NumberFormat('ru-RU', {
    style: 'currency',
    currency,
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(amount);

const end = '(?!\\p{L})';
const WORDS: ReadonlyArray<readonly [Currency, RegExp]> = [
  ['KZT', new RegExp(`₸|(?<!\\p{L})(тг|тенге|теңге|tenge|kzt)${end}`, 'iu')],
  ['BYN', new RegExp(`(?<!\\p{L})(byn|бел\\p{L}*\\.?\\s?руб\\p{L}*)${end}`, 'iu')],
  ['RUB', new RegExp(`₽|(?<!\\p{L})(руб\\p{L}*|rub)${end}|\\d\\s?р(?![\\p{L}])`, 'iu')],
  ['USD', new RegExp(`\\$|(?<!\\p{L})(долл\\p{L}*|usd|dollars?|бакс\\p{L}*)${end}`, 'iu')],
  ['EUR', new RegExp(`€|(?<!\\p{L})(евро|eur|euros?)${end}`, 'iu')],
  ['UZS', new RegExp(`(?<!\\p{L})(сум|сумов|uzs)${end}`, 'iu')],
  ['KGS', new RegExp(`(?<!\\p{L})(сом|сомов|kgs)${end}`, 'iu')],
  ['UAH', new RegExp(`₴|(?<!\\p{L})(грн|гривен\\p{L}*|uah)${end}`, 'iu')],
];

/** Названная валюта; ни одной или разные — `null`. */
export function currencyIn(text: string): Currency | null {
  const found = WORDS.filter(([, words]) => words.test(text)).map(([code]) => code);
  // «Белорусских рублей» — это и «рублей».
  const named = found.includes('BYN') ? found.filter((code) => code !== 'RUB') : found;
  return named.length === 1 ? named[0]! : null;
}
