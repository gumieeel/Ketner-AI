/**
 * Деньги в боте Ketner (docs/SKILLS_V4.md, 3.1): записать, поправить, показать итоги. Записываем сразу:
 * ошибку исправляют «Исправить» и «Убрать». Числа — из базы, модель их не пишет.
 */

import { ledgerFull, planReply } from './plan.js';
import { escapeHtml } from '../builder/lead-notify.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { DEAL_BUTTON, dealLine, findDeals } from './deal-commands.js';
import type { DealStore } from './deal-store.js';
import { dealText, isClosed, type Deal } from './deals.js';
import { EXPORT_ROWS, csvOf, fileName, ledgerTable } from './export.js';
import {
  CATEGORIES,
  CATEGORY_NAME,
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  defaultCategory,
  entryLine,
  kindOf,
  periodDays,
  readPeriod,
  totalsOf,
  type CategorySum,
  type LedgerEntry,
  type LedgerPeriod,
} from './ledger.js';
import type { LedgerCommand, NewEntry } from './ledger-parse.js';
import type { LedgerStore } from './ledger-store.js';
import { moneyText } from './money.js';

export const LEDGER_BUTTON = 'cm:k:';
const CHOICES = 5;
const TOP = 3;

export interface LedgerCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => LedgerStore | null;
  deals: () => Pick<DealStore, 'settings' | 'board' | 'get'> | null;
  /** Кнопка-ссылка на страницу кабинета; пусто — адрес не https. */
  link: (path: string) => CommandButton[];
  /** Сколько ещё записей можно сделать в этом месяце (plan.ts); нет — без предела. */
  ledgerRoom?: (userId: string) => Promise<number>;
}

const rows = (...buttons: CommandButton[][]) => buttons.filter((row) => row.length > 0);
const press = (what: string, id: string, value?: string) =>
  `${LEDGER_BUTTON}${what}:${id}${value === undefined ? '' : `:${value}`}`;
const OUTDATED: CommandReply = { html: 'Такой записи уже нет.', buttons: [] };

/** Под записью — поправить или убрать. */
export const entryButtons = (id: string): CommandButton[][] => [
  [
    { text: 'Исправить', callback_data: press('e', id) },
    { text: 'Убрать', callback_data: press('x', id) },
  ],
];

export class LedgerCommands {
  constructor(private readonly deps: LedgerCommandsDeps) {}

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null;
  }

  async currencyOf(userId: string): Promise<string> {
    return (await this.deps.deals()!.settings(userId)).currency;
  }

  /** `key` — номер сообщения: Telegram прислал его ещё раз — второй записи нет. */
  async run(
    userId: string,
    command: LedgerCommand,
    today: string,
    key: string | null,
    source: 'text' | 'voice' = 'text',
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    switch (command.do) {
      case 'entries':
        return this.record(userId, command.entries, today, key, source);
      case 'totals':
        return command.file
          ? this.file(userId, command.period, command.category ?? command.kind, today)
          : this.totals(userId, command, today);
      case 'tax':
        return {
          html: 'Налоги Ketner не считает и советов по ним не даёт — это к бухгалтеру. Могу показать приход и расход за период: «сколько заработали в декабре».',
          buttons: rows(this.deps.link('/money')),
        };
      case 'digits':
        return {
          html: 'Напишите сумму цифрами, например: «потратил 15 000 на материалы».',
          buttons: [],
        };
      case 'unknown':
        return null;
    }
  }

  private async record(
    userId: string,
    entries: readonly NewEntry[],
    today: string,
    key: string | null,
    source: 'text' | 'voice',
  ): Promise<CommandReply> {
    const store = this.deps.store()!;
    const room = (await this.deps.ledgerRoom?.(userId)) ?? Infinity;
    if (entries.length > room) return planReply(ledgerFull(room), this.deps.link('/pricing'));
    const deals = this.deps.deals();
    const settings = await deals!.settings(userId);
    const open = settings.enabled
      ? (await deals!.board(userId)).deals.filter(({ stage }) => stage !== 'lost')
      : [];
    const lines: string[] = [];
    const buttons: CommandButton[][] = [];
    for (const [at, entry] of entries.entries()) {
      const { customer, currency, ...fields } = entry;
      const fits = customer ? closest(findDeals(open, customer)) : [];
      const deal = fits.length === 1 ? fits[0]! : null;
      const saved = await store.add(userId, {
        ...fields,
        currency: currency ?? settings.currency,
        source,
        sourceKey: key && `${key}:${at + 1}`,
        dealId: deal?.id ?? null,
      });
      const number = entries.length > 1 ? ` ${at + 1}` : '';
      lines.push(
        `${number ? `${at + 1}. ` : '✅ '}${entryLine(saved, today)}${deal ? `\nСделка: ${dealLine(deal)}` : ''}`,
      );
      buttons.push([
        { text: `Исправить${number}`, callback_data: press('e', saved.id) },
        { text: `Убрать${number}`, callback_data: press('x', saved.id) },
      ]);
      buttons.push(...this.dealButtons(saved, deal, fits));
      if (customer && settings.enabled && fits.length === 0) {
        lines.push(`Сделки «${escapeHtml(dealText(customer, 60) ?? '')}» не нашёл.`);
      }
    }
    return { html: lines.join('\n'), buttons };
  }

  /** Сделка одна — предложить закрыть, несколько — спросить, какая. */
  private dealButtons(
    entry: LedgerEntry,
    deal: Deal | null,
    fits: readonly Deal[],
  ): CommandButton[][] {
    if (deal) return paidButton(entry, deal);
    return fits.slice(0, CHOICES).map((item) => [
      {
        text: `К сделке: ${dealText([item.customerName, item.title].filter(Boolean).join(' — '), 45)}`,
        callback_data: press('t', entry.id, item.id),
      },
    ]);
  }

  private async totals(
    userId: string,
    { period, kind, category }: Omit<Extract<LedgerCommand, { do: 'totals' }>, 'file'>,
    today: string,
  ): Promise<CommandReply> {
    const store = this.deps.store()!;
    const range = periodDays(period, today);
    const link = rows(this.deps.link('/money'));
    if (!range) return { html: 'Этот месяц ещё не начался.', buttons: link };
    const fits = (item: CategorySum) =>
      (!kind || kindOf(item.category) === kind) && (!category || item.category === category);
    const [now, before] = await Promise.all([
      store.sums(userId, range).then((sums) => sums.filter(fits)),
      store.sums(userId, range.previous).then((sums) => sums.filter(fits)),
    ]);
    const about = category
      ? CATEGORY_NAME[category]
      : kind === 'income'
        ? 'Приход'
        : kind === 'expense'
          ? 'Расход'
          : 'Деньги';
    if (now.length === 0) {
      return {
        html: `${about} ${range.title}: записей нет. Записать можно так: «потратил 15 000 на материалы».`,
        buttons: link,
      };
    }
    const past = totalsOf(before);
    const blocks = totalsOf(now).map((total) => {
      const { currency } = total;
      const was = past.find((item) => item.currency === currency);
      const sum = (value: number) => moneyText(value, currency);
      const lines = kind
        ? [`Всего: ${sum(total[kind])}`]
        : [
            `Приход: ${sum(total.income)}`,
            `Расход: ${sum(total.expense)}`,
            `Разница: ${sum(total.profit)}`,
          ];
      const parts = now.filter(
        (item) => item.currency === currency && (kind || kindOf(item.category) === 'expense'),
      );
      const top = category
        ? []
        : parts
            .slice(0, kind ? CATEGORIES.length : TOP)
            .map((item) => `• ${CATEGORY_NAME[item.category]}: ${sum(item.amount)}`);
      return [
        ...lines,
        ...(top.length > 0 ? ['', kind ? 'По категориям:' : 'Больше всего ушло на:', ...top] : []),
        '',
        was
          ? `В прошлый раз за столько же дней: ${kind ? sum(was[kind]) : `приход ${sum(was.income)}, расход ${sum(was.expense)}`}`
          : 'За прошлый такой же период записей нет.',
      ].join('\n');
    });
    return {
      html: [
        `<b>${about} ${range.title}</b>`,
        ...blocks,
        ...(kind ? [] : ['Разница — приход минус расход по вашим записям, это не налоговый учёт.']),
      ].join('\n\n'),
      buttons: rows(
        [{ text: 'Скачать файлом', callback_data: press('d', period, category ?? kind ?? '') }],
        this.deps.link('/money'),
      ),
    };
  }

  /** Записи за период файлом; `only` — вид или категория, пусто — всё. */
  private async file(
    userId: string,
    period: LedgerPeriod,
    only: string | null,
    today: string,
  ): Promise<CommandReply> {
    const range = periodDays(period, today);
    if (!range) return { html: 'Этот месяц ещё не начался.', buttons: [] };
    const all = await this.deps.store()!.list(userId, range, EXPORT_ROWS, false);
    const entries = only
      ? all.filter(({ kind, category }) => kind === only || category === only)
      : all;
    if (entries.length === 0) {
      return { html: `Записей ${range.title} нет — файл был бы пустым.`, buttons: [] };
    }
    const cut =
      all.length === EXPORT_ROWS
        ? ` Поместились последние ${EXPORT_ROWS}, возьмите период короче.`
        : '';
    return {
      html: `Записи ${range.title}: ${entries.length}.${cut}`,
      buttons: [],
      file: {
        name: fileName('ledger', range.from, range.to),
        content: csvOf(ledgerTable(entries)),
      },
    };
  }

  /** Кнопка `cm:k:<что>:<запись>[:<категория или сделка>]`. */
  async button(
    userId: string,
    [what = '', id = '', value = '']: readonly string[],
    today: string,
  ): Promise<CommandReply | null> {
    const store = this.deps.store();
    if (!store || !this.deps.enabledFor(userId)) return null;
    if (what === 'd') {
      const period = readPeriod(id);
      return period ? this.file(userId, period, value || null, today) : OUTDATED;
    }
    const entry = await store.get(userId, id);
    if (!entry) return OUTDATED;
    if (what === 'x' || what === 'r') {
      const next = (await store.edit(userId, id, { voided: what === 'x' })) ?? entry;
      const line = entryLine(next, today);
      return what === 'x'
        ? {
            html: `Убрал: <s>${line}</s>`,
            buttons: [[{ text: '↩️ Вернуть', callback_data: press('r', id) }]],
          }
        : { html: `✅ Вернул: ${line}`, buttons: entryButtons(next.id) };
    }
    if (entry.voidedAt) {
      return {
        html: `Эта запись убрана: <s>${entryLine(entry, today)}</s>`,
        buttons: [[{ text: '↩️ Вернуть', callback_data: press('r', id) }]],
      };
    }
    if (what === 'e') return this.menu(entry, today);
    if (what === 'f') {
      const kind = entry.kind === 'income' ? 'expense' : 'income';
      const next = await store.edit(userId, id, { kind, category: defaultCategory(kind) });
      return next ? this.menu(next, today) : OUTDATED;
    }
    const category = CATEGORIES.find((item) => item === value);
    if (what === 'c' && category) {
      const next = await store.edit(userId, id, { category, kind: kindOf(category) });
      return next
        ? { html: `✅ ${entryLine(next, today)}`, buttons: entryButtons(next.id) }
        : OUTDATED;
    }
    if (what === 't') {
      const deal = await this.deps.deals()?.get(userId, value);
      if (!deal) return { html: 'Такой сделки уже нет.', buttons: [] };
      const next = await store.edit(userId, id, { dealId: deal.id });
      return next
        ? {
            html: `✅ ${entryLine(next, today)}\nСделка: ${dealLine(deal)}`,
            buttons: [...entryButtons(next.id), ...paidButton(next, deal)],
          }
        : OUTDATED;
    }
    return { html: 'Кнопка устарела. Напишите ещё раз.', buttons: [] };
  }

  private menu(entry: LedgerEntry, today: string): CommandReply {
    const list = entry.kind === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
    const picks = list.map((category) => ({
      text: `${category === entry.category ? '• ' : ''}${CATEGORY_NAME[category]}`,
      callback_data: press('c', entry.id, category),
    }));
    const pairs = picks.flatMap((_, at) => (at % 2 === 0 ? [picks.slice(at, at + 2)] : []));
    return {
      html: `${entryLine(entry, today)}\n\nВыберите категорию. Сумму и день можно поправить в кабинете — или нажмите «Убрать» и напишите ещё раз.`,
      buttons: rows(
        ...pairs,
        [
          {
            text: entry.kind === 'income' ? 'Это расход' : 'Это приход',
            callback_data: press('f', entry.id),
          },
          { text: 'Убрать', callback_data: press('x', entry.id) },
        ],
        this.deps.link('/money'),
      ),
    };
  }
}

/** Открытые сделки важнее закрытых: оплачивают обычно их. */
function closest(found: readonly Deal[]): readonly Deal[] {
  const open = found.filter(({ stage }) => !isClosed(stage));
  return open.length > 0 ? open : found;
}

export const paidButton = (entry: LedgerEntry, deal: Deal): CommandButton[][] =>
  entry.kind === 'income' && !isClosed(deal.stage)
    ? [[{ text: '✅ Сделка оплачена', callback_data: `${DEAL_BUTTON}won:${deal.id}` }]]
    : [];
