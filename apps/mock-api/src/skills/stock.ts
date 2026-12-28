/**
 * Остатки (docs/SKILLS_V4.md, 3.4): единицы, количество словами, строка товара. Без базы и модели.
 * Остаток — сумма движений: отдельного числа, которое может разойтись, нет.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import { dealText } from './deals.js';

export const STOCK_UNITS = ['pcs', 'kg', 'g', 'l', 'ml', 'm', 'm2', 'pack'] as const;
export type StockUnit = (typeof STOCK_UNITS)[number];
export const UNIT_NAME: Record<StockUnit, string> = {
  pcs: 'шт.',
  kg: 'кг',
  g: 'г',
  l: 'л',
  ml: 'мл',
  m: 'м',
  m2: 'м²',
  pack: 'уп.',
};

/** Почему изменился остаток; `recount` — владелец пересчитал. */
export const STOCK_REASONS = ['in', 'sold', 'used', 'lost', 'recount'] as const;
export type StockReason = (typeof STOCK_REASONS)[number];
export const REASON_NAME: Record<StockReason, string> = {
  in: 'Пришло',
  sold: 'Продано',
  used: 'Израсходовано',
  lost: 'Списано',
  recount: 'Пересчёт',
};

export const STOCK_NAME_MAX = 120;
/** Больше товаров — уже складская программа. */
export const STOCK_ITEMS_MAX = 300;
export const STOCK_QUANTITY_MAX = 1_000_000;

export interface StockItem {
  id: string;
  name: string;
  unit: StockUnit;
  /** Предупредить, когда осталось столько или меньше. */
  lowAt: number | null;
  left: number;
  /** О нехватке уже сказано: второй раз — только после пополнения. */
  lowNotified: boolean;
  updatedAt: string;
}

export interface StockMove {
  id: string;
  itemId: string;
  /** Со знаком: приход — больше нуля. */
  quantity: number;
  reason: StockReason;
  voidedAt: string | null;
  createdAt: string;
}

/** Три знака — как в базе. */
export const milli = (value: number) => Math.round(value * 1_000) / 1_000;

/** Тысячные доли граммов и миллилитров никому не нужны, а кг ↔ г и л ↔ мл пересчитать можно точно. */
const SMALLER: Partial<Record<StockUnit, StockUnit>> = { kg: 'g', l: 'ml' };
/** Количество в единицах товара; `null` — одно в другое не переводится: упаковки в штуки. */
export function inUnit(quantity: number, said: StockUnit | null, unit: StockUnit): number | null {
  // «10 метров плитки» — о том, что меряют квадратами, говорят и так.
  if (said === null || said === unit || (said === 'm' && unit === 'm2')) return milli(quantity);
  if (SMALLER[unit] === said) return milli(quantity / 1_000);
  if (SMALLER[said] === unit) return milli(quantity * 1_000);
  return null;
}

const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
export const quantityText = (quantity: number, unit: StockUnit) =>
  `${number.format(quantity)} ${UNIT_NAME[unit]}`;
export const isLow = ({ lowAt, left }: Pick<StockItem, 'lowAt' | 'left'>) =>
  lowAt !== null && left <= lowAt;

/** Название товара, уже экранированное. */
export const itemName = (name: string) => escapeHtml(dealText(name, 60) ?? '');

/** Те же буквы — тот же товар: как в базе. */
export const sameName = (a: string, b: string) =>
  a.trim().toLocaleLowerCase('ru') === b.trim().toLocaleLowerCase('ru');

const GOODS_WORDS =
  /(?<!\p{L})(при(шл[оаи]|ш[её]л|вез|нес|был(?!ь))|завез|завоз|поступ|оста[лнт]|склад|зак[оа]нч|кончил|ушл[оаи]|спис[аы]|спиш|израсход|использова|продал|продан|предупре|пересчит|наличи[ие]|товар|stock|restock|received|arrived|left|sold|used up|ran out|қалд|келді|сатт|сатыл)/iu;
/** «Купил 10 шампуней за 30 000»: и товар, и деньги. Одно число — просто расход. */
const BOUGHT = /(?<!\p{L})(куп(ил|лен)|закуп|bought|сатып ал)/iu;
/** Начала слов: «шампуня» и «Шампунь» — одно и то же. */
export const stems = (text: string): string[] =>
  (text.toLocaleLowerCase('ru').match(/\p{L}{4,}/gu) ?? []).map((word) =>
    word.slice(0, Math.max(4, word.length - 2)),
  );
/** Единственный товар, в имени которого есть каждое названное слово и число: «плитка» — «Плитка белая». */
export function onlyItem(name: string, items: readonly StockItem[]): StockItem | null {
  const parts = (text: string) =>
    (text.toLocaleLowerCase('ru').match(/\p{L}+|\d+(?:[.,]\d+)?/gu) ?? []).map((word) =>
      /\p{L}{4}/u.test(word) ? word.slice(0, Math.max(4, word.length - 2)) : word,
    );
  const wanted = parts(name);
  if (!wanted.some((part) => /\p{L}{3}/u.test(part))) return null;
  const found = items.filter((item) => {
    const own = new Set(parts(item.name));
    return wanted.every((part) => own.has(part));
  });
  return found.length === 1 ? found[0]! : null;
}
/** Назван ли товар владельца. */
const namesItem = (message: string, items: ReadonlyArray<Pick<StockItem, 'name'>>) => {
  const text = ` ${message.toLocaleLowerCase('ru')}`;
  return items.some(({ name }) =>
    stems(name).some((stem) => new RegExp(`(?<!\\p{L})${stem}`, 'u').test(text)),
  );
};

/** О товаре ли фраза: их разбор спрашиваем первым. Ошибиться не страшно — спросим и остальные. */
export const aboutStock = (
  message: string,
  items: ReadonlyArray<Pick<StockItem, 'name'>> = [],
): boolean =>
  !/сделк|запомни|remember|не приш/iu.test(message) &&
  (GOODS_WORDS.test(message) ||
    namesItem(message, items) ||
    (BOUGHT.test(message) && (message.match(/\d[\d\s]*/gu) ?? []).length > 1));
