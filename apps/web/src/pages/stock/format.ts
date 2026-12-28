import type { StockUnit } from '@/features/stock/api';
import type { Language } from '@/features/preferences/preferences-store';

/** Количество из поля: `null` — пусто, `undefined` — не число. Три знака — как на сервере. */
export function readQuantity(value: string): number | null | undefined {
  const text = value.replace(/\s/gu, '').replace(',', '.');
  if (text === '') return null;
  return /^\d{1,7}(\.\d{1,3})?$/.test(text) && Number(text) <= 1_000_000 ? Number(text) : undefined;
}

export const quantityText = (
  quantity: number,
  unit: StockUnit,
  language: Language,
  t: (key: `stock.unit.${StockUnit}`) => string,
) =>
  `${new Intl.NumberFormat(language === 'en' ? 'en-US' : 'ru-RU', { maximumFractionDigits: 3 }).format(quantity)} ${t(`stock.unit.${unit}`)}`;
