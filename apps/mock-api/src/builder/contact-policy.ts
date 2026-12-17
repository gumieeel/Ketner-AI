/**
 * Когда бот показывает форму заявки — правила на сервере, не только в промпте.
 *
 * 1. Сначала ответ по данным владельца; форма — только когда действительно нужен человек.
 * 2. Не больше одного раза за разговор. Дальше, если снова нужен человек, — одно предложение,
 *    что контакт можно оставить кнопкой «Оставить заявку» (форма свёрнута); новой формы нет.
 * 3. Снова — только когда посетитель сам просит человека, хочет заказать или записаться.
 * 4. Никогда после того, как посетитель уже оставил заявку в этом разговоре: заявка уже у владельца.
 *
 * Модель решает «нужен человек» (метка [[CONTACT]] или инструмент offer_contact); показать ли
 * форму на самом деле, решает `decideContact` по состоянию разговора из базы.
 */

import type { Language } from '../types.js';

export interface ContactState {
  /** В этом разговоре форма уже показывалась (ответ бота с offerContact). */
  formShown: boolean;
  /** Посетитель уже оставил заявку из этого разговора. */
  leadLeft: boolean;
}

export const NO_CONTACT_STATE: ContactState = { formShown: false, leadLeft: false };

export type ContactNote = 'use_button' | 'lead_sent';

export interface ContactDecision {
  offerContact: boolean;
  /** Что сказать вместо новой формы. */
  note: ContactNote | null;
}

/**
 * Посетитель сам просит человека, хочет заказать, купить, записаться или забронировать. Только по
 * его словам — не по решению модели: это правило снимает ограничение «один раз за разговор».
 */
const EXPLICIT_RU =
  /(человек|живым|оператор|менеджер|сотрудник|администратор|позвон|перезвон|связаться|свяжитесь|заказ|оформ|купить|куплю|запис|запиш|бронир|заброн|резерв)/i;
const EXPLICIT_EN =
  /\b(human|person|operator|manager|agent|staff|someone|call me|call back|order|book|booking|reserve|reservation|appointment|buy|purchase)\b/i;

export function asksForPersonOrOrder(text: string): boolean {
  return EXPLICIT_RU.test(text) || EXPLICIT_EN.test(text);
}

/**
 * Текст ответа сам передаёт вопрос человеку («уточнит администратор», «a staff member can help»,
 * «оставьте контакт»). Путь платформы: модель так написала, но offer_contact не вызвала — без
 * этой проверки клиенту обещан сотрудник, а формы для контакта нет. Форму всё равно решает
 * `decideContact`.
 */
const HANDOFF_RU =
  /((уточн|подскаж|помож|свяж|ответ|расскаж|сориентир|подбер)\p{L}*\s+(вам\s+)?(наш\p{L}*\s+)?(сотрудник|администратор|менеджер|мастер|специалист|врач|оператор))|((сотрудник|администратор|менеджер|мастер|специалист|оператор)\p{L}*\s+(салона\s+|клиники\s+|студии\s+)?(уточн|подскаж|помож|свяж|ответ|сориентир|подбер))|(оставьте[^.!?\n]{0,40}(контакт|телефон|номер|заявк))/iu;
const HANDOFF_EN =
  /(\b(staff member|our staff|our team|a manager|the manager|an administrator|the administrator|a stylist|a specialist|someone from)\b[^.!?\n]{0,40}\b(can|will|would)\s+(be\s+(happy|glad)\s+to\s+)?(help|clarify|confirm|advise|get back|contact|discuss))|(\bleave (your|a|us your) (contact|phone|number|details|request)\b)/i;

/**
 * Роль упомянута в обычном ответе, а не как передача вопроса: «администратор поможет вам на месте»,
 * «администратор ответит на звонок с 9 до 18», «поможет выбрать номинал», «at the front desk».
 * Такое предложение не передаёт вопрос, если в ответе нет признака незнания (`UNKNOWN_*`).
 */
const NEUTRAL_RU =
  /(на месте|в салоне|в клинике|в студии|в сервисе|при визите|когда (вы )?придёте|в часы работы|в рабочее время|выбрать (номинал|сертификат)|с \d{1,2}([:.]\d{2})? до \d)/iu;
const NEUTRAL_EN =
  /\b(on site|in person|at the (studio|salon|clinic|front desk|reception)|during (our )?opening hours|from \d{1,2}(:\d{2})?( ?[ap]m)? (to|until) \d)/i;
/**
 * Предложение откладывает недостающий факт или запись («точную цену подскажет администратор в
 * салоне», «поможет записаться», «help you choose a time»): нейтральная примета его не спасает.
 * Телефон («по телефону», «by phone») в нейтральные приметы не входит по той же причине.
 */
const DEFERRED_RU =
  /(цен|стоимост|точн|запис|свободн\p{L}*\s+(врем|окн|слот|дат)|удобн\p{L}*\s+(врем|дат|день))/iu;
const DEFERRED_EN = /\b(price|cost|exact|book|booking|appointment|a time|slot|date)\b/i;
/** Признак, что ответа в данных нет и вопрос правда уходит человеку. */
const UNKNOWN_RU =
  /(уточн|свяж|оставьте|перезвон|нет в (моих )?данных|в моих данных нет|не знаю|не могу (сказать|подсказать|ответить)|нет информации|не указан)/iu;
const UNKNOWN_EN =
  /\b(clarify|confirm|get back|contact you|leave (your|a|us your)|don['’]t (have|know)|do not (have|know)|not sure|isn['’]t listed|not listed|no information)\b/i;

export function handsOverInText(text: string): boolean {
  const unknown = UNKNOWN_RU.test(text) || UNKNOWN_EN.test(text);
  return text.split(/(?<=[.!?\n])\s+/u).some((sentence) => {
    if (!HANDOFF_RU.test(sentence) && !HANDOFF_EN.test(sentence)) return false;
    const neutral =
      (NEUTRAL_RU.test(sentence) || NEUTRAL_EN.test(sentence)) &&
      !DEFERRED_RU.test(sentence) &&
      !DEFERRED_EN.test(sentence);
    return !neutral || unknown;
  });
}

/** Показать ли форму, если модель (или сервер при сбое) считает, что нужен человек. */
export function decideContact(
  wantsOffer: boolean,
  state: ContactState,
  visitorText: string,
): ContactDecision {
  if (!wantsOffer) return { offerContact: false, note: null };
  if (state.leadLeft) return { offerContact: false, note: 'lead_sent' };
  if (!state.formShown || asksForPersonOrOrder(visitorText)) {
    return { offerContact: true, note: null };
  }
  return { offerContact: false, note: 'use_button' };
}

export function contactNoteText(note: ContactNote, language: Language): string {
  if (note === 'lead_sent') {
    return language === 'en'
      ? 'Your request is already with the owner, and they will contact you.'
      : 'Ваша заявка уже у владельца — с вами свяжутся.';
  }
  return language === 'en'
    ? 'You can leave your contact with the "Leave a request" button, and you will get a reply.'
    : 'Оставить контакт можно кнопкой «Оставить заявку» — вам ответят.';
}

/** Ответ уже просит оставить контакт: «оставьте контакт», кнопка «Оставить заявку», «leave your contact». */
const ASKS_CONTACT =
  /оставить заявку|оставьте[^.!?\n]{0,40}(контакт|телефон|номер|заявк)|leave a request|\bleave (your|a|us your) (contact|phone|number|details|request)\b/iu;

/**
 * Модель уже сказала то же своими словами: попросила оставить контакт или сказала, что заявка уже
 * у владельца. Тогда фраза не дописывается — иначе клиент читает одну просьбу дважды.
 */
function alreadySaysNote(text: string, note: ContactNote): boolean {
  if (note === 'use_button') return ASKS_CONTACT.test(text);
  return /заявк\p{L}*\s+уже\s+у\s+владельц|already with the owner/iu.test(text);
}

/** Ответ бота с одной фразой вместо новой формы (без повтора, если модель уже так сказала). */
export function applyContactNote(
  text: string,
  note: ContactNote | null,
  language: Language,
): string {
  if (!note) return text;
  const sentence = contactNoteText(note, language);
  if (text.includes(sentence) || alreadySaysNote(text, note)) return text;
  return text.trim() ? `${text.trim()}\n\n${sentence}` : sentence;
}

/**
 * Строка для промпта о состоянии разговора: модель не предлагает форму второй раз и не просит
 * контакт после заявки. Сервер всё равно проверяет это сам (`decideContact`).
 */
export function contactStateInstructions(
  state: ContactState,
  language: Language,
  marker: string,
): string {
  const en = language === 'en';
  if (state.leadLeft) {
    return en
      ? `\nThis conversation: the customer has already left a request. Do not offer the form (${marker}) or ask for a contact again; if a person is needed, say the request is already with the owner.`
      : `\nЭтот разговор: посетитель уже оставил заявку. Не предлагай форму (${marker}) и не проси контакт снова; если нужен человек — скажи, что заявка уже у владельца.`;
  }
  if (state.formShown) {
    return en
      ? `\nThis conversation: the contact form has already been shown. Do not offer it again (${marker}) unless the customer asks for a person or wants to order or book; if a person is needed, say in one sentence that the contact can be left with the "Leave a request" button.`
      : `\nЭтот разговор: форма заявки уже показана. Не предлагай её снова (${marker}), если посетитель сам не просит человека, заказ или запись; если нужен человек — одним предложением скажи, что контакт можно оставить кнопкой «Оставить заявку».`;
  }
  return '';
}
