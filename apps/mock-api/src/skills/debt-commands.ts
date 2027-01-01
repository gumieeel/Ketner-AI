/**
 * «Кто мне должен?» в боте Ketner (docs/SKILLS_V4.md, 3.3): список, карточка должника, «Оплатил» и
 * напоминание. Вопрос узнаёт код, модель не нужна. Клиенту — только через предложение с кнопкой
 * (nudges.ts).
 */

import { ledgerFull, planReply } from './plan.js';
import { escapeHtml } from '../builder/lead-notify.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import type { DebtStore } from './debt-store.js';
import { debtSource } from './debt-store.js';
import { canRemind, debtOf, debtsNamed, dueText, sortDebts, type Debt } from './debts.js';
import { paidButton, entryButtons } from './ledger-commands.js';
import type { DealStore } from './deal-store.js';
import { dealText, type Deal } from './deals.js';
import { entryLine, type LedgerEntry } from './ledger.js';
import type { LedgerStore } from './ledger-store.js';
import { moneyText } from './money.js';
import type { Nudges } from './nudges.js';

export const DEBT_BUTTON = 'cm:u:';
const LINES = 15;
const CARDS = 8;

export interface DebtCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => Pick<DebtStore, 'facts' | 'incomes'> | null;
  ledger: () => Pick<LedgerStore, 'add'> | null;
  deals: () => Pick<DealStore, 'get'> | null;
  nudges: () => Pick<Nudges, 'remind'>;
  link: (path: string) => CommandButton[];
  /** Сколько ещё записей можно сделать в этом месяце (plan.ts); нет — без предела. */
  ledgerRoom?: (userId: string) => Promise<number>;
}

const safe = (value: string | null, max: number) => escapeHtml(dealText(value, max) ?? '');
const rows = (...buttons: CommandButton[][]) => buttons.filter((row) => row.length > 0);
const press = (what: string, key: string, value?: number) =>
  `${DEBT_BUTTON}${what}:${key}${value === undefined ? '' : `:${value}`}`;
const nameOf = (debt: Debt, max: number) =>
  dealText(debt.customer ?? debt.title, max) ?? `Счёт № ${debt.invoices[0]?.number ?? ''}`;
type Payable = Pick<Debt, 'key' | 'dealId' | 'customer' | 'title' | 'currency' | 'records'>;
const PAID: CommandReply = { html: 'Здесь уже всё оплачено.', buttons: [] };

export class DebtCommands {
  constructor(private readonly deps: DebtCommandsDeps) {}

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null;
  }

  async all(userId: string, today: string): Promise<Debt[]> {
    const facts = (await this.deps.store()?.facts(userId)) ?? [];
    return sortDebts(facts.flatMap((item) => debtOf(item, today) ?? []));
  }

  async of(userId: string, key: string, today: string): Promise<Debt | null> {
    const [facts] = (await this.deps.store()?.facts(userId, key)) ?? [];
    return facts ? debtOf(facts, today) : null;
  }

  async list(userId: string, message: string, today: string): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    const every = await this.all(userId, today);
    const debts = debtsNamed(every, message);
    const [only] = debts;
    if (!only) {
      return {
        html: 'Никто не должен. 👌\n\nСюда попадают сделки в «Договорились» и готовые счета, пока по ним не записан приход.',
        buttons: rows(this.deps.link('/sales')),
      };
    }
    if (debts.length === 1) return this.card(only, today);
    const lines = debts
      .slice(0, LINES)
      .map(
        (debt) =>
          `• ${escapeHtml(nameOf(debt, 60))} — ${moneyText(debt.left, debt.currency)}, ${dueText(debt, today)}`,
      );
    const late = debts.filter(({ overdue }) => overdue > 0);
    return {
      html: [
        `<b>Вам должны: ${sumsText(debts, ({ left }) => left)}</b>${late.length > 0 ? `\nПросрочено: ${sumsText(late, ({ overdue }) => overdue)}` : ''}`,
        lines.join('\n'),
        ...(debts.length > LINES ? [`И ещё ${debts.length - LINES}.`] : []),
        'Пришла часть — напишите, например: «Марат оплатил 20 000».',
      ].join('\n\n'),
      buttons: rows(
        ...debts.slice(0, CARDS).map((debt) => [
          {
            text: `${debt.overdue > 0 ? '⏰ ' : ''}${nameOf(debt, 30)} · ${moneyText(debt.left, debt.currency)}`,
            callback_data: press('o', debt.key),
          },
        ]),
        this.deps.link('/sales'),
      ),
    };
  }

  private card(debt: Debt, today: string, note?: string): CommandReply {
    const { customer, title, left, paid, currency, invoices } = debt;
    const sum = moneyText(left, currency);
    const numbers = invoices.map(({ number }) => `№ ${escapeHtml(number)}`).join(', ');
    return {
      html: [
        ...(note ? [note] : []),
        [
          `<b>${escapeHtml(nameOf(debt, 80))} — ${sum}</b>`,
          ...(customer && title ? [safe(title, 160)] : []),
          `Срок: ${dueText(debt, today)}`,
          ...(paid > 0 ? [`Уже оплачено: ${moneyText(paid, currency)}`] : []),
          numbers
            ? `${invoices.length > 1 ? 'Счета' : 'Счёт'} ${numbers}`
            : 'Счёта не было: сумма из сделки.',
        ].join('\n'),
      ].join('\n\n'),
      buttons: rows(
        canRemind(debt) ? [{ text: '✉️ Напомнить', callback_data: press('r', debt.key) }] : [],
        [{ text: `✅ Оплатил ${sum}`, callback_data: press('p', debt.key, left) }],
        this.deps.link('/sales'),
      ),
    };
  }

  /** Кнопка `cm:u:<что>:<сделка или счёт>[:<сумма>]`. */
  async button(
    userId: string,
    [what, key = '', value = '']: readonly string[],
    today: string,
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    if (what === 'i') return this.income(userId, key, Number(value), today);
    const debt = await this.of(userId, key, today);
    if (!debt) return PAID;
    if (what === 'o') return this.card(debt, today);
    if (what === 'r') {
      return canRemind(debt)
        ? this.deps.nudges().remind(userId, debt, today)
        : this.card(debt, today, 'Срок ещё не прошёл — напоминать рано.');
    }
    if (what === 'p') {
      return Number(value) === debt.left
        ? this.record(userId, debt, debt.left, today)
        : this.card(debt, today, 'Сумма с тех пор изменилась. Проверьте:');
    }
    return null;
  }

  /** «Оплатил» в кабинете, всё или часть. `null` — долг уже другой: владелец видел старую сумму. */
  async pay(
    userId: string,
    key: string,
    { left, amount }: { left: number; amount: number },
    today: string,
  ): Promise<LedgerEntry | null> {
    const debt = await this.of(userId, key, today);
    return debt && debt.left === left ? this.write(userId, debt, amount, today) : null;
  }

  /** Сколько по оплаченной сделке не записано в «Деньги»; 0 — всё. */
  private async unrecorded(
    userId: string,
    deal: { id: string; amount: number | null; currency: string | null },
  ): Promise<number> {
    if (!this.open(userId) || deal.amount === null) return 0;
    const incomes = await this.deps.store()!.incomes(userId, deal.id);
    const { left = 0 } =
      debtOf(
        {
          dealId: deal.id,
          customer: null,
          title: null,
          contact: null,
          stopped: false,
          agreed: { amount: deal.amount, currency: deal.currency! },
          invoices: [],
          incomes,
        },
        '',
      ) ?? {};
    return left;
  }

  /**
   * Сделку отметили оплаченной в кабинете — записать приход на то, что ещё не записано. `null` — всё уже
   * записано или у сделки нет суммы.
   */
  async recordDeal(userId: string, deal: Deal, today: string): Promise<LedgerEntry | null> {
    const left = await this.unrecorded(userId, deal);
    if (left === 0 || ((await this.deps.ledgerRoom?.(userId)) ?? 1) <= 0) return null;
    const records = (await this.deps.store()!.incomes(userId, deal.id)).length;
    return this.write(
      userId,
      {
        key: deal.id,
        dealId: deal.id,
        customer: deal.customerName,
        title: deal.title,
        currency: deal.currency!,
        records,
      },
      left,
      today,
    );
  }

  async incomeButtons(deal: Deal): Promise<CommandButton[]> {
    const left = await this.unrecorded(deal.userId, deal);
    return left > 0 ? [incomeButton(deal.id, left, deal.currency!)] : [];
  }

  /** «Записать приход» под оплаченной сделкой. */
  private async income(
    userId: string,
    dealId: string,
    amount: number,
    today: string,
  ): Promise<CommandReply> {
    const deal = await this.deps.deals()?.get(userId, dealId);
    const left = deal ? await this.unrecorded(userId, deal) : 0;
    if (!deal || left === 0) return { html: 'Приход по этой сделке уже записан.', buttons: [] };
    if (left !== amount) {
      return {
        html: 'Сумма с тех пор изменилась.',
        buttons: [[incomeButton(deal.id, left, deal.currency!)]],
      };
    }
    const records = (await this.deps.store()!.incomes(userId, dealId)).length;
    const debt = { key: deal.id, dealId, customer: deal.customerName, title: deal.title };
    return this.record(userId, { ...debt, currency: deal.currency!, records }, amount, today);
  }

  private async record(
    userId: string,
    debt: Payable,
    amount: number,
    today: string,
  ): Promise<CommandReply> {
    if (((await this.deps.ledgerRoom?.(userId)) ?? 1) <= 0) {
      return planReply(ledgerFull(0), this.deps.link('/pricing'));
    }
    const entry = await this.write(userId, debt, amount, today);
    const deal = debt.dealId ? await this.deps.deals()?.get(userId, debt.dealId) : null;
    return {
      html: `✅ ${entryLine(entry, today)}`,
      buttons: [...entryButtons(entry.id), ...(deal ? paidButton(entry, deal) : [])],
    };
  }

  private write(userId: string, debt: Payable, amount: number, today: string) {
    return this.deps.ledger()!.add(userId, {
      kind: 'income',
      amount,
      currency: debt.currency,
      category: 'sales',
      note: dealText(debt.customer ?? debt.title, 200),
      occurredOn: today,
      source: 'manual',
      // Второе нажатие вернёт ту же запись; убрали её — номер уже следующий.
      sourceKey: debtSource(debt.key, debt.records),
      dealId: debt.dealId,
    });
  }
}

const incomeButton = (dealId: string, amount: number, currency: string): CommandButton => ({
  text: `Записать приход ${moneyText(amount, currency)}`,
  callback_data: press('i', dealId, amount),
});

/** «165 000 ₸ и 200 $». */
function sumsText(debts: readonly Debt[], of: (debt: Debt) => number): string {
  const sums = new Map<string, number>();
  for (const debt of debts) {
    sums.set(debt.currency, (sums.get(debt.currency) ?? 0) + of(debt));
  }
  return [...sums].map(([currency, sum]) => moneyText(sum, currency)).join(' и ');
}
