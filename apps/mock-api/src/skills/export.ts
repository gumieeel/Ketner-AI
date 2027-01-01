/**
 * Выгрузка умений (docs/SKILLS_V4.md, 3.5): одни и те же строки — в файл CSV и в Google Таблицу.
 * Здесь только таблицы и их вид, без базы и сети.
 */

import { neutralizeFormula } from '../google/sheets.js';
import type { CustomerRow } from './customer-store.js';
import { STAGE_NAME } from './deal-commands.js';
import type { Deal, LostReason } from './deals.js';
import { UNIT_NAME, isLow, type StockItem } from './stock.js';
import { CATEGORY_NAME, KIND_NAME, dayOf, type LedgerEntry } from './ledger.js';

/** Дни — строками `2027-01-14`; в Google Таблице они станут датами. */
export type Cell = string | number | null;

export interface Table {
  key: 'deals' | 'ledger' | 'stock' | 'customers';
  title: string;
  columns: ReadonlyArray<{ title: string; day?: true }>;
  rows: readonly Cell[][];
  /** Строк больше, чем поместилось: здесь последние. */
  cut: boolean;
}

/** Столько строк уходит в файл и на лист. */
export const EXPORT_ROWS = 5_000;

const LOST_NAME: Record<LostReason, string> = {
  price: 'Дорого',
  timing: 'Не подошло время',
  competitor: 'Выбрали других',
  no_reply: 'Не ответил',
  not_available: 'Не было нужного',
  opt_out: 'Просил не писать',
  other: 'Другое',
  not_a_deal: 'Не сделка',
};

export function ledgerTable(
  entries: ReadonlyArray<LedgerEntry & { deal: string | null }>,
  cut = false,
): Table {
  return {
    key: 'ledger',
    title: 'Деньги',
    columns: [
      { title: 'Дата', day: true },
      { title: 'Приход или расход' },
      { title: 'Сумма' },
      { title: 'Валюта' },
      { title: 'Категория' },
      { title: 'За что' },
      { title: 'Сделка' },
    ],
    // Убранные в суммы не входят — нет их и здесь: иначе итог в таблице не сошёлся бы с Ketner.
    rows: entries
      .filter(({ voidedAt }) => voidedAt === null)
      .map((entry) => [
        entry.occurredOn,
        KIND_NAME[entry.kind],
        entry.amount,
        entry.currency,
        CATEGORY_NAME[entry.category],
        entry.note,
        entry.deal,
      ]),
    cut,
  };
}

export function dealsTable(deals: readonly Deal[], timeZone: string, cut = false): Table {
  const day = (at: string | null) => (at ? dayOf(Date.parse(at), timeZone) : null);
  return {
    key: 'deals',
    title: 'Сделки',
    columns: [
      { title: 'Создана', day: true },
      { title: 'Этап' },
      { title: 'Что нужно' },
      { title: 'Клиент' },
      { title: 'Контакт' },
      { title: 'Сумма' },
      { title: 'Валюта' },
      { title: 'Следующий шаг' },
      { title: 'Когда', day: true },
      { title: 'Почему не купили' },
      { title: 'Закрыта', day: true },
    ],
    rows: deals.map((deal) => [
      day(deal.createdAt),
      STAGE_NAME[deal.stage],
      deal.title,
      deal.customerName,
      deal.customerContact,
      deal.amount,
      deal.currency,
      deal.nextStep,
      deal.nextStepOn,
      deal.lostReason && LOST_NAME[deal.lostReason],
      day(deal.closedAt),
    ]),
    cut,
  };
}

export const stockTable = (items: readonly StockItem[]): Table => ({
  key: 'stock',
  title: 'Остатки',
  columns: [
    { title: 'Товар' },
    { title: 'Осталось' },
    { title: 'Единица' },
    { title: 'Предупредить при' },
    { title: 'Мало' },
  ],
  rows: items.map((item) => [
    item.name,
    item.left,
    UNIT_NAME[item.unit],
    item.lowAt,
    isLow(item) ? 'да' : null,
  ]),
  cut: false,
});

export const customersTable = (
  customers: readonly CustomerRow[],
  timeZone: string,
  cut = false,
): Table => ({
  key: 'customers',
  title: 'Клиенты',
  columns: [
    { title: 'Имя' },
    { title: 'Телефон' },
    { title: 'Почта' },
    { title: 'Метки' },
    { title: 'Заметка' },
    { title: 'Сделок' },
    { title: 'Куплено' },
    { title: 'Последнее обращение', day: true },
  ],
  rows: customers.map((item) => [
    item.name,
    item.phone,
    item.email,
    item.tags.join(', ') || null,
    item.note,
    item.deals,
    item.bought.map(({ amount, currency }) => `${amount} ${currency}`).join(', ') || null,
    // Из файла и без сделок: когда обращался, неизвестно.
    item.deals > 0 ? dayOf(Date.parse(item.lastAt), timeZone) : null,
  ]),
  cut,
});

/**
 * CSV для Excel: UTF-8 с BOM. В русских настройках Excel делит колонки по «;», а дробную часть
 * отделяет запятой — с «,» весь файл лёг бы в одну колонку. Английскому — «,» и точка.
 */
export function csvOf({ columns, rows }: Pick<Table, 'columns' | 'rows'>, english = false): string {
  const separator = english ? ',' : ';';
  const cell = (value: Cell): string => {
    if (value === null) return '';
    if (typeof value === 'number') return english ? String(value) : String(value).replace('.', ',');
    const safe = neutralizeFormula(value);
    return /[",;\r\n]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
  };
  const lines = [columns.map(({ title }) => title), ...rows];
  return `\ufeff${lines.map((line) => line.map(cell).join(separator)).join('\r\n')}\r\n`;
}

const FILE_NAME: Record<Table['key'], string> = {
  ledger: 'dengi',
  deals: 'sdelki',
  stock: 'ostatki',
  customers: 'klienty',
};
/** Имя файла: `ketner-dengi-2026-12-01_2026-12-31.csv`. */
export const fileName = (key: Table['key'], ...days: readonly string[]) =>
  `ketner-${FILE_NAME[key]}-${days.join('_')}.csv`;
