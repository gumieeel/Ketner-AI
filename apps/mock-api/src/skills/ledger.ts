/**
 * Доходы и расходы (docs/SKILLS_V4.md, 3.1): категории, периоды, строка записи словами. Без базы и
 * модели. Дни — строки `2027-01-13` по часам владельца.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import { wallTime } from '../builder/worker/time.js';
import { dealText } from './deals.js';
import { moneyText } from './money.js';

export const LEDGER_KINDS = ['income', 'expense'] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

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
export const CATEGORIES = [...INCOME_CATEGORIES, ...EXPENSE_CATEGORIES] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_NAME: Record<Category, string> = {
  sales: 'Продажи',
  other_income: 'Прочий доход',
  materials: 'Материалы',
  goods: 'Товар',
  salary: 'Зарплата',
  rent: 'Аренда',
  ads: 'Реклама',
  transport: 'Транспорт',
  services: 'Связь и сервисы',
  taxes: 'Налоги и сборы',
  other: 'Прочее',
};
export const KIND_NAME: Record<LedgerKind, string> = { income: 'Приход', expense: 'Расход' };

export const kindOf = (category: Category): LedgerKind =>
  (INCOME_CATEGORIES as readonly string[]).includes(category) ? 'income' : 'expense';
export const defaultCategory = (kind: LedgerKind): Category =>
  kind === 'income' ? 'other_income' : 'other';

export const LEDGER_NOTE_MAX = 300;
/** Больше не бывает и в тенге. */
export const LEDGER_AMOUNT_MAX = 100_000_000_000;

export interface LedgerEntry {
  id: string;
  userId: string;
  kind: LedgerKind;
  amount: number;
  currency: string;
  category: Category;
  note: string | null;
  /** День, `2027-01-13`. */
  occurredOn: string;
  source: 'text' | 'voice' | 'document' | 'manual';
  sourceKey: string | null;
  dealId: string | null;
  documentId: string | null;
  voidedAt: string | null;
  createdAt: string;
}

const DAY = 86_400_000;
/** День по часам владельца. */
export function dayOf(ms: number, timeZone: string): string {
  const { year, month, day } = wallTime(ms, timeZone);
  return iso(new Date(Date.UTC(year, month - 1, day)));
}
const utc = (day: string) => new Date(`${day}T00:00:00Z`);
const iso = (date: Date) => date.toISOString().slice(0, 10);
export const shiftDay = (day: string, days: number) =>
  iso(new Date(utc(day).getTime() + days * DAY));
/** Тот же день на `months` месяцев раньше; 31 марта → 28 февраля. */
function monthsBack(day: string, months: number): string {
  const date = utc(day);
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(date.getUTCDate(), last));
  return iso(first);
}

export const NAMED_PERIODS = [
  'today',
  'yesterday',
  'week',
  'last_week',
  'month',
  'last_month',
  'year',
  'last_year',
] as const;
/** Названный период или месяц, `2026-12`. */
export type LedgerPeriod = (typeof NAMED_PERIODS)[number] | `${number}-${number}`;

/** Период из адреса или кнопки; `null` — такого нет. */
export function readPeriod(value: unknown): LedgerPeriod | null {
  if (typeof value !== 'string') return null;
  const known = (NAMED_PERIODS as readonly string[]).includes(value);
  return known || /^20\d{2}-(0[1-9]|1[0-2])$/u.test(value) ? (value as LedgerPeriod) : null;
}

/** Дни включительно. */
export interface DayRange {
  from: string;
  to: string;
}
export interface PeriodRange extends DayRange {
  /** «за 7 дней», «за декабрь 2026». */
  title: string;
  /** Такой же отрезок перед этим: с чем сравнивать. */
  previous: DayRange;
}

const MONTHS = [
  'январь',
  'февраль',
  'март',
  'апрель',
  'май',
  'июнь',
  'июль',
  'август',
  'сентябрь',
  'октябрь',
  'ноябрь',
  'декабрь',
];

/** Период от сегодняшнего дня; `null` — он ещё не начался. */
export function periodDays(period: LedgerPeriod, today: string): PeriodRange | null {
  const days = (from: string, to: string, title: string, back: number): PeriodRange => ({
    from,
    to,
    title,
    previous: { from: shiftDay(from, -back), to: shiftDay(to, -back) },
  });
  const month = (first: string): PeriodRange | null => {
    if (first > today) return null;
    const end = shiftDay(monthsBack(first, -1), -1);
    const to = end < today ? end : today;
    const before = monthsBack(first, 1);
    const [year, number] = first.split('-').map(Number) as [number, number];
    return {
      from: first,
      to,
      title: `за ${MONTHS[number - 1]}${year === Number(today.slice(0, 4)) ? '' : ` ${year}`}`,
      // Идущий месяц сравниваем с теми же числами прошлого, законченный — с целым.
      previous: { from: before, to: to === end ? shiftDay(first, -1) : monthsBack(to, 1) },
    };
  };
  const thisMonth = `${today.slice(0, 7)}-01`;
  const year = Number(today.slice(0, 4));
  switch (period) {
    case 'today':
      return days(today, today, 'за сегодня', 1);
    case 'yesterday':
      return days(shiftDay(today, -1), shiftDay(today, -1), 'за вчера', 1);
    case 'week':
      return days(shiftDay(today, -6), today, 'за 7 дней', 7);
    case 'last_week': {
      const monday = shiftDay(today, -((utc(today).getUTCDay() + 6) % 7) - 7);
      return days(monday, shiftDay(monday, 6), 'за прошлую неделю', 7);
    }
    case 'month':
      return month(thisMonth);
    case 'last_month':
      return month(monthsBack(thisMonth, 1));
    case 'year':
      return {
        from: `${year}-01-01`,
        to: today,
        title: `за ${year} год`,
        previous: { from: `${year - 1}-01-01`, to: monthsBack(today, 12) },
      };
    case 'last_year':
      return {
        from: `${year - 1}-01-01`,
        to: `${year - 1}-12-31`,
        title: `за ${year - 1} год`,
        previous: { from: `${year - 2}-01-01`, to: `${year - 2}-12-31` },
      };
    default:
      return month(`${period}-01`);
  }
}

/** Сумма записей: строка на валюту и категорию. */
export interface CategorySum {
  category: Category;
  currency: string;
  amount: number;
  count: number;
}

/** Приход, расход и разница в одной валюте. */
export interface CurrencyTotal {
  currency: string;
  income: number;
  expense: number;
  profit: number;
}

const cents = (value: number) => Math.round(value * 100) / 100;

/** Валюты не складываются: на каждую — своя строка. */
export function totalsOf(sums: readonly CategorySum[]): CurrencyTotal[] {
  const found = new Map<string, CurrencyTotal>();
  for (const { category, currency, amount } of sums) {
    const total = found.get(currency) ?? { currency, income: 0, expense: 0, profit: 0 };
    const kind = kindOf(category);
    total[kind] = cents(total[kind] + amount);
    total.profit = cents(total.income - total.expense);
    found.set(currency, total);
  }
  return [...found.values()].sort((a, b) => b.income + b.expense - (a.income + a.expense));
}

/** «сегодня», «вчера», «12 января». */
export function dayText(day: string, today: string): string {
  if (day === today) return 'сегодня';
  if (day === shiftDay(today, -1)) return 'вчера';
  return dateText(day, today);
}

/** «12 января», с годом — если он не нынешний. */
export function dateText(day: string, today: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
    ...(day.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
  }).format(utc(day));
}

/** «Расход 15 000 ₸ · Материалы · сегодня · краска», уже экранировано. */
export function entryLine(
  entry: Pick<LedgerEntry, 'kind' | 'amount' | 'currency' | 'category' | 'occurredOn' | 'note'>,
  today: string,
): string {
  return [
    `${KIND_NAME[entry.kind]} ${moneyText(entry.amount, entry.currency)}`,
    CATEGORY_NAME[entry.category],
    dayText(entry.occurredOn, today),
    ...(entry.note ? [escapeHtml(dealText(entry.note, 100) ?? '')] : []),
  ].join(' · ');
}
