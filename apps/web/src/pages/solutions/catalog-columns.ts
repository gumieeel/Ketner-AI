/**
 * Колонки таблицы цен агента-работника (catalog-block.tsx): буквы A–J и догадка по заголовкам первой
 * строки. Владелец видит догадку и поправляет её.
 */

import type { WorkerCatalogColumns } from '@/features/builder/api';
import type { TranslationKey } from '@/i18n';

export const CATALOG_LETTERS = 'ABCDEFGHIJ';
export const CATALOG_ROLES = ['name', 'price', 'stock', 'unit'] as const;
export type CatalogRole = (typeof CATALOG_ROLES)[number];

export const CATALOG_ROLE_KEY: Record<CatalogRole, TranslationKey> = {
  name: 'builder.bot.booking.catalog.column.name',
  price: 'builder.bot.booking.catalog.column.price',
  stock: 'builder.bot.booking.catalog.column.stock',
  unit: 'builder.bot.booking.catalog.column.unit',
};

const GUESS: Record<CatalogRole, RegExp> = {
  name: /назв|наимен|товар|услуг|позиц|name|product|item|service/i,
  price: /цен|стоим|прайс|price|cost/i,
  stock: /остат|налич|кол-?во|количеств|склад|stock|qty|quantity|available/i,
  unit: /(?:^|[^а-яё])ед(?![а-яё])|единиц|unit/i,
};

/** Колонки по заголовкам; название не нашлось — колонка A. Одна колонка — одна роль. */
export function guessColumns(headers: readonly string[]): WorkerCatalogColumns {
  const used = new Set<number>();
  const find = (role: CatalogRole) => {
    const index = headers.findIndex(
      (header, column) => !used.has(column) && GUESS[role].test(header),
    );
    if (index >= 0) used.add(index);
    return index >= 0 ? index : undefined;
  };
  const name = find('name') ?? 0;
  used.add(name);
  const columns: WorkerCatalogColumns = { name };
  for (const role of ['price', 'stock', 'unit'] as const) {
    const index = find(role);
    if (index !== undefined) columns[role] = index;
  }
  return columns;
}
