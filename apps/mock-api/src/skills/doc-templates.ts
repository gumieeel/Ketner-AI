/**
 * Шаблон документа владельца — чистая часть (docs/SKILLS_V4.md, 4.3): поля `{{…}}` в его тексте, что в
 * них подставить и чего не хватает. Слова документа код не меняет: только поля.
 */

import { dealText } from './deals.js';
import { DOCUMENTS, longDay } from './document-kinds.js';
import { moneyText } from './money.js';
import { LINES_MARK, offerTotal } from './offers.js';
import type { BusinessCard, Outgoing, OutgoingKind } from './outgoing-store.js';

export const TEMPLATE_CHARS = 60_000;
export const FIELDS_MAX = 40;
export const FIELD_NAME_MAX = 60;
export const FIELD_VALUE_MAX = 300;
/** Вместе с просьбой они лежат в `details`: там 16 КБ. */
const VALUES_CHARS = 3_000;

/** Поля, которые Ketner заполняет сам. Остальные — владелец. */
export const OWN_FIELDS = [
  'клиент',
  'позиции',
  'итого',
  'итого прописью',
  'номер',
  'дата',
  'срок',
  'бизнес',
  'реквизиты',
] as const;
export type OwnField = (typeof OWN_FIELDS)[number];
const ALIASES: Record<string, OwnField> = {
  заказчик: 'клиент',
  покупатель: 'клиент',
  сумма: 'итого',
  'сумма прописью': 'итого прописью',
  'customer.name': 'клиент',
  customer: 'клиент',
  lines: 'позиции',
  total: 'итого',
  number: 'номер',
  date: 'дата',
  due: 'срок',
  business: 'бизнес',
};
const FIELD = /\{\{\s*([^{}\n]{1,80}?)\s*\}\}/gu;

/** «{{ Адрес  объекта }}» → «адрес объекта». */
export const fieldKey = (name: string): string => {
  const key = name.replace(/\s+/gu, ' ').trim().toLowerCase().replaceAll('ё', 'е');
  return Object.hasOwn(ALIASES, key) ? ALIASES[key]! : key;
};
const own = (key: string): key is OwnField => (OWN_FIELDS as readonly string[]).includes(key);
/** Срок считает код; у договора и акта его нет — назовёт владелец. */
export const filledByCode = (key: string, kind: OutgoingKind) =>
  own(key) && (key !== 'срок' || DOCUMENTS[kind].days !== null);

/** Поля текста: имя — как написал владелец, без повторов. */
export function fieldsIn(body: string): Array<{ key: string; name: string }> {
  const found = new Map<string, string>();
  for (const [, name = ''] of body.matchAll(FIELD)) {
    const key = fieldKey(name);
    if (!found.has(key)) found.set(key, name.replace(/\s+/gu, ' '));
  }
  return [...found].map(([key, name]) => ({ key, name }));
}
const uses = (body: string, ...keys: OwnField[]) =>
  fieldsIn(body).some(({ key }) => (keys as string[]).includes(key));

/** Нужны ли документу позиции и сумма: договор бывает и без них. */
export const needsLines = (body: string) => uses(body, 'позиции', 'итого', 'итого прописью');

export type TemplateProblem = 'empty' | 'long' | 'lines' | 'fields' | 'name';
export type CheckedTemplate = { ok: true; body: string } | { ok: false; problem: TemplateProblem };

/** Текст владельца → то, что храним: место таблицы — одно и помечено `{{lines}}`. */
export function checkTemplate(raw: string): CheckedTemplate {
  const bad = (problem: TemplateProblem) => ({ ok: false, problem }) as const;
  // Невидимые управляющие знаки из Word в PDF не нужны.
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/\r\n?/gu, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, '');
  const body = clean
    .replace(FIELD, (mark, name: string) => (fieldKey(name) === 'позиции' ? LINES_MARK : mark))
    .trim();
  if (!body) return bad('empty');
  if (body.length > TEMPLATE_CHARS) return bad('long');
  if (body.split(LINES_MARK).length > 2) return bad('lines');
  const fields = fieldsIn(body);
  if (fields.length > FIELDS_MAX) return bad('fields');
  if (fields.some(({ name }) => name.length > FIELD_NAME_MAX)) return bad('name');
  // Осталась незакрытая скобка: поле не заполнится и уйдёт клиенту как есть.
  if (/\{\{|\}\}/u.test(body.replace(FIELD, ''))) return bad('name');
  return { ok: true, body };
}

/** Что владельцу осталось назвать. */
export function missingFields(
  offer: Pick<Outgoing, 'body' | 'kind' | 'customer' | 'fields'>,
): string[] {
  return fieldsIn(offer.body)
    .filter(({ key }) =>
      key === 'клиент'
        ? !offer.customer
        : !filledByCode(key, offer.kind) && !Object.hasOwn(offer.fields, key),
    )
    .map(({ name }) => name);
}

/** Документу нужны реквизиты, а их нет. */
export const needsDetails = (body: string, business: BusinessCard) =>
  uses(body, 'реквизиты') && !business.details;

/**
 * Ответ «Адрес: Абая 1» по строкам; одно пустое поле — весь ответ. `null` — это не про поля. Поле
 * «клиент» возвращается отдельно: оно хранится в документе.
 */
export function fieldAnswers(
  offer: Pick<Outgoing, 'body' | 'kind' | 'customer' | 'fields' | 'lines'>,
  message: string,
): { customer: string | null; fields: Record<string, string> } | null {
  const known = new Map(
    fieldsIn(offer.body)
      .filter(({ key }) => key === 'клиент' || !filledByCode(key, offer.kind))
      .map(({ key }) => [key, key]),
  );
  const answers: Record<string, string> = {};
  for (const line of message.split('\n')) {
    const [, name, value] = /^([^:]{1,80}?)\s*(?::|\s[—–-]\s)\s*(.+)$/u.exec(line.trim()) ?? [];
    const key = name === undefined ? undefined : known.get(fieldKey(name));
    const text = dealText(value, FIELD_VALUE_MAX);
    if (key && text) answers[key] = text;
  }
  const missing = missingFields(offer);
  const priced = offer.lines.every(({ price }) => price !== null);
  if (Object.keys(answers).length === 0 && missing.length === 1 && priced) {
    const text = dealText(message, FIELD_VALUE_MAX);
    if (text) answers[fieldKey(missing[0]!)] = text;
  }
  if (Object.keys(answers).length === 0) return null;
  const { клиент: customer = null, ...rest } = answers;
  const fields = { ...offer.fields, ...rest };
  if (JSON.stringify(fields).length > VALUES_CHARS) return null;
  return { customer: dealText(customer, 200), fields };
}

const plainNumber = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const CURRENCY_NEXT =
  /^\s*(?:\([^()\n]{0,200}\)\s*)?(?:тенге|теңге|тг|₸|руб|₽|kzt|rub|usd|eur|\$|€|долл|евро|сом|сум)/iu;

/** Текст документа с подставленными полями. `{{lines}}` остаётся: таблицу рисует страница и PDF. */
export function filledBody(offer: Outgoing, business: BusinessCard, day: string | null): string {
  const total = offer.amount ?? offerTotal(offer.lines);
  const currency = offer.currency ?? 'KZT';
  const values: Partial<Record<OwnField, string | null>> = {
    клиент: offer.customer,
    итого: total === null ? null : moneyText(total, currency),
    'итого прописью': total === null ? null : sumInWords(total),
    номер: offer.number,
    дата: day && longDay(day),
    срок: offer.dueOn && longDay(offer.dueOn),
    бизнес: business.name,
    реквизиты: business.details,
  };
  // Один проход: `{{…}}` в имени клиента полем не станет.
  return offer.body.replace(FIELD, (mark, name: string, at: number) => {
    if (mark === LINES_MARK) return mark;
    const key = fieldKey(name);
    // «{{итого}} ({{итого прописью}}) тенге»: валюта в тексте уже есть.
    if (
      key === 'итого' &&
      total !== null &&
      CURRENCY_NEXT.test(offer.body.slice(at + mark.length))
    ) {
      return plainNumber.format(total);
    }
    const value = (own(key) ? values[key] : null) ?? offer.fields[key];
    return value || '________';
  });
}

const UNITS =
  'ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(
    ' ',
  );
const TENS = 'двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто'.split(
  ' ',
);
const HUNDREDS = 'сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот'.split(
  ' ',
);
const SCALES = [
  ['', '', ''],
  ['тысяча', 'тысячи', 'тысяч'],
  ['миллион', 'миллиона', 'миллионов'],
  ['миллиард', 'миллиарда', 'миллиардов'],
] as const;

/** 450 000 → «четыреста пятьдесят тысяч»; дробная часть — «и 50/100». Валюта — в тексте документа. */
export function sumInWords(sum: number): string | null {
  const cents = Math.round(sum * 100);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents >= 1e14) return null;
  let rest = Math.floor(cents / 100);
  const words: string[] = [];
  for (let scale = 0; rest > 0; scale += 1, rest = Math.floor(rest / 1000)) {
    const part = rest % 1000;
    if (part === 0) continue;
    const under = part % 100;
    const last = under < 20 ? under : under % 10;
    const one = scale === 1 && last === 1 ? 'одна' : scale === 1 && last === 2 ? 'две' : null;
    const form = last === 1 ? 0 : last >= 2 && last <= 4 ? 1 : 2;
    words.unshift(
      ...[
        part >= 100 ? HUNDREDS[Math.floor(part / 100) - 1]! : '',
        under >= 20 ? TENS[Math.floor(under / 10) - 2]! : '',
        last > 0 ? (one ?? UNITS[last]!) : '',
        SCALES[scale]![form],
      ].filter(Boolean),
    );
  }
  const fraction = cents % 100;
  return `${words.join(' ') || 'ноль'}${fraction > 0 ? ` и ${String(fraction).padStart(2, '0')}/100` : ''}`;
}
