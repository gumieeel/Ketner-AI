import { callApi } from '@/features/builder/api';
import type { Currency } from '@/features/deals/api';

/** Клиент «Денег» (`/api/ledger`, docs/SKILLS_V4.md, 3.1): только после входа и пока они открыты. */

export const INCOME_CATEGORIES = ['sales', 'other_income'] as const;
export const EXPENSE_CATEGORIES = [
  'materials',
  'goods',
  'salary',
  'rent',
  'ads',
  'transport',
  'services',
  'taxes',
  'other',
] as const;
export type Category = (typeof INCOME_CATEGORIES)[number] | (typeof EXPENSE_CATEGORIES)[number];
export type LedgerKind = 'income' | 'expense';

export interface LedgerEntry {
  id: string;
  kind: LedgerKind;
  amount: number;
  currency: string;
  category: Category;
  note: string | null;
  /** День, `2027-01-14`. */
  occurredOn: string;
  source: 'text' | 'voice' | 'document' | 'manual';
  /** Чья это сделка — словами. */
  deal: string | null;
  /** Убрана: видна, но в суммы не входит. */
  voided: boolean;
  createdAt: string;
}

export interface CurrencyTotal {
  currency: string;
  income: number;
  expense: number;
  profit: number;
}

export interface Ledger {
  /** Основная валюта бизнеса. */
  currency: Currency;
  today: string;
  from: string;
  to: string;
  entries: LedgerEntry[];
  /** Записей больше, чем показано. */
  cut: boolean;
  totals: CurrencyTotal[];
  categories: Array<{ category: Category; currency: string; amount: number; count: number }>;
  /** Такой же отрезок перед этим. */
  previous: CurrencyTotal[];
}

export interface LedgerFields {
  amount: number;
  currency: Currency;
  category: Category;
  note: string | null;
  occurredOn: string;
}

const send = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});

export const ledgerApi = {
  list: (period: string) => callApi<Ledger>(`/ledger?period=${encodeURIComponent(period)}`),
  /** `key` — одно окно, одна запись: двойное нажатие второй не создаст. */
  create: (input: LedgerFields & { key: string }) =>
    callApi<{ entry: LedgerEntry }>('/ledger', send('POST', input)),
  change: (id: string, input: Partial<LedgerFields> & { voided?: boolean }) =>
    callApi<{ entry: LedgerEntry }>(`/ledger/${encodeURIComponent(id)}`, send('PATCH', input)),
};
