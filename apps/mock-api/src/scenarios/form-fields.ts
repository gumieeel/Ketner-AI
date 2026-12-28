/**
 * Разбор заявки с формы сайта (docs/CORE_V3.md, раздел 7, «Tilda»). Чистый код.
 *
 * Названия полей у каждой формы свои, поэтому по первой заявке подбирается карта «имя, телефон,
 * почта, вопрос», и владелец может её поправить. Всё, что в карту не попало, дописывается к вопросу:
 * молча терять ответы клиента нельзя.
 */

import { clip } from '../mail/letter-text.js';

export const FORM_ROLES = ['name', 'phone', 'email', 'question', 'page'] as const;
export type FormRole = (typeof FORM_ROLES)[number];
/** Роль → название поля формы. */
export type FieldMap = Partial<Record<FormRole, string>>;
export type FormFields = Record<string, string>;

const MAX_FIELDS = 40;
const NAME_CHARS = 100;
const VALUE_CHARS = 2_000;
const REST_CHARS = 1_000;

/** Служебное: заявку не описывает. */
const SYSTEM = /^(tranid|formid|formname|cookies|test|payment|utm_.*|_ga.*|g-recaptcha.*|token)$/i;

/** Поля заявки: текст и числа, списки — через запятую. Вложенное и служебное отброшено. */
export function formFields(body: unknown): FormFields {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  const found: FormFields = Object.create(null) as FormFields;
  let count = 0;
  for (const [key, raw] of Object.entries(body)) {
    const name = key.trim();
    if (!name || name.length > NAME_CHARS || SYSTEM.test(name)) continue;
    const parts = (Array.isArray(raw) ? raw : [raw]).filter(
      (item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
    );
    const value = parts.join(', ').trim();
    if (!value) continue;
    found[name] = clip(value, VALUE_CHARS);
    count += 1;
    if (count >= MAX_FIELDS) break;
  }
  return found;
}

const BY_NAME: Readonly<Record<FormRole, RegExp>> = {
  phone: /phone|tel(?!egram)|whats|телефон|тел\.|номер|ватсап/i,
  email: /e-?mail|почт/i,
  page: /^(page|url|referer|referrer|страница)$/i,
  question: /comment|message|textarea|question|вопрос|коммент|сообщен|пожелан|задач/i,
  name: /name|имя|фио|зовут/i,
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isPhone = (value: string) =>
  /^\+?[\d\s().-]+$/.test(value) && value.replace(/\D/g, '').length >= 7;

/** Подобрать карту по названиям, а телефон и почту — ещё и по виду значения. */
export function guessFieldMap(fields: FormFields): FieldMap {
  const map: FieldMap = {};
  const taken = new Set<string>();
  const take = (role: FormRole, match: (name: string, value: string) => boolean) => {
    if (map[role]) return;
    const hit = Object.entries(fields).find(
      ([name, value]) => !taken.has(name) && match(name, value),
    );
    if (!hit) return;
    map[role] = hit[0];
    taken.add(hit[0]);
  };
  take('email', (_name, value) => EMAIL.test(value));
  take('phone', (name, value) => BY_NAME.phone.test(name) && /\d/.test(value));
  take('phone', (_name, value) => isPhone(value));
  for (const role of ['page', 'question', 'name'] as const) {
    take(role, (name) => BY_NAME[role].test(name));
  }
  return map;
}

/** Карта от владельца или из базы: только известные роли, по одному полю на роль. */
export function parseFieldMap(value: unknown): FieldMap | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const map: FieldMap = {};
  const used = new Set<string>();
  for (const [role, name] of Object.entries(value)) {
    if (!(FORM_ROLES as readonly string[]).includes(role)) return null;
    if (typeof name !== 'string' || !name || name.length > NAME_CHARS || used.has(name))
      return null;
    used.add(name);
    map[role as FormRole] = name;
  }
  return map;
}

/**
 * Поля события `form.submitted`. Форму поменяли и поля из карты в ней больше нет — подбираем заново
 * для этой роли: заявка без контакта бесполезна.
 */
export function formEvent(fields: FormFields, map: FieldMap): Record<string, string> {
  const guessed = guessFieldMap(fields);
  const used = new Set<string>();
  const value = (role: FormRole) => {
    const mapped = map[role];
    const name = mapped !== undefined && mapped in fields ? mapped : guessed[role];
    if (name === undefined || used.has(name)) return undefined;
    used.add(name);
    return fields[name];
  };
  const [phone, email, name, question, page] = [
    value('phone'),
    value('email'),
    value('name'),
    value('question'),
    value('page'),
  ];
  const rest = Object.entries(fields)
    .filter(([key]) => !used.has(key))
    .map(([key, item]) => `${key}: ${item}`)
    .join('; ');
  const event = {
    name,
    contact: [phone, email].filter(Boolean).join(', ') || undefined,
    question: [question, rest && clip(rest, REST_CHARS)].filter(Boolean).join('. ') || undefined,
    page,
  };
  return Object.fromEntries(
    Object.entries(event).filter((item): item is [string, string] => item[1] !== undefined),
  );
}
