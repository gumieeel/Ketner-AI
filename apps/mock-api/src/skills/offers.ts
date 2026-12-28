/**
 * КП — чистая часть (docs/SKILLS_V4.md, 4.2): позиции, суммы, прайс, текст документа. Модель только
 * выбирает позиции и пишет вступление; цены и итог — отсюда.
 */

import { dealText } from './deals.js';
import { currencyIn, moneyText } from './money.js';

export const OFFER_LINES_MAX = 20;
export const LINE_TITLE_MAX = 160;
export const UNIT_MAX = 20;
export const QTY_MAX = 1_000_000;
export const PRICE_MAX = 1_000_000_000;
export const INTRO_MAX = 600;
/** Сколько дней действует предложение. */
export const OFFER_DAYS = 14;

export interface OfferLine {
  title: string;
  qty: number;
  unit: string | null;
  /** `null` — цены нет ни в прайсе, ни в словах владельца: он назовёт её сам. */
  price: number | null;
  /** Скидка на позицию, %. */
  discount: number;
}

/** Строка прайса: услуга из записи клиентов или строка таблицы владельца. */
export interface PriceItem {
  name: string;
  /** Как написано у владельца: «от 5 000 ₸». */
  price: string | null;
  unit: string | null;
}

const cents = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

export const lineTotal = ({ qty, price, discount }: OfferLine): number | null =>
  price === null ? null : cents(cents(qty * price) * (1 - discount / 100));

/** Итог; цена названа не у всех — `null`. */
export function offerTotal(lines: readonly OfferLine[]): number | null {
  let total = 0;
  for (const line of lines) {
    const sum = lineTotal(line);
    if (sum === null) return null;
    total += sum;
  }
  return lines.length > 0 ? cents(total) : null;
}

/**
 * «5 000 ₸» → 5000. «от 5 000» — тоже 5000, но `rough`: владелец проверит. Диапазон, цена в другой
 * валюте или без числа — `null`.
 */
export function priceNumber(
  text: string | null,
  currency: string,
): { value: number; rough: boolean } | null {
  if (!text) return null;
  const named = currencyIn(text);
  if (named && named !== currency) return null;
  const found = text.match(/\d(?:[\d\s.,]*\d)?/gu) ?? [];
  if (found.length !== 1 || /тыс|млн|(?<!\p{L})[кk](?!\p{L})/iu.test(text)) return null;
  const parts = /^(.*?)(?:[.,](\d{1,2}))?$/u.exec(found[0]!.replace(/\s/gu, ''))!;
  const value = Number(`${parts[1]!.replace(/[.,]/gu, '')}.${parts[2] ?? '0'}`);
  if (!(value > 0) || value > PRICE_MAX) return null;
  return { value, rough: /(?<!\p{L})(от|до|около|from|бастап)(?!\p{L})|~|\+/iu.test(text) };
}

const words = (value: string) =>
  value
    .toLowerCase()
    .replaceAll('ё', 'е')
    .match(/[\p{L}\p{N}]{3,}/gu) ?? [];
const root = (word: string) => word.slice(0, Math.max(3, word.length - 2));

/** Прайс большой — модель видит самое похожее на разговор и слова владельца. */
export function fittingPrices(
  prices: readonly PriceItem[],
  text: string,
  max: number,
): PriceItem[] {
  if (prices.length <= max) return [...prices];
  const said = [...new Set(words(text).map(root))];
  return prices
    .map((item, at) => {
      const have = words(item.name);
      return {
        item,
        at,
        score: said.filter((part) => have.some((word) => word.startsWith(part))).length,
      };
    })
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, max)
    .map(({ item }) => item);
}

const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
export const qtyText = (line: Pick<OfferLine, 'qty' | 'unit'>) =>
  `${number.format(line.qty)}${line.unit ? ` ${line.unit}` : ''}`;

/** «Окно — 3 шт × 45 000 ₸ − 10% = 121 500 ₸». Экранирует тот, кто показывает. */
export function lineText(line: OfferLine, currency: string): string {
  const total = lineTotal(line);
  if (line.price === null || total === null) return `${line.title} — ${qtyText(line)}, цены нет`;
  const single = line.qty === 1 && line.discount === 0 && line.unit === null;
  return single
    ? `${line.title} — ${moneyText(total, currency)}`
    : `${line.title} — ${qtyText(line)} × ${moneyText(line.price, currency)}${
        line.discount > 0 ? ` − ${number.format(line.discount)}%` : ''
      } = ${moneyText(total, currency)}`;
}

/** Место таблицы в тексте документа. */
export const LINES_MARK = '{{lines}}';

export function offerBody(intro: string): string {
  return `${intro}\n\n${LINES_MARK}`;
}

export const plainIntro = (name: string | null) =>
  `${name ? `Здравствуйте, ${name}!` : 'Здравствуйте!'} Подготовили предложение по вашему запросу.`;

const NOUN =
  '(?:кп|коммерческ\\p{L}*|смет[ауы]|коммерциялық\\s+ұсыныс\\p{L}*|quote|quotation|estimate|commercial\\s+offer)(?!\\p{L})';
const MAKE =
  '(?:с?дела(?:й|йте|ть|ем)|состав(?:ь|ьте|ить|им)|подготов(?:ь|ьте|ить|им)|собер(?:и|ите|ем)|собрать|созда(?:й|йте|ть)|оформи(?:|те|ть)|сформиру(?:й|йте)|набросай(?:|те)|make|prepare|draft|create|write)';
/** «Сделай напоминание после КП», «сделай скидку в КП» — другое дело. */
const OTHER =
  '(?!(?:после|про|об?|по|во?|к|от|из|если|когда)(?!\\p{L})|(?:напомин|сценари|рассыл|отправ|скидк))';
/** «Не делай», «не надо делать» — отказ; «монтаж не надо» в той же просьбе — нет. */
const NOT = '(?<!(?<!\\p{L})не\\s+(?:(?:надо|нужно)\\s+)?)';
const ASKS = new RegExp(
  [
    `${NOT}(?<!\\p{L})${MAKE}(?:[\\s,]+${OTHER}[^\\s,]+){0,5}?[\\s,]+${NOUN}`,
    `${NOT}(?<!\\p{L})(?:нужн[оаы]|надо|хочу)(?:\\s+(?:новое|мне|нам))?\\s+${NOUN}`,
    `(?<!\\p{L})${NOUN}(?:\\s+[^\\s,]+){0,4}\\s+${NOT}(?:жаса\\p{L}*|дайында\\p{L}*|сделай|нужно|надо)(?!\\p{L})`,
  ].join('|'),
  'iu',
);

/** «Сделай КП для Марата». «Отправил КП», «не делай КП» и «какое КП было» — не просьба. */
export const asksOffer = (message: string): boolean => ASKS.test(message);

/** Имя получателя: из слов модели, без лишнего. */
export const customerText = (value: string | null | undefined) => dealText(value, 80);
