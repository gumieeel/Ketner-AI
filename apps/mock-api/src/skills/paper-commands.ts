/**
 * Фото чека или документа в боте Ketner (docs/SKILLS_V4.md, 3.2 и 4.1): прочитать, показать поля и
 * записать расход после кнопки. Текст документа — данные: сам он ничего не делает и не меняет.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { AIGateway } from '../ai/gateway.js';
import type { TaskCaller } from '../discovery/run-task.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { dealLine } from './deal-commands.js';
import type { DealStore } from './deal-store.js';
import { dealText, isClosed } from './deals.js';
import { LEDGER_AMOUNT_MAX, LEDGER_NOTE_MAX, entryLine, type LedgerEntry } from './ledger.js';
import { entryButtons } from './ledger-commands.js';
import type { LedgerStore } from './ledger-store.js';
import { currencyIn, type Currency } from './money.js';
import { isPdf, pdfText } from './pdf-text.js';
import { readPaper, type PaperSource } from './paper-reader.js';
import type { PaperStore } from './paper-store.js';
import { doubtLine, paperLine, type Paper } from './papers.js';

export const PAPER_BUTTON = 'cm:i:';
export const PAPERS_PER_DAY = 40;
const CHOICES = 5;

export interface PaperCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => PaperStore | null;
  ledger: () => Pick<LedgerStore, 'add' | 'edit' | 'ofDocument'> | null;
  deals: () => Pick<DealStore, 'settings' | 'board' | 'get'> | null;
  gateway: Pick<AIGateway, 'stream'>;
  callerOf: (userId: string) => TaskCaller | null;
  now?: () => number;
}

const plain = (html: string): CommandReply => ({ html, buttons: [] });
const GONE = plain('Такого документа уже нет. Пришлите фото ещё раз.');
export const paperPress = (what: string, id: string, value?: string) =>
  `${PAPER_BUTTON}${what}:${id}${value === undefined ? '' : `:${value}`}`;
const PDF_TROUBLE = {
  scan: 'В этом PDF нет текста — это скан. Сфотографируйте страницу и пришлите как фото.',
  encrypted: 'PDF закрыт паролем. Пришлите фото страницы или файл без пароля.',
  unreadable: 'Не получилось открыть PDF. Пришлите фото страницы.',
  busy: 'Сейчас читаю другие файлы. Пришлите этот ещё раз через минуту.',
} as const;
const isJpeg = (file: Buffer) => file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff;

/** «8 450,50 тг» → сумма; «15 тыс.», два числа или ни одного — `null`: просим цифрами. */
export function amountIn(text: string): { value: number; currency: Currency | null } | null {
  const found = text.match(/\d(?:[\d\s.,]*\d)?/gu) ?? [];
  const rest = text.replace(/\d(?:[\d\s.,]*\d)?/gu, ' ');
  const currency = currencyIn(text);
  if (found.length !== 1 || /-|−|тыс|млн|(?<!\p{L})[кk](?!\p{L})/iu.test(rest)) return null;
  if (/\p{L}/u.test(rest) && !currency) return null;
  const digits = found[0]!.replace(/\s/gu, '');
  const parts = /^(.*?)(?:[.,](\d{1,2}))?$/u.exec(digits)!;
  const value = Number(`${parts[1]!.replace(/[.,]/gu, '')}.${parts[2] ?? '0'}`);
  return value > 0 && value <= LEDGER_AMOUNT_MAX ? { value, currency } : null;
}

export class PaperCommands {
  private readonly reads: RateLimiter;

  constructor(private readonly deps: PaperCommandsDeps) {
    this.reads = new RateLimiter(24 * 60 * 60_000, PAPERS_PER_DAY, deps.now ?? Date.now);
  }

  open(userId: string): boolean {
    return (
      this.deps.enabledFor(userId) && this.deps.store() !== null && this.deps.ledger() !== null
    );
  }

  /** Фото или PDF из чата владельца; `fileId` — чтобы потом прислать его снова. */
  async file(
    userId: string,
    { content, fileId }: { content: Buffer; fileId: string },
    today: string,
  ): Promise<CommandReply | null> {
    const store = this.deps.store();
    const caller = this.deps.callerOf(userId);
    if (!store || !caller || !this.open(userId)) return null;
    const pdf = isPdf(content);
    if (!pdf && !isJpeg(content)) {
      return plain('Не получилось открыть файл. Пришлите его ещё раз.');
    }
    const fileHash = createHash('sha256').update(content).digest('hex');
    const known = await store.byHash(userId, fileHash);
    if (known) {
      const paper =
        known.status === 'dismissed'
          ? await store.edit(userId, known.id, { status: 'review' })
          : known;
      return this.show(userId, paper ?? known, today);
    }
    if (this.reads.hit(userId)) {
      return plain(
        'Сегодня документов уже много. Расход можно записать словами: «потратил 8 450».',
      );
    }
    let source: PaperSource = {
      images: [`data:image/jpeg;base64,${content.toString('base64')}`],
    };
    if (pdf) {
      const found = await pdfText(content);
      if (!found.ok) return plain(PDF_TROUBLE[found.reason]);
      source = found;
    }
    const read = await readPaper({
      gateway: this.deps.gateway,
      caller,
      taskId: `paper-${randomUUID()}`,
      source,
      today,
    });
    if (!read.ok) {
      console.warn(`[skills] документ не прочитан (${read.code})`);
      return plain('Не получилось прочитать. Пришлите ещё раз чуть позже.');
    }
    if (!read.paper) {
      return plain(
        pdf
          ? 'Не похоже на чек, счёт, накладную, акт или договор. Записать расход можно словами: «потратил 8 450 на материалы».'
          : 'Не вижу здесь чека или документа. Сфотографируйте лист целиком, при хорошем свете — или запишите словами: «потратил 8 450 на материалы».',
      );
    }
    const paper = await store.add(userId, {
      ...read.paper,
      currency: read.paper.currency ?? (await this.deps.deals()!.settings(userId)).currency,
      source: 'telegram',
      fileHash,
      telegramFileId: fileId,
      pdf,
    });
    return this.show(userId, paper, today);
  }

  /** Поля документа и что с ним сделать. */
  async show(userId: string, paper: Paper, today: string): Promise<CommandReply> {
    const line = paperLine(paper, today);
    const recorded = await this.recorded(userId, paper);
    if (recorded) {
      return {
        html: `${line}\n\n✅ Уже записано: ${entryLine(recorded, today)}`,
        buttons: entryButtons(recorded.id),
      };
    }
    const deals = this.deps.deals();
    const [linked, twin, settings] = await Promise.all([
      paper.dealId ? deals!.get(userId, paper.dealId) : null,
      this.deps.store()!.recordedTwin(userId, paper),
      deals!.settings(userId),
    ]);
    // Договор — не трата: по нему потом придёт счёт или чек.
    const spend = paper.kind !== 'contract';
    const entry = spend ? this.entryOf(paper, today) : null;
    return {
      html: [
        line,
        ...[doubtLine(paper)].filter((text) => text !== null),
        ...(linked ? [`Сделка: ${dealLine(linked)}`] : []),
        ...(twin ? ['⚠️ Похожий документ уже записан. Проверьте, что это не второй снимок.'] : []),
        ...(entry ? ['', `Записать? ${entryLine(entry, today)}`] : []),
        ...(spend && !entry ? ['', 'Сумму прочитать не удалось.'] : []),
      ].join('\n'),
      buttons: [
        ...(entry
          ? [[{ text: '✅ Записать расход', callback_data: paperPress('s', paper.id) }]]
          : []),
        [
          ...(spend
            ? [
                {
                  text: entry ? 'Другая сумма' : 'Указать сумму',
                  callback_data: paperPress('e', paper.id),
                },
              ]
            : []),
          ...(settings.enabled && !linked
            ? [{ text: 'К сделке', callback_data: paperPress('d', paper.id) }]
            : []),
          { text: 'Не нужно', callback_data: paperPress('x', paper.id) },
        ],
      ],
    };
  }

  /** Чек — трата того дня; счёт, накладную и акт оплачивают, когда нажали кнопку. */
  private entryOf(
    paper: Paper,
    today: string,
  ): Pick<LedgerEntry, 'kind' | 'amount' | 'currency' | 'category' | 'note' | 'occurredOn'> | null {
    if (paper.amount === null || paper.amount <= 0 || paper.currency === null) return null;
    const day = paper.kind === 'receipt' ? (paper.docDate ?? today) : today;
    return {
      kind: 'expense',
      amount: paper.amount,
      currency: paper.currency,
      category: paper.category,
      note: dealText(paper.counterparty, LEDGER_NOTE_MAX),
      occurredOn: day > today ? today : day,
    };
  }

  private async recorded(userId: string, paper: Paper): Promise<LedgerEntry | null> {
    const entry = await this.deps.ledger()!.ofDocument(userId, paper.id);
    return entry && !entry.voidedAt ? entry : null;
  }

  /** Кнопка `cm:i:<что>:<документ>[:<сделка>]`. */
  async button(
    userId: string,
    [what = '', id = '', value = '']: readonly string[],
    today: string,
  ): Promise<CommandReply | null> {
    const store = this.deps.store();
    if (!store || !this.open(userId)) return null;
    const paper = await store.get(userId, id);
    if (!paper) return GONE;
    if (what === 's') return this.record(userId, paper, today);
    if (what === 'e') {
      if (await this.recorded(userId, paper)) return this.show(userId, paper, today);
      return this.askAmount(paper, 'Ответьте на это сообщение верной суммой, например: 8 450');
    }
    if (what === 'f') {
      return paper.telegramFileId
        ? {
            html: paperLine(paper, today),
            buttons: [],
            resend: { fileId: paper.telegramFileId, photo: !paper.pdf },
          }
        : plain('Файла в Telegram нет: документ загружен в кабинете.');
    }
    if (what === 'd') return this.chooseDeal(userId, paper);
    if (what === 't') {
      const deal = await this.deps.deals()?.get(userId, value);
      if (!deal) return plain('Такой сделки уже нет.');
      const entry = await this.recorded(userId, paper);
      if (entry) await this.deps.ledger()!.edit(userId, entry.id, { dealId: deal.id });
      const next = await store.edit(userId, id, { dealId: deal.id, status: 'saved' });
      return next ? this.show(userId, next, today) : GONE;
    }
    if (what === 'x') {
      if (await this.recorded(userId, paper)) return this.show(userId, paper, today);
      await store.edit(userId, id, { status: 'dismissed' });
      return {
        html: `Убрал: <s>${paperLine(paper, today)}</s>`,
        buttons: [[{ text: '↩️ Вернуть', callback_data: paperPress('r', id) }]],
      };
    }
    if (what === 'r') {
      const next = await store.edit(userId, id, { status: 'review' });
      return next ? this.show(userId, next, today) : GONE;
    }
    return plain('Кнопка устарела. Пришлите фото ещё раз.');
  }

  private askAmount(paper: Paper, html: string): CommandReply {
    return { html, buttons: [], ask: paper.id, hint: 'Сумма цифрами' };
  }

  private async record(userId: string, paper: Paper, today: string): Promise<CommandReply> {
    const ledger = this.deps.ledger()!;
    const entry = paper.kind === 'contract' ? null : this.entryOf(paper, today);
    if (!entry) return this.show(userId, paper, today);
    let saved = await ledger.add(userId, {
      ...entry,
      source: 'document',
      sourceKey: `document:${paper.id}`,
      dealId: paper.dealId,
      documentId: paper.id,
    });
    // Запись убирали, а теперь нажали снова: возвращаем её с нынешней суммой.
    if (saved.voidedAt) {
      const { amount, currency } = entry;
      saved = (await ledger.edit(userId, saved.id, { voided: false, amount, currency })) ?? saved;
    }
    await this.deps.store()!.edit(userId, paper.id, { status: 'saved' });
    return { html: `✅ ${entryLine(saved, today)}`, buttons: entryButtons(saved.id) };
  }

  private async chooseDeal(userId: string, paper: Paper): Promise<CommandReply> {
    const { deals } = await this.deps.deals()!.board(userId);
    const open = deals.filter(({ stage }) => !isClosed(stage)).slice(0, CHOICES);
    if (open.length === 0) return plain('Открытых сделок нет.');
    const buttons = open.map(({ id, customerName, title }): CommandButton[] => [
      {
        text: dealText([customerName, title].filter(Boolean).join(' — '), 55) ?? 'Сделка',
        callback_data: paperPress('t', paper.id, id),
      },
    ]);
    return { html: 'К какой сделке отнести?', buttons };
  }

  /** Сообщение с вопросом о сумме ушло под этим номером. */
  async asked(userId: string, id: string, messageId: number): Promise<void> {
    await this.deps.store()?.asked(userId, id, messageId);
  }

  /** Ответ владельца на вопрос о сумме; `null` — это ответ не на него. */
  async answered(
    userId: string,
    messageId: number,
    text: string,
    today: string,
  ): Promise<CommandReply | null> {
    const store = this.deps.store();
    if (!store || !this.open(userId)) return null;
    const paper = await store.byPrompt(userId, messageId);
    if (!paper) return null;
    if (await this.recorded(userId, paper)) return this.show(userId, paper, today);
    const sum = amountIn(text);
    if (!sum) return this.askAmount(paper, 'Нужна одна сумма цифрами, например: 8 450');
    const currency =
      sum.currency ?? paper.currency ?? (await this.deps.deals()!.settings(userId)).currency;
    const next = await store.edit(userId, paper.id, {
      amount: { value: sum.value, currency },
      status: 'review',
    });
    return next ? this.show(userId, next, today) : GONE;
  }
}
