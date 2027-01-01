/**
 * Своя база клиентов (docs/SKILLS_V4.md, 2.7): для бизнеса, у которого CRM нет. Здесь только
 * правила, без базы: что считаем контактом, как чистим строки файла, когда двое — один человек.
 */

import { newDraftId } from '../builder/draft-mode.js';
import { phoneDigits } from '../scenarios/chat-links.js';
import { CUSTOMER_MAX, dealText, nickKey } from './deals.js';

export const CUSTOMER_NOTE_MAX = 2_000;
export const CUSTOMER_TAGS_MAX = 20;
export const CUSTOMER_TAG_CHARS = 40;
/** Столько клиентов помещается у одного владельца. */
export const CUSTOMERS_MAX = 20_000;
/** Строк файла за один запрос: страница делит большой файл сама. */
export const IMPORT_ROWS = 500;
/** Купили и молчат столько дней — «давно не были». */
export const QUIET_DAYS = 60;

export type CustomerSource = 'deal' | 'manual' | 'import';
export const CUSTOMER_FILTERS = ['all', 'open', 'debt', 'quiet'] as const;
export type CustomerFilter = (typeof CUSTOMER_FILTERS)[number];

export interface CustomerFields {
  name: string | null;
  /** Как записали: телефон или имя в мессенджере. */
  phone: string | null;
  email: string | null;
  note: string | null;
  tags: string[];
}
export interface Customer extends CustomerFields {
  id: string;
  source: CustomerSource;
  version: number;
  createdAt: string;
}

const MAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/u;

export const newCustomerId = () => `cu${newDraftId().slice(-24)}`;
/** Номер цифрами или имя в мессенджере. */
export const phoneKey = (phone: string | null) =>
  phone ? (phoneDigits(phone) ?? nickKey(phone)) : null;
export const mailKey = (email: string | null) => {
  const mail = email?.trim().toLowerCase();
  return mail && mail.length <= CUSTOMER_MAX && MAIL.test(mail) ? mail : null;
};

/** Заметка сохраняет переносы строк: владелец пишет её списком. */
export function noteText(value: string | null | undefined): string | null {
  const text = (value ?? '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return text ? [...text].slice(0, CUSTOMER_NOTE_MAX).join('').trim() : null;
}

/** Без повторов: «VIP» и «vip» — одна метка. */
export function cleanTags(tags: readonly string[]): string[] {
  const found = new Map<string, string>();
  for (const item of tags) {
    const tag = dealText(item, CUSTOMER_TAG_CHARS);
    if (tag && !found.has(tag.toLowerCase())) found.set(tag.toLowerCase(), tag);
  }
  return [...found.values()].slice(0, CUSTOMER_TAGS_MAX);
}

/**
 * Поля клиента в порядке; `null` — не за что узнать человека. Почта, записанная в поле телефона (в
 * таблицах одна колонка «Контакт» на всё), переезжает на своё место.
 */
export function cleanCustomer(input: {
  name?: string | null | undefined;
  phone?: string | null | undefined;
  email?: string | null | undefined;
  note?: string | null | undefined;
  tags?: readonly string[] | undefined;
}): CustomerFields | null {
  let phone = dealText(input.phone, CUSTOMER_MAX);
  let email = dealText(input.email, CUSTOMER_MAX);
  if (phone && !phoneKey(phone) && mailKey(phone) && !email) [phone, email] = [null, phone];
  // Написанное не похоже на почту: хранить его как почту нельзя, но и терять незачем.
  const lost = email && !mailKey(email) ? email : null;
  if (lost) email = null;
  const fields: CustomerFields = {
    name: dealText(input.name, CUSTOMER_MAX),
    phone,
    email,
    note: noteText([input.note, lost].filter(Boolean).join('\n')),
    tags: cleanTags(input.tags ?? []),
  };
  return fields.name || fields.phone || fields.email ? fields : null;
}

/** Контакт из сделки → поле карточки. Вокруг номера бывает текст: тогда оставляем сам номер. */
export function contactFields(
  contact: string,
  key: string,
): Pick<CustomerFields, 'phone' | 'email'> {
  const written = contact.trim();
  if (key.startsWith('@')) return { phone: written, email: null };
  if (key.includes('@')) return { phone: null, email: key };
  return { phone: /^[\d\s()+.-]+$/u.test(written) ? written : `+${key}`, email: null };
}

/** Что дописать в карточку из файла: пустое заполняем, написанное владельцем не трогаем. */
export function filled(old: CustomerFields, row: CustomerFields): CustomerFields | null {
  const next: CustomerFields = {
    name: old.name ?? row.name,
    phone: old.phone ?? row.phone,
    email: old.email ?? row.email,
    note: old.note ?? row.note,
    tags: cleanTags([...old.tags, ...row.tags]),
  };
  const same =
    next.name === old.name &&
    next.phone === old.phone &&
    next.email === old.email &&
    next.note === old.note &&
    next.tags.length === old.tags.length;
  return same ? null : next;
}

/** Цифры запроса для поиска по номеру: «8 700 12» ищет и «+7 700 12…». */
export function searchDigits(query: string): string | null {
  const digits = query.replace(/\D/gu, '');
  if (digits.length < 3 || /\p{L}/u.test(query)) return null;
  return digits.length > 4 && digits.startsWith('8') ? `7${digits.slice(1)}` : digits;
}
