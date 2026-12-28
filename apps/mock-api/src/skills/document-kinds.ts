/**
 * КП, счёт, акт (docs/SKILLS_V4.md, 4.2–4.3): чем они отличаются в боте, в PDF и по ссылке. Тексты
 * счёта и акта — стандартные или владельца; договора без его шаблона нет.
 */

import type { DealStage } from './deals.js';
import { LINES_MARK, asksOffer } from './offers.js';
import type { OutgoingKind } from './outgoing-store.js';

export interface DocumentKind {
  /** «КП № 3». */
  short: string;
  title: string;
  /** Сколько дней действует предложение или ждёт оплата; `null` — срока нет. */
  days: number | null;
  /** Строка под документом; `%` — срок. */
  footer: string;
  /** Имя файла. */
  file: string;
  /** Этап сделки после «Готово»; `null` — не меняется. */
  stage: DealStage | null;
  /** Стандартный текст; у КП его пишет модель. */
  body: string | null;
}

const SIGN = '________________________';
export const DOCUMENTS: Record<OutgoingKind, DocumentKind> = {
  offer: {
    short: 'КП',
    title: 'Коммерческое предложение',
    days: 14,
    footer: 'Предложение действует до %',
    file: 'KP',
    stage: 'offered',
    body: null,
  },
  invoice: {
    short: 'Счёт',
    title: 'Счёт на оплату',
    days: 5,
    footer: 'Оплатить до %',
    file: 'Schet',
    stage: 'agreed',
    body: LINES_MARK,
  },
  act: {
    short: 'Акт',
    title: 'Акт выполненных работ',
    days: null,
    footer: '',
    file: 'Akt',
    stage: null,
    body: `${LINES_MARK}\n\nРаботы выполнены, услуги оказаны.\n\nИсполнитель: ${SIGN}\n\nЗаказчик: ${SIGN}`,
  },
  contract: {
    short: 'Договор',
    title: 'Договор',
    days: null,
    footer: '',
    file: 'Dogovor',
    stage: null,
    body: null,
  },
};

export const longDay = (day: string) =>
  new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${day}T00:00:00Z`),
  );

/** Что делают из готового документа одной кнопкой. */
export const NEXT_DOCUMENT: Partial<Record<OutgoingKind, OutgoingKind>> = {
  offer: 'invoice',
  invoice: 'act',
};

const MAKE =
  '(?:выстав(?:и|ите|ить|им|ляй)|с?дела(?:й|йте|ть|ем)|состав(?:ь|ьте|ить|им)|подготов(?:ь|ьте|ить|им)|созда(?:й|йте|ть)|оформи(?:|те|ть)|сформиру(?:й|йте)|выпиш(?:и|ите|ем)|make|prepare|draft|create|issue)';
/** «Сделай напоминание об оплате счёта» — другое дело. */
const OTHER =
  '(?!(?:после|про|об?|по|во?|к|от|из|если|когда)(?!\\p{L})|(?:напомин|сценари|рассыл|отправ|скидк))';
const NOT = '(?<!(?<!\\p{L})не\\s+(?:(?:надо|нужно)\\s+)?)';
const asking = (noun: string) =>
  new RegExp(
    [
      `${NOT}(?<!\\p{L})${MAKE}(?:[\\s,]+${OTHER}[^\\s,]+){0,5}?[\\s,]+${noun}`,
      `${NOT}(?<!\\p{L})(?:нуж(?:ен|на)|надо|хочу)(?:\\s+(?:новый|мне|нам))?\\s+${noun}`,
      `(?<!\\p{L})${noun}(?:\\s+[^\\s,]+){0,4}\\s+${NOT}(?:жаса\\p{L}*|дайында\\p{L}*|шығар\\p{L}*|сделай|выстави|нужен)(?!\\p{L})`,
    ].join('|'),
    'iu',
  );
// Счёт-фактуру и ЭСФ не делаем, акт сверки и счёт в банке — не эти документы.
const INVOICE = asking(
  '(?:сч[её]т|шот|invoice)(?![-\\p{L}])(?!\\s*[-–]?\\s*фактур)(?!\\s+в\\s+банк)',
);
const ACT = asking('(?:акт|act)(?!\\p{L})(?!\\s+сверк)');
const CONTRACT = asking('(?:договор|контракт|келісімшарт|contract|agreement)(?!\\p{L})');

/** Какой документ просят сделать; `null` — фраза о другом. */
export function asksDocument(message: string): OutgoingKind | null {
  if (asksOffer(message)) return 'offer';
  if (/(?<!\p{L})напомн/iu.test(message)) return null;
  if (INVOICE.test(message)) return 'invoice';
  if (ACT.test(message)) return 'act';
  return CONTRACT.test(message) ? 'contract' : null;
}

/** Есть ли в реквизитах, куда платить: длинный номер счёта, IBAN или карта. */
export const canBePaid = (details: string): boolean =>
  /(?<![\p{L}\d])[A-Z]{2}\d{2}[\dA-Z ]{10,}|\d(?:[ -]?\d){14,}/iu.test(details) ||
  /kaspi|каспи|сбп|перевод/iu.test(details);
