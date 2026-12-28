/**
 * Присланный документ (docs/SKILLS_V4.md, 3.2 и 4.1): поля и строка словами. Без базы и модели. Текст
 * из документа чужой: только данные, в сообщениях бота экранирован.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import { dealText } from './deals.js';
import { dateText, type Category } from './ledger.js';
import { moneyText } from './money.js';

export const PAPER_KINDS = ['receipt', 'invoice', 'waybill', 'act', 'contract', 'other'] as const;
export type PaperKind = (typeof PAPER_KINDS)[number];
export const PAPER_KIND_NAME: Record<PaperKind, string> = {
  receipt: 'Чек',
  invoice: 'Счёт',
  waybill: 'Накладная',
  act: 'Акт',
  contract: 'Договор',
  other: 'Документ',
};

/** Поля, которые ИИ мог прочитать неуверенно. */
export const PAPER_FIELDS = ['amount', 'date', 'due', 'number', 'counterparty'] as const;
export type PaperField = (typeof PAPER_FIELDS)[number];
const DOUBT: Record<PaperField, string> = {
  amount: 'сумма',
  date: 'дата',
  due: 'срок оплаты',
  number: 'номер',
  counterparty: 'от кого',
};

export const COUNTERPARTY_MAX = 200;
export const DOC_NUMBER_MAX = 60;
export const ITEMS_MAX = 20;
export const ITEM_NAME_MAX = 80;

export interface PaperItem {
  name: string;
  /** Сумма строки, а не цена штуки. */
  sum: number | null;
}

/** Что прочитано с листа. */
export interface PaperFields {
  kind: PaperKind;
  counterparty: string | null;
  number: string | null;
  docDate: string | null;
  dueOn: string | null;
  amount: number | null;
  /** `null` вместе с суммой — валюты на листе нет: берём валюту бизнеса. */
  currency: string | null;
  items: PaperItem[];
  /** Прочитано неуверенно: владелец сверит с листом. */
  unsure: PaperField[];
  /** Куда отнести расход. */
  category: Category;
}

export type PaperStatus = 'review' | 'saved' | 'dismissed';
export interface Paper extends PaperFields {
  id: string;
  userId: string;
  status: PaperStatus;
  source: 'telegram' | 'web';
  telegramFileId: string | null;
  /** В Telegram это файл, а не фото: присылают их по-разному. */
  pdf: boolean;
  dealId: string | null;
  createdAt: string;
}

const safe = (value: string, max: number) => escapeHtml(dealText(value, max) ?? '');

/** «Счёт № 118 от 12 января · ТОО «Пример» · 184 000 ₸ · оплатить до 20 января», экранировано. */
export function paperLine(paper: PaperFields, today: string): string {
  const { kind, number, docDate, counterparty, amount, currency, dueOn } = paper;
  return [
    [
      PAPER_KIND_NAME[kind],
      ...(number ? [`№ ${safe(number, 40)}`] : []),
      ...(docDate ? [`от ${dateText(docDate, today)}`] : []),
    ].join(' '),
    ...(counterparty ? [safe(counterparty, 80)] : []),
    ...(amount !== null && currency ? [moneyText(amount, currency)] : []),
    ...(dueOn ? [`оплатить до ${dateText(dueOn, today)}`] : []),
  ].join(' · ');
}

/** «Проверьте: сумма, дата — прочитал неуверенно.»; всё ясно — `null`. */
export function doubtLine({ unsure }: Pick<PaperFields, 'unsure'>): string | null {
  if (unsure.length === 0) return null;
  return `⚠️ Проверьте: ${unsure.map((field) => DOUBT[field]).join(', ')} — прочитано неуверенно.`;
}
