/**
 * «Кто должен» (docs/SKILLS_V4.md, 3.3): сколько осталось оплатить и что просрочено. Считает код, без
 * базы и модели; текст клиенту — тоже код: сумма и срок в нём всегда те, что в Ketner.
 */

import { dealsNamed } from './deal-commands.js';
import { dateText } from './ledger.js';
import { moneyText } from './money.js';
import { callName, units } from './words.js';
import type { Language } from '../types.js';

export interface DebtInvoice {
  id: string;
  number: string;
  amount: number;
  currency: string;
  dueOn: string | null;
}
export interface DebtFacts {
  dealId: string | null;
  customer: string | null;
  title: string | null;
  contact: string | null;
  /** Клиент просил не писать. */
  stopped: boolean;
  /** Сумма сделки в «Договорились»; на других этапах долга без счёта нет. */
  agreed: { amount: number; currency: string } | null;
  invoices: DebtInvoice[];
  /** Приходы по сделке: убранные не платят, но в номер следующей записи входят. */
  incomes: Array<{ amount: number; currency: string; voided: boolean }>;
}

export interface Debt {
  /** Сделка, а без неё — счёт. */
  key: string;
  dealId: string | null;
  customer: string | null;
  title: string | null;
  contact: string | null;
  stopped: boolean;
  /** Осталось оплатить. */
  left: number;
  paid: number;
  currency: string;
  /** Неоплаченные счета, сначала с ранним сроком. */
  invoices: Array<{ number: string; dueOn: string | null }>;
  /** Срок самого раннего неоплаченного счёта. */
  dueOn: string | null;
  /** Сколько из этого уже просрочено. */
  overdue: number;
  /** Сколько приходов по сделке записано, вместе с убранными. */
  records: number;
}

const cents = (value: number) => Math.round(value * 100) / 100;

/** `null` — не должен. Приходы закрывают счета по очереди: сначала с ранним сроком. */
export function debtOf(facts: DebtFacts, today: string): Debt | null {
  // Счета в разных валютах не складываем: считаем по валюте последнего.
  const currency = facts.invoices.at(-1)?.currency ?? facts.agreed?.currency;
  if (!currency) return null;
  const invoices = facts.invoices
    .filter((item) => item.currency === currency)
    .sort((a, b) => (a.dueOn ?? '9999').localeCompare(b.dueOn ?? '9999'));
  const paid = facts.incomes
    .filter((item) => !item.voided && item.currency === currency)
    .reduce((sum, item) => cents(sum + item.amount), 0);
  let rest = paid;
  const open = invoices.flatMap(({ number, dueOn, amount }) => {
    const covered = Math.min(rest, amount);
    rest = cents(rest - covered);
    const left = cents(amount - covered);
    return left > 0 ? [{ number, dueOn, left }] : [];
  });
  const left =
    invoices.length > 0
      ? open.reduce((sum, item) => cents(sum + item.left), 0)
      : cents(facts.agreed!.amount - paid);
  if (left <= 0) return null;
  const late = open.filter(({ dueOn }) => dueOn !== null && dueOn < today);
  return {
    key: facts.dealId ?? invoices[0]!.id,
    dealId: facts.dealId,
    customer: facts.customer,
    title: facts.title,
    contact: facts.contact,
    stopped: facts.stopped,
    left,
    paid,
    currency,
    invoices: open.map(({ number, dueOn }) => ({ number, dueOn })),
    dueOn: open[0]?.dueOn ?? null,
    overdue: late.reduce((sum, item) => cents(sum + item.left), 0),
    records: facts.incomes.length,
  };
}

/** Сначала просроченные, давние выше; затем — по сумме. */
export function sortDebts(debts: readonly Debt[]): Debt[] {
  const rank = (debt: Debt) => (debt.overdue > 0 ? 0 : 1);
  return [...debts].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (rank(a) === 0 ? a.dueOn!.localeCompare(b.dueOn!) : 0) ||
      b.left - a.left ||
      a.key.localeCompare(b.key),
  );
}

export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** «просрочено на 3 дня», «срок 18 января», «без срока». */
export function dueText(debt: Pick<Debt, 'dueOn' | 'overdue'>, today: string): string {
  if (debt.dueOn === null) return 'без срока';
  if (debt.overdue > 0) {
    return `просрочено на ${units(daysBetween(debt.dueOn, today), ['день', 'дня', 'дней'])}`;
  }
  return debt.dueOn === today ? 'срок сегодня' : `срок ${dateText(debt.dueOn, today)}`;
}

/** Напоминать рано, пока срок не прошёл. */
export const canRemind = (debt: Pick<Debt, 'dueOn' | 'overdue'>) =>
  debt.overdue > 0 || debt.dueOn === null;

/** Сумма, о которой напоминаем: просроченная часть, а без срока — весь долг. */
export const askedSum = (debt: Debt) => (debt.overdue > 0 ? debt.overdue : debt.left);

/** Напоминание клиенту. Ни угроз, ни пеней: только сумма, счёт и срок. */
export function reminderText(debt: Debt, today: string, language: Language): string {
  const who = callName(debt.customer);
  const sum = moneyText(askedSum(debt), debt.currency);
  // Номер и срок называем, только когда счёт один: иначе сумма складывается из нескольких.
  const late = debt.invoices.filter(({ dueOn }) => debt.overdue === 0 || (dueOn ?? '9') < today);
  const invoice = late.length === 1 ? late[0]! : null;
  if (language === 'en') {
    const due =
      invoice?.dueOn &&
      `, due ${new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${invoice.dueOn}T00:00:00Z`))}`;
    return `${who ? `Hello, ${who}!` : 'Hello!'} A quick reminder about the payment: ${sum}${invoice ? `, invoice No. ${invoice.number}` : ''}${due ?? ''}. If you have already paid, please let us know and we will check.`;
  }
  const due = invoice?.dueOn ? `, срок был ${dateText(invoice.dueOn, today)}` : '';
  return `${who ? `Здравствуйте, ${who}!` : 'Здравствуйте!'} Напоминаем об оплате: ${sum}${invoice ? ` по счёту № ${invoice.number}` : ''}${due}. Если уже оплатили, напишите нам — проверим.`;
}

const ASKS =
  /(?:^|[^\p{L}])(?:кто|сколько)\s(?:[\p{L}-]+\s){0,3}?(?:долж(?:ен|на|ны)|задолжал\p{L}*|не\s(?:о|за|до)плати\p{L}*)|(?:^|[^\p{L}])(?:должник\p{L}*|долги|дебитор\p{L}*|неоплаченн\p{L}+\s(?:счет\p{L}*|сделк\p{L}*)|кім\s(?:[\p{L}]+\s)?қарыз|қарыздар\p{L}*)|\bwho\s(?:still\s)?owes?\b|\bunpaid\s(?:invoices?|deals?)\b/iu;
/** «Кому я должен», «сколько мы должны поставщику» — это долги владельца, их не считаем. */
const OWN =
  /(?:^|[^\p{L}])(?:кому|я|мы|поставщик\p{L}*|аренд\p{L}*)(?:[^\p{L}]|$)|\bdo\s(?:i|we)\sowe\b/iu;

/** Вопрос «кто мне должен»; с числом — это уже запись, а не вопрос. */
export const asksDebts = (message: string): boolean => {
  const text = message.replaceAll('ё', 'е').replaceAll('Ё', 'Е');
  return ASKS.test(text) && !OWN.test(text) && !/\d/u.test(text);
};

/** «Сколько должен Марат?» — только он; имени нет или такого нет — все. */
export function debtsNamed(debts: readonly Debt[], message: string): readonly Debt[] {
  const named = dealsNamed(
    debts.map((debt) => ({ debt, customerName: debt.customer })),
    message,
  );
  return named.length > 0 ? named.map(({ debt }) => debt) : debts;
}
