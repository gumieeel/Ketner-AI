/**
 * Возврат клиентов и допродажа (docs/SKILLS_V4.md, 2.4): кому из прошлых клиентов написать и какими
 * словами. Без базы и модели. Отправляет владелец, каждое сообщение отдельно (nudges.ts).
 */

import type { Language } from '../types.js';
import { units, callName } from './words.js';

const DAY = 24 * 60 * 60_000;
export const WINBACK_PER_DAY = 3;
/** Одному человеку — не чаще, чем бы ни кончилось прошлое предложение. */
export const WINBACK_EVERY_DAYS = 30;
export const WINBACK_DAYS = 45;
/** Дальше записи не хранятся (worker/runtime.ts, BOOKING_RETENTION_DAYS). */
export const WINBACK_DAYS_MAX = 150;
export const PAIRS_MAX = 10;
export const SERVICE_MAX = 80;
/** Сколько дней после срока пара ещё к месту. */
const PAIR_WINDOW_DAYS = 30;

/** «После стрижки через 30 дней — окрашивание». */
export interface ServicePair {
  after: string;
  days: number;
  offer: string;
}
export interface WinbackSettings {
  enabled: boolean;
  /** «Давно не был» — столько дней. */
  days: number;
  pairs: ServicePair[];
  /** Когда владелец подтвердил согласие клиентов; `null` — выключено. */
  consentAt: string | null;
}

/** `back` — давно не был; `more` — после услуги предложить другую. */
export type WinbackReason = 'back' | 'more';
export const isWinback = (reason: string): reason is WinbackReason =>
  reason === 'back' || reason === 'more';

export interface PastCustomer {
  agentId: string;
  visitorId: string;
  /** Последний разговор: в него и пишем. */
  conversationId: string;
  name: string | null;
  contact: string | null;
  contactKey: string | null;
  /** Писать нельзя или незачем: просил не писать, записан, идёт сделка, недавно писали. */
  blocked: boolean;
  /** Прошедшие визиты; `service: null` — оплаченная сделка без записи. */
  visits: Array<{ booking: string | null; service: string | null; at: string }>;
}

export interface Winback {
  person: PastCustomer;
  reason: WinbackReason;
  visit: PastCustomer['visits'][number];
  offer: string | null;
}

const plain = (value: string) =>
  value.toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim();
/** «Стрижка» подходит к «Женская стрижка». */
const isService = (service: string | null, wanted: string) =>
  service !== null && plain(service).includes(plain(wanted));

function winbackOf(person: PastCustomer, settings: WinbackSettings, now: number): Winback | null {
  const visits = person.visits.toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const last = visits[0];
  if (!last || person.blocked) return null;
  const age = ({ at }: { at: string }) => Math.floor((now - Date.parse(at)) / DAY);
  for (const { after, days, offer } of settings.pairs) {
    const index = visits.findIndex(({ service }) => isService(service, after));
    const visit = visits[index];
    if (!visit || age(visit) < days || age(visit) >= days + PAIR_WINDOW_DAYS) continue;
    // Предложенное уже сделали — тогда же или позже.
    if (visits.slice(0, index + 1).some(({ service }) => isService(service, offer))) continue;
    return { person, reason: 'more', visit, offer };
  }
  return age(last) >= settings.days ? { person, reason: 'back', visit: last, offer: null } : null;
}

/**
 * Кому предложить: недавние визиты — первыми. Один человек в двух чатах — одна строка, а запрет в
 * одном чате действует и на другой с тем же контактом.
 */
export function pickWinbacks(
  people: readonly PastCustomer[],
  settings: WinbackSettings,
  now: number,
): Winback[] {
  if (!settings.enabled || settings.consentAt === null) return [];
  const taken = new Set(people.flatMap((item) => (item.blocked ? (item.contactKey ?? []) : [])));
  return people
    .flatMap((person) => winbackOf(person, settings, now) ?? [])
    .toSorted((a, b) => Date.parse(b.visit.at) - Date.parse(a.visit.at))
    .filter(({ person: { contactKey } }) => {
      if (contactKey === null) return true;
      if (taken.has(contactKey)) return false;
      taken.add(contactKey);
      return true;
    });
}

const oneLine = (value: string) => value.replace(/\s+/gu, ' ').trim().slice(0, SERVICE_MAX);
const dayName = (at: string, timeZone: string, language: Language) =>
  new Intl.DateTimeFormat(language === 'en' ? 'en-GB' : 'ru-RU', {
    day: 'numeric',
    month: 'long',
    timeZone,
  }).format(new Date(at));

/** Почему человек в списке — владельцу; не экранировано. */
export function winbackWhy({ reason, visit, offer }: Winback, timeZone: string, now: number) {
  const ago = units(Math.floor((now - Date.parse(visit.at)) / DAY), ['день', 'дня', 'дней']);
  const day = dayName(visit.at, timeZone, 'ru');
  return reason === 'back'
    ? `Давно не был: последний раз ${day}, ${ago} назад.`
    : `${visit.service ?? ''} — ${day}, ${ago} назад. Можно предложить: ${offer}.`;
}

/** Текст клиенту: без цен и обещаний, с простым способом отказаться. */
export function winbackText(
  { person, visit, offer }: Winback,
  timeZone: string,
  language: Language,
): string {
  const name = callName(person.name);
  const day = dayName(visit.at, timeZone, language);
  const service = visit.service ? oneLine(visit.service) : null;
  if (language === 'en') {
    return [
      name ? `Hello, ${name}!` : 'Hello!',
      service ? `You visited us on ${day}: ${service}.` : `You were with us on ${day}.`,
      offer
        ? `Would you like to book: ${oneLine(offer)}? Tell us which day suits you.`
        : 'Would you like to come again? Tell us which day suits you.',
      'If you do not want such messages, reply “stop”.',
    ].join(' ');
  }
  return [
    name ? `Здравствуйте, ${name}!` : 'Здравствуйте!',
    service ? `Вы были у нас ${day}: ${service}.` : `Вы обращались к нам ${day}.`,
    offer
      ? `Хотите записаться на услугу «${oneLine(offer)}»? Напишите, какой день вам удобен.`
      : 'Хотите прийти снова? Напишите, какой день вам удобен.',
    'Если такие сообщения не нужны, ответьте «не пишите».',
  ].join(' ');
}
