/**
 * Какой разбор понял фразу владельца. Умения — своими промптами: в общем (parse.ts) они мешали прежним
 * командам. Фразу с числом или словом о деньгах сначала читает разбор денег: общий принимал «Марат
 * оплатил 45 000» за «запомни». Остальное — общий, затем сделки. Обычно хватает одного вызова.
 */

import type { AIGateway } from '../ai/gateway.js';
import type { TaskCaller } from '../discovery/run-task.js';
import { aboutMoney, parseLedger, type LedgerCommand } from '../skills/ledger-parse.js';
import { asksDebts } from '../skills/debts.js';
import { asksDocument } from '../skills/document-kinds.js';
import { asksReviews } from '../skills/reviews.js';
import { asksSales } from '../skills/sales-totals.js';
import { dayOf, type LedgerPeriod } from '../skills/ledger.js';
import { asksFiles } from '../skills/file-commands.js';
import type { OutgoingKind } from '../skills/outgoing-store.js';
import { parseSkill, type SkillCommand } from '../skills/skill-parse.js';
import { parseCommand, type CommandContext, type OwnerCommand } from './parse.js';

export type RoutedCommand =
  | { by: 'ledger'; command: LedgerCommand }
  | { by: 'deals'; command: SkillCommand }
  /** Просьбу сделать КП, счёт, акт или договор разбирает сам автор документов. */
  | { by: 'offer'; kind: OutgoingKind; words: string }
  /** Вопрос по документам бизнеса; `named` — владелец сам о них сказал. */
  | { by: 'files'; words: string; named: boolean }
  /** «Кто мне должен?»: узнаёт код. */
  | { by: 'debts'; words: string }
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
  /** Открыты ли отзывы. */
  reviews?: boolean;
  /** Открыты ли итоги продаж. */
  sales?: boolean;
}): Promise<RouteResult> {
  const { context, ledger, deals, offers, files, debts, reviews, sales, ...asked } = input;
  const failed: string[] = [];
  let costUsd = 0;
  if (debts && asksDebts(input.message)) {
    return { ok: true, by: 'debts', words: input.message, costUsd, failed };
  }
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
  if (ledger && aboutMoney(input.message)) {
    const money = await parseLedger({ ...asked, taskId: `${input.taskId}-money`, today: ledger });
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
