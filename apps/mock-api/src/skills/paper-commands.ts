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
import type { PaperInput, PaperStore } from './paper-store.js';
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

type PdfTrouble = keyof typeof PDF_TROUBLE;
export interface PaperUpload {
  fileHash: string;
  /** Файл открываем, только если его ещё не читали. */
  load: () => Promise<({ ok: true } & PaperSource) | { ok: false; reason: PdfTrouble }>;
  origin: Pick<PaperInput, 'source' | 'telegramFileId' | 'pdf'>;
}
export type PaperTaken =
  { ok: true; paper: Paper } | { ok: false; reason: 'limit' | 'failed' | 'none' | PdfTrouble };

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
    if (!this.open(userId)) return null;
    const pdf = isPdf(content);
    if (!pdf && !isJpeg(content)) {
      return plain('Не получилось открыть файл. Пришлите его ещё раз.');
    }
    const read = await this.take(
      userId,
      {
        fileHash: createHash('sha256').update(content).digest('hex'),
        load: async () =>
          pdf
            ? pdfText(content)
            : { ok: true, images: [`data:image/jpeg;base64,${content.toString('base64')}`] },
        origin: { source: 'telegram', telegramFileId: fileId, pdf },
      },
      today,
    );
    if (read.ok) return this.show(userId, read.paper, today);
    if (read.reason === 'limit') {
      return plain(
        'Сегодня документов уже много. Расход можно записать словами: «потратил 8 450».',
      );
    }
    if (read.reason === 'failed') {
      return plain('Не получилось прочитать. Пришлите ещё раз чуть позже.');
    }
    if (read.reason !== 'none') return plain(PDF_TROUBLE[read.reason]);
    return plain(
      pdf
        ? 'Не похоже на чек, счёт, накладную, акт или договор. Записать расход можно словами: «потратил 8 450 на материалы».'
        : 'Не вижу здесь чека или документа. Сфотографируйте лист целиком, при хорошем свете — или запишите словами: «потратил 8 450 на материалы».',
    );
  }

  /** Прочитать и сохранить; тот же файл — прежний документ, без модели. Предел в сутки общий. */
  async take(userId: string, input: PaperUpload, today: string): Promise<PaperTaken> {
    const store = this.deps.store();
    const caller = this.deps.callerOf(userId);
    if (!store || !caller) return { ok: false, reason: 'failed' };
    const known = await store.byHash(userId, input.fileHash);
    if (known) {
      const back =
        known.status === 'dismissed'
          ? await store.edit(userId, known.id, { status: 'review' })
          : known;
      return { ok: true, paper: back ?? known };
    }
    if (this.reads.hit(userId)) return { ok: false, reason: 'limit' };
    const source = await input.load();
    if (!source.ok) return source;
    const read = await readPaper({
      gateway: this.deps.gateway,
      caller,
      taskId: `paper-${randomUUID()}`,
      source,
      today,
    });
    if (!read.ok) {
      console.warn(`[skills] документ не прочитан (${read.code})`);
      return { ok: false, reason: 'failed' };
    }
    if (!read.paper) return { ok: false, reason: 'none' };
    const paper = await store.add(userId, {
      ...read.paper,
      currency: read.paper.currency ?? (await this.deps.deals()!.settings(userId)).currency,
      ...input.origin,
      fileHash: input.fileHash,
    });
    return { ok: true, paper };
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
    const saved = await this.spend(userId, paper, today);
    return saved
      ? { html: `✅ ${entryLine(saved, today)}`, buttons: entryButtons(saved.id) }
      : this.show(userId, paper, today);
  }

  /** Расход по документу, один на документ; суммы нет или это договор — `null`. */
  async spend(userId: string, paper: Paper, today: string): Promise<LedgerEntry | null> {
    const ledger = this.deps.ledger()!;
    const entry = paper.kind === 'contract' ? null : this.entryOf(paper, today);
    if (!entry) return null;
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
    return saved;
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
