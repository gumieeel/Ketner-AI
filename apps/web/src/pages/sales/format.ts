import type { Language } from '@/features/preferences/preferences-store';

const locale = (language: Language) => (language === 'en' ? 'en-US' : 'ru-RU');

export const money = (amount: number, currency: string, language: Language) =>
  new Intl.NumberFormat(locale(language), {
    style: 'currency',
    currency,
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })
    .format(amount)
    // Настоящий минус: дефис рядом с крупной суммой теряется.
    .replace('-', '−');

/** День без времени: пояс здесь ни при чём, поэтому считаем в UTC. */
export const dayName = (day: string, language: Language) =>
  new Intl.DateTimeFormat(locale(language), {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  })
    .format(new Date(`${day}T00:00:00Z`))
    // «2 янв.» не разрывается между строками.
    .replace(' ', '\u00a0');

/** Сегодня по часам владельца, `2027-01-14`. */
export function today(now = new Date()): string {
  const two = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/** «450 000,5» → 450000.5; пусто — `null`; не число — `undefined`. */
export function readAmount(value: string): number | null | undefined {
  const text = value.replace(/\s/gu, '').replace(',', '.');
  if (text === '') return null;
  const amount = Number(text);
  return /^\d+(\.\d{1,2})?$/.test(text) && amount > 0 ? amount : undefined;
}

export const selectClass =
  'h-12 w-full rounded-md border border-stroke-strong bg-surface px-3.5 text-[16px] text-text focus:border-accent focus:ring-1 focus:ring-accent focus:outline-none md:h-11';

export const CRM_NAMES = { amocrm: 'amoCRM', bitrix24: 'Bitrix24' } as const;

export const areaClass =
  'w-full rounded-md border border-stroke-strong bg-canvas px-3 py-2 text-[16px] leading-6 text-text';
