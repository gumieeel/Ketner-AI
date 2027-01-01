/**
 * Какой разбор понял фразу владельца. Умения — своими промптами: в общем (parse.ts) они мешали прежним
 * командам. Фразу с числом или словом о деньгах сначала читает разбор денег: общий принимал «Марат
 * оплатил 45 000» за «запомни». Остальное — общий, затем сделки. Обычно хватает одного вызова.
 */

import type { AIGateway } from '../ai/gateway.js';
import type { TaskCaller } from '../discovery/run-task.js';
import { aboutMoney, parseLedger, type LedgerCommand } from '../skills/ledger-parse.js';
import { asksCustomer, type CustomerAsk } from '../skills/customer-commands.js';
import { asksDebts } from '../skills/debts.js';
import { asksDocument } from '../skills/document-kinds.js';
import { asksReviews } from '../skills/reviews.js';
import { asksSales } from '../skills/sales-totals.js';
import { dayOf, type LedgerPeriod } from '../skills/ledger.js';
import { asksFiles } from '../skills/file-commands.js';
import { parseStock, type StockCommand } from '../skills/stock-parse.js';
import { parseStaff, type StaffClock, type StaffCommand } from '../skills/staff-parse.js';
import { aboutStaff, type StaffMember } from '../skills/staff.js';
import { aboutStock, type StockItem } from '../skills/stock.js';
import type { OutgoingKind } from '../skills/outgoing-store.js';
import { parseSkill, type SkillCommand } from '../skills/skill-parse.js';
import { parseCommand, type CommandContext, type OwnerCommand } from './parse.js';

export type RoutedCommand =
  | { by: 'staff'; command: StaffCommand }
  /** `money` — в той же фразе названа и оплата: «продали 3 шампуня за 9 000». */
  | { by: 'stock'; command: StockCommand; money: LedgerCommand | null }
  | { by: 'ledger'; command: LedgerCommand }
  | { by: 'deals'; command: SkillCommand }
  /** Просьбу сделать КП, счёт, акт или договор разбирает сам автор документов. */
  | { by: 'offer'; kind: OutgoingKind; words: string }
  /** Вопрос по документам бизнеса; `named` — владелец сам о них сказал. */
  | { by: 'files'; words: string; named: boolean }
  /** «Кто мне должен?»: узнаёт код. */
  | { by: 'debts'; words: string }
  /** «Клиент Марат», «новый клиент: …»: узнаёт код. */
  | { by: 'customers'; ask: CustomerAsk }
  /** «Спроси клиентов, как всё прошло»: узнаёт код. */
  | { by: 'reviews' }
  /** «Итоги продаж за декабрь»: узнаёт код. */
  | { by: 'sales'; period: LedgerPeriod }
  | { by: 'owner'; command: OwnerCommand };

/** `code` — общий разбор не удался; сбой умения — только причина в `failed`. */
export type RouteResult = { costUsd: number; failed: string[] } & (
  ({ ok: true } & RoutedCommand) | { ok: false; code: string }
);

export async function routeCommand(input: {
  gateway: Pick<AIGateway, 'stream'>;
  caller: TaskCaller;
  taskId: string;
  message: string;
  context: CommandContext;
  /** Сегодня по часам владельца — если «Деньги» открыты. */
  ledger: string | null;
  deals: boolean;
  /** Открыты ли КП. */
  offers?: boolean;
  /** Открыты ли вопросы по документам. */
  files?: boolean;
  /** Открыт ли список «Кто должен». */
  debts?: boolean;
  /** Открыта ли база клиентов. */
  customers?: boolean;
  /** Открыты ли отзывы. */
  reviews?: boolean;
  /** Открыты ли итоги продаж. */
  sales?: boolean;
  /** Товары владельца — если остатки открыты. */
  stock?: (() => Promise<readonly StockItem[]>) | null;
  /** Сотрудники и часы бизнеса — если поручения открыты. */
  staff?: (() => Promise<{ members: readonly StaffMember[]; clock: StaffClock }>) | null;
}): Promise<RouteResult> {
  const {
    context,
    ledger,
    deals,
    offers,
    files,
    debts,
    customers,
    reviews,
    sales,
    stock,
    staff,
    ...asked
  } = input;
  const failed: string[] = [];
  let costUsd = 0;
  if (debts && asksDebts(input.message)) {
    return { ok: true, by: 'debts', words: input.message, costUsd, failed };
  }
  const customer = customers ? asksCustomer(input.message) : null;
  if (customer) return { ok: true, by: 'customers', ask: customer, costUsd, failed };
  if (reviews && asksReviews(input.message)) {
    return { ok: true, by: 'reviews', costUsd, failed };
  }
  const period = sales ? asksSales(input.message, ledger ?? dayOf(Date.now(), 'UTC')) : null;
  if (period) return { ok: true, by: 'sales', period, costUsd, failed };
  // «Сделай КП Марату: 3 окна по 45 000» — не запись о деньгах.
  const kind = offers ? asksDocument(input.message) : null;
  if (kind) return { ok: true, by: 'offer', kind, words: input.message, costUsd, failed };
  if (files && asksFiles(input.message)) {
    return { ok: true, by: 'files', words: input.message, named: true, costUsd, failed };
  }
  const askLedger = () =>
    parseLedger({ ...asked, taskId: `${input.taskId}-money`, today: ledger! });
  // Раньше остальных: «Асель, пересчитай шампуни» — поручение, а не остаток.
  const team = staff ? await staff() : null;
  if (team && aboutStaff(input.message, team.members)) {
    const task = await parseStaff({ ...asked, ...team, taskId: `${input.taskId}-staff` });
    costUsd += task.costUsd;
    if (!task.ok) failed.push(task.code);
    else if (task.command.do !== 'unknown') {
      return { ok: true, by: 'staff', command: task.command, costUsd, failed };
    }
  }
  const items = stock ? await stock() : [];
  if (stock && aboutStock(input.message, items)) {
    const goods = await parseStock({
      ...asked,
      taskId: `${input.taskId}-stock`,
      items,
    });
    costUsd += goods.costUsd;
    if (!goods.ok) failed.push(goods.code);
    else if (goods.command.do !== 'unknown') {
      const { command } = goods;
      const paid = ledger && command.do === 'moves' && command.money ? await askLedger() : null;
      costUsd += paid?.costUsd ?? 0;
      if (paid && !paid.ok) failed.push(paid.code);
      const money = paid?.ok && paid.command.do === 'entries' ? paid.command : null;
      return { ok: true, by: 'stock', command, money, costUsd, failed };
    }
  }
  if (ledger && aboutMoney(input.message)) {
    const money = await askLedger();
    costUsd += money.costUsd;
    if (!money.ok) failed.push(money.code);
    else if (money.command.do !== 'unknown') {
      return { ok: true, by: 'ledger', command: money.command, costUsd, failed };
    }
  }
  const parsed = await parseCommand({ ...asked, context });
  costUsd += parsed.costUsd;
  if (!parsed.ok) return { ok: false, code: parsed.code, costUsd, failed };
  if (parsed.command.do === 'unknown' && deals) {
    const skill = await parseSkill({ ...asked, taskId: `${input.taskId}-deal` });
    costUsd += skill.costUsd;
    if (!skill.ok) failed.push(skill.code);
    else if (skill.command.do !== 'unknown') {
      return { ok: true, by: 'deals', command: skill.command, costUsd, failed };
    }
  }
  if (parsed.command.do === 'unknown' && files) {
    return { ok: true, by: 'files', words: input.message, named: false, costUsd, failed };
  }
  return { ok: true, by: 'owner', command: parsed.command, costUsd, failed };
}
