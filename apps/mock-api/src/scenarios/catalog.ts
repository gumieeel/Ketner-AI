/**
 * Словарь сценариев (docs/CORE_V3.md, раздел 2): события, что о них известно, и какие подключения
 * нужны. Из этого словаря собирается сценарий; ничего другого в нём быть не может.
 *
 * Что из словаря уже умеет исполнитель, здесь не записано: это определяется тем, для чего есть
 * обработчик, а не отметкой, которую надо не забыть поменять.
 */

import type { Language } from '../types.js';

export type Localized = Record<Language, string>;

export const FIELD_TYPES = ['text', 'number', 'money', 'date', 'phone', 'email', 'choice'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const EVENT_TYPES = [
  'form.submitted',
  'chat.started',
  'lead.created',
  'letter.received',
  'time.scheduled',
  'booking.created',
  'booking.upcoming',
  'booking.missed',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface EventField {
  type: FieldType;
  label: Localized;
}

export interface EventDefinition {
  /** Клиент, с которым можно вести разговор. */
  conversation: boolean;
  /** Человек, которому можно написать (в том числе черновик письма). */
  customer: boolean;
  /** Что известно в момент события. */
  fields: Readonly<Record<string, EventField>>;
}

const field = (type: FieldType, ru: string, en: string): EventField => ({
  type,
  label: { ru, en },
});

const NAME = field('text', 'имя', 'name');
const CONTACT = field('text', 'контакт', 'contact');
const QUESTION = field('text', 'вопрос', 'question');
const BOOKING_FIELDS = {
  name: NAME,
  contact: CONTACT,
  service: field('text', 'услуга', 'service'),
  starts_at: field('date', 'время визита', 'visit time'),
};

export const EVENTS: Readonly<Record<EventType, EventDefinition>> = {
  'form.submitted': {
    conversation: true,
    customer: true,
    fields: {
      name: NAME,
      contact: CONTACT,
      question: QUESTION,
      page: field('text', 'страница', 'page'),
    },
  },
  'chat.started': {
    conversation: true,
    customer: true,
    fields: {
      name: NAME,
      question: field('text', 'первое сообщение', 'first message'),
      channel: field('text', 'канал', 'channel'),
    },
  },
  'lead.created': {
    conversation: true,
    customer: true,
    fields: { name: NAME, contact: CONTACT, question: QUESTION },
  },
  'letter.received': {
    conversation: false,
    customer: true,
    fields: {
      name: field('text', 'отправитель', 'sender'),
      contact: field('email', 'почта отправителя', 'sender email'),
      subject: field('text', 'тема', 'subject'),
      summary: field('text', 'суть письма', 'summary'),
    },
  },
  'time.scheduled': {
    conversation: false,
    customer: false,
    fields: {
      conversations: field('number', 'разговоров за день', 'conversations today'),
      leads: field('number', 'заявок за день', 'leads today'),
      bookings: field('number', 'записей за день', 'bookings today'),
      waiting: field('number', 'ждут вас', 'waiting for you'),
    },
  },
  'booking.created': { conversation: false, customer: true, fields: BOOKING_FIELDS },
  'booking.upcoming': { conversation: false, customer: true, fields: BOOKING_FIELDS },
  'booking.missed': { conversation: false, customer: true, fields: BOOKING_FIELDS },
};

/** Подключения, которые просит экран «Подключите»: только те, что нужны шагам. */
export const CONNECTION_IDS = [
  'site_form',
  'customer_chat',
  'mailbox',
  'booking',
  'google_sheet',
  'crm',
  'owner_notice',
] as const;
export type ConnectionId = (typeof CONNECTION_IDS)[number];
