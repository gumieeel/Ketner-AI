/**
 * Напоминание о сроке оплаты (docs/SKILLS_V4.md, 4.1): накануне утром владельцу в бот Ketner. Одно на
 * срок. Ketner ничего не платит и реквизитов не показывает: только что, сколько и до какого дня.
 */

import { wallTime } from '../builder/worker/time.js';
import type { CommandReply } from '../owner-commands/run.js';
import { dayOf, shiftDay } from './ledger.js';
import { paperPress, type PaperCommands } from './paper-commands.js';
import type { PaperStore } from './paper-store.js';

const MORNING = 9;
const EVENING = 21;
const PER_SWEEP = 50;
const CHECK_EVERY = 5 * 60_000;

export interface PaperRemindersDeps {
  store: () => PaperStore | null;
  papers: Pick<PaperCommands, 'open' | 'show'>;
  canNotify: (userId: string) => boolean;
  /** Сбой — исключение: напомним со следующим обходом. */
  send: (userId: string, message: CommandReply) => Promise<void>;
  timeZoneOf: (userId: string) => Promise<string>;
  now?: () => number;
}

export class PaperReminders {
  private readonly now: () => number;
  private checkedAt = -Infinity;
  private busy = false;

  constructor(private readonly deps: PaperRemindersDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Сколько напоминаний ушло. */
  async sweep(): Promise<number> {
    const store = this.deps.store();
    const now = this.now();
    if (!store || this.busy || now - this.checkedAt < CHECK_EVERY) return 0;
    this.busy = true;
    this.checkedAt = now;
    let sent = 0;
    try {
      for (const paper of await store.due(PER_SWEEP)) {
        const { userId } = paper;
        if (!this.deps.papers.open(userId) || !this.deps.canNotify(userId)) continue;
        const zone = await this.deps.timeZoneOf(userId);
        const today = dayOf(now, zone);
        const { hour } = wallTime(now, zone);
        const tomorrow = paper.dueOn === shiftDay(today, 1);
        if ((!tomorrow && paper.dueOn !== today) || hour < MORNING || hour >= EVENING) continue;
        if (!(await store.claimReminder(paper))) continue;
        try {
          const card = await this.deps.papers.show(userId, paper, today);
          await this.deps.send(userId, {
            html: `⏰ <b>${tomorrow ? 'Завтра' : 'Сегодня'} срок оплаты</b>\n${card.html}`,
            buttons: [
              ...card.buttons,
              ...(paper.telegramFileId
                ? [[{ text: 'Показать файл', callback_data: paperPress('f', paper.id) }]]
                : []),
            ],
          });
          sent += 1;
        } catch (error) {
          await store.releaseReminder(paper);
          console.error(
            `[skills] напоминание о сроке не ушло: ${error instanceof Error ? error.name : ''}`,
          );
        }
      }
    } finally {
      this.busy = false;
    }
    return sent;
  }
}
