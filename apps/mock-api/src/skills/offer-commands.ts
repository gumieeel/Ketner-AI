/**
 * КП, счёт, акт и договор в боте Ketner (docs/SKILLS_V4.md, 4.2–4.3): «Сделай КП для Марата» → черновик →
 * поправки словами → «Готово» → PDF и ссылка. Счёт, акт и договор берут позиции из готового документа
 * сделки, без модели, а текст — стандартный или из шаблона владельца. Клиенту Ketner сам ничего не отправляет: это делает владелец.
 */

import { randomUUID } from 'node:crypto';
import type { AIGateway } from '../ai/gateway.js';
import { escapeHtml } from '../builder/lead-notify.js';
import type { TaskCaller } from '../discovery/run-task.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { Waiting } from '../owner-commands/waiting.js';
import { OFFER_BUTTON, dealsNamed } from './deal-commands.js';
import type { DealStore } from './deal-store.js';
import { dealText, isClosed, newDeal, stageRank, type Deal } from './deals.js';
import {
  fieldAnswers,
  fieldsIn,
  missingFields,
  needsDetails,
  needsLines,
} from './doc-templates.js';
import { DOCUMENTS, NEXT_DOCUMENT, canBePaid } from './document-kinds.js';
import { shiftDay } from './ledger.js';
import { currencyIn, moneyText } from './money.js';
import { documentFileName, documentPdf, printedOffer } from './offer-pdf.js';
import { OFFER_PRICES, OFFER_TURNS, OFFER_WORDS_MAX, writeOffer } from './offer-writer.js';
import {
  LINES_MARK,
  fittingPrices,
  lineText,
  offerBody,
  offerTotal,
  type PriceItem,
} from './offers.js';
import {
  LINK_DAYS,
  type BusinessCard,
  type Outgoing,
  type OutgoingContent,
  type OutgoingKind,
  type OutgoingStore,
} from './outgoing-store.js';

export const OFFERS_PER_DAY = 40;
const CHOICES = 5;
const DETAILS_MAX = 500;

/** Что бизнес рассказал агенту: отсюда цены. */
export interface BusinessFacts {
  purpose: string;
  knowledge: string;
  prices: PriceItem[];
  /** Таблицу цен прочитать не удалось. */
  pricesFailed: boolean;
}

/** Текст документа с полями; `own` — из шаблона владельца. */
type DocumentText = Pick<Outgoing, 'body' | 'own'>;

export interface OfferCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => OutgoingStore | null;
  deals: () => Pick<DealStore, 'settings' | 'board' | 'get' | 'edit' | 'create' | 'turns'> | null;
  /** `agentId` — агент сделки; `null` — первый агент владельца. */
  factsOf: (userId: string, agentId: string | null) => Promise<BusinessFacts>;
  gateway: Pick<AIGateway, 'stream'>;
  callerOf: (userId: string) => TaskCaller | null;
  /** Адрес страницы сайта: `/d/<секрет>`. */
  url: (path: string) => string;
  now?: () => number;
}

interface PendingOffer {
  userId: string;
  words: string;
  key: string | null;
  kind: OutgoingKind;
  deals: string[];
}

const plain = (html: string): CommandReply => ({ html, buttons: [] });
const GONE = plain('Такого документа уже нет. Напишите ещё раз: «Сделай КП для…».');
const FAILED = plain('Не получилось собрать документ. Попробуйте ещё раз чуть позже.');
const safe = (value: string, max: number) => escapeHtml(dealText(value, max) ?? '');
const press = (what: string, id: string) => `${OFFER_BUTTON}${what}:${id}`;

/** Первая строка — название, остальное — контакты и реквизиты. */
export function businessIn(message: string): BusinessCard | null {
  const lines = message
    .split(/\n/u)
    .map((line) => dealText(line, 200))
    .filter((line) => line !== null);
  const [name, ...rest] = lines;
  if (!name) return null;
  return { name: dealText(name, 120)!, details: rest.join('\n').slice(0, DETAILS_MAX) };
}

export class OfferCommands {
  private readonly now: () => number;
  private readonly writes: RateLimiter;
  private readonly waiting: Waiting<PendingOffer>;

  constructor(private readonly deps: OfferCommandsDeps) {
    this.now = deps.now ?? Date.now;
    this.writes = new RateLimiter(24 * 60 * 60_000, OFFERS_PER_DAY, this.now);
    this.waiting = new Waiting(this.now);
  }

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null && this.deps.deals() !== null;
  }

  /** `key` — номер сообщения: его повтор вернёт тот же черновик. */
  async make(
    userId: string,
    words: string,
    key: string | null,
    kind: OutgoingKind = 'offer',
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    const known = key ? await this.deps.store()!.bySource(userId, key) : null;
    if (known) return this.show(known);
    if (!(await this.textOf(userId, kind))) return this.noTemplate();
    const { deals } = await this.deps.deals()!.board(userId);
    // Счёт и акт бывают и после оплаты.
    const open = deals.filter(({ stage }) =>
      kind === 'offer' ? !isClosed(stage) : stage !== 'lost',
    );
    const named = dealsNamed(open, words);
    if (named.length < 2) return this.create(userId, words, key, named[0] ?? null, kind);
    const shown = named.slice(0, CHOICES);
    const token = this.waiting.keep({ userId, words, key, kind, deals: shown.map(({ id }) => id) });
    return {
      html: `Для какой сделки ${kind === 'offer' ? 'КП' : DOCUMENTS[kind].short.toLowerCase()}?`,
      buttons: [
        ...shown.map(({ customerName, title }, at): CommandButton[] => [
          {
            text: dealText([customerName, title].filter(Boolean).join(' — '), 55) ?? 'Сделка',
            callback_data: `${press('t', token)}:${at}`,
          },
        ]),
        [{ text: 'Другой клиент', callback_data: `${press('t', token)}:n` }],
      ],
    };
  }

  private async create(
    userId: string,
    words: string,
    key: string | null,
    deal: Deal | null,
    kind: OutgoingKind,
  ): Promise<CommandReply> {
    const text = await this.textOf(userId, kind);
    if (!text) return this.noTemplate();
    const ready = kind === 'offer' ? null : await this.fromDeal(userId, words, deal, kind, text);
    const written = ready
      ? { content: ready, notes: [] }
      : await this.write(userId, [words], deal, null, kind, text);
    if ('html' in written) return written;
    const saved = await this.deps.store()!.add(userId, {
      kind,
      dealId: deal?.id ?? null,
      sourceKey: key,
      ...written.content,
    });
    return this.show(saved, written.notes);
  }

  /**
   * Позиции счёта и акта — из последнего готового документа сделки или из неё самой. `null` — владелец
   * назвал цены в просьбе или взять их неоткуда: читает модель.
   */
  private async fromDeal(
    userId: string,
    words: string,
    deal: Deal | null,
    kind: OutgoingKind,
    text: DocumentText,
  ): Promise<OutgoingContent | null> {
    // В договоре без цен позиций нет: модели читать нечего.
    if (!needsLines(text.body) && text.own) {
      const customer = deal?.customerName ?? null;
      return { customer, lines: [], ...text, amount: null, currency: 'KZT', words: [words] };
    }
    if (!deal || /\d/u.test(words)) return null;
    const before = await this.deps
      .store()!
      .ofDeal(userId, deal.id, kind === 'act' ? ['invoice', 'offer'] : ['offer']);
    if (before) return this.copied(before, words, text);
    if (deal.amount === null || !(deal.amount > 0) || !deal.currency) return null;
    const lines = [{ title: deal.title, qty: 1, unit: null, price: deal.amount, discount: 0 }];
    return {
      customer: deal.customerName,
      lines,
      ...text,
      amount: deal.amount,
      currency: deal.currency,
      words: [words],
    };
  }

  /** Текст документа: шаблон владельца или стандартный. `null` — договор, а шаблона нет. */
  private async textOf(userId: string, kind: OutgoingKind): Promise<DocumentText | null> {
    if (kind === 'offer') return { body: LINES_MARK, own: false };
    const template = await this.deps.store()!.template(userId, kind);
    if (template) return { body: template.body, own: true };
    const { body } = DOCUMENTS[kind];
    return body === null ? null : { body, own: false };
  }

  private noTemplate(): CommandReply {
    return {
      html: 'Договор делаю по вашему образцу. Добавьте его один раз в кабинете — дальше буду заполнять сам.',
      buttons: [[{ text: 'Добавить договор', url: this.deps.url('/documents') }]],
    };
  }

  private copied(from: Outgoing, words: string, text: DocumentText): OutgoingContent {
    return {
      customer: from.customer,
      lines: from.lines,
      ...text,
      amount: from.amount,
      currency: from.currency!,
      words: [words],
    };
  }

  /** «Выставить счёт» под готовым КП, «Сделать акт» — под счётом. */
  private async next(from: Outgoing): Promise<CommandReply> {
    const kind = NEXT_DOCUMENT[from.kind];
    if (!kind) return plain('Кнопка устарела. Напишите ещё раз.');
    const text = (await this.textOf(from.userId, kind))!;
    const saved = await this.deps.store()!.add(from.userId, {
      kind,
      dealId: from.dealId,
      // Двойное нажатие — тот же черновик; документ поправили — новый.
      sourceKey: `from:${from.id}:${from.approvedAt}`,
      ...this.copied(from, `${DOCUMENTS[kind].short} из документа`, text),
    });
    return this.show(saved);
  }

  /** Черновик от модели и что о нём сказать владельцу. */
  private async write(
    userId: string,
    words: string[],
    deal: Deal | null,
    before: Outgoing | null,
    kind: OutgoingKind,
    text: DocumentText,
  ) {
    const caller = this.deps.callerOf(userId);
    if (!caller) return FAILED;
    if (this.writes.hit(userId)) {
      return plain('Сегодня документов уже много. Продолжим завтра.');
    }
    const deals = this.deps.deals()!;
    const [facts, turns, settings] = await Promise.all([
      this.deps.factsOf(userId, deal?.agentId ?? null),
      deal?.conversationId ? deals.turns(userId, deal.conversationId, OFFER_TURNS) : [],
      deals.settings(userId),
    ]);
    const currency = currencyIn(words.join('\n')) ?? before?.currency ?? settings.currency;
    const about = [...words, deal?.title ?? '', ...turns.map(({ text }) => text)].join('\n');
    const result = await writeOffer({
      gateway: this.deps.gateway,
      caller,
      taskId: `offer-${randomUUID()}`,
      words,
      deal:
        deal ??
        (before?.customer ? { customerName: before.customer, title: DOCUMENTS[kind].short } : null),
      prices: fittingPrices(facts.prices, about, OFFER_PRICES),
      purpose: facts.purpose,
      knowledge: facts.knowledge,
      turns,
      currency,
      draft: before?.lines ?? null,
    });
    if (!result.ok) {
      console.warn(`[skills] документ не собран (${result.code})`);
      return FAILED;
    }
    const { customer, lines, intro, leftOut, rough } = result.draft;
    return {
      content: {
        customer: dealText(customer, 200),
        lines,
        body: kind === 'offer' ? offerBody(intro) : text.body,
        own: text.own,
        fields: before?.fields,
        amount: offerTotal(lines),
        currency,
        words,
      },
      notes: [
        ...(rough.length > 0
          ? [
              `⚠️ В прайсе цена «от…», проверьте: ${rough.map((title) => safe(title, 60)).join(', ')}.`,
            ]
          : []),
        ...(leftOut ? [`⚠️ Не учёл: ${safe(leftOut, 150)}.`] : []),
        ...(facts.pricesFailed ? ['⚠️ Таблицу цен открыть не удалось.'] : []),
      ],
    };
  }

  private name(offer: Outgoing): string {
    return `${DOCUMENTS[offer.kind].short} № ${safe(offer.number, 40)}`;
  }

  /** Черновик или готовый документ в сообщении. */
  private show(offer: Outgoing, notes: readonly string[] = []): CommandReply {
    if (offer.status === 'cancelled') return GONE;
    const lines = offer.lines.map(
      (line, at) =>
        `${at + 1}. ${escapeHtml(
          lineText({ ...line, title: dealText(line.title, 80)! }, offer.currency ?? 'KZT'),
        )}`,
    );
    const missing = offer.lines.filter(({ price }) => price === null);
    const fields = offer.own ? missingFields(offer) : [];
    const full = missing.length === 0 && fields.length === 0;
    const ready = offer.status === 'approved';
    return {
      html: [
        `📄 <b>${this.name(offer)}</b>${offer.customer ? ` · ${safe(offer.customer, 80)}` : ''}`,
        ...(lines.length > 0 ? ['', ...lines] : []),
        ...(offer.amount !== null && offer.currency
          ? ['', `<b>Итого: ${moneyText(offer.amount, offer.currency)}</b>`]
          : []),
        ...(offer.kind === 'offer'
          ? ['', `<i>${safe(offer.body.replace(LINES_MARK, ''), 300)}</i>`]
          : []),
        ...(offer.own ? ['', 'Текст — из вашего шаблона.'] : []),
        ...(offer.own ? fieldsIn(offer.body) : [])
          .filter(({ key }) => Object.hasOwn(offer.fields, key))
          .map(({ key, name }) => `${safe(name, 60)}: ${safe(offer.fields[key]!, 100)}`),
        ...(notes.length > 0 ? ['', ...notes] : []),
        ...(missing.length > 0
          ? ['', `Назовите цену: ${missing.map(({ title }) => `«${safe(title, 60)}»`).join(', ')}.`]
          : []),
        ...(fields.length > 0
          ? ['', 'Не хватает:', ...fields.map((name) => `• ${safe(name, 60)}`)]
          : []),
      ].join('\n'),
      buttons: [
        [
          ...(full
            ? [
                {
                  text: ready ? '📄 Прислать PDF' : '✅ Готово',
                  callback_data: press('y', offer.id),
                },
              ]
            : []),
          {
            text: full ? '✏️ Исправить' : missing.length > 0 ? '✏️ Назвать цену' : '✏️ Заполнить',
            callback_data: press('e', offer.id),
          },
        ],
        ...(ready ? [] : [[{ text: 'Не нужно', callback_data: press('x', offer.id) }]]),
      ],
    };
  }

  /** Кнопка `cm:o:<что>:<КП>`; `t` — выбор сделки по жетону, `d` — КП для этой сделки. */
  async button(
    userId: string,
    [what = '', id = '', value = '']: readonly string[],
    today: string,
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    if (what === 't') return this.chosen(userId, id, value);
    if (what === 'd') {
      const deal = await this.deps.deals()!.get(userId, id);
      return deal
        ? this.create(userId, 'Сделай КП', null, deal, 'offer')
        : plain('Такой сделки уже нет.');
    }
    const offer = await this.deps.store()!.get(userId, id);
    if (!offer || offer.status === 'cancelled') return GONE;
    if (what === 'n' && offer.status === 'approved') return this.next(offer);
    if (what === 'b') return this.askBusiness(offer);
    if (what === 'y') return this.approve(offer, today);
    if (what === 'e') {
      return this.askChange(offer);
    }
    if ((what === 'r' || what === 'l') && offer.status === 'approved') {
      const store = this.deps.store()!;
      const next = await (what === 'r' ? store.closeLink(userId, id) : store.openLink(userId, id));
      return next ? this.sent(next) : GONE;
    }
    if (what === 'x' && offer.status === 'draft') {
      await this.deps.store()!.cancel(userId, id);
      return plain('Убрал.');
    }
    return plain('Кнопка устарела. Напишите ещё раз.');
  }

  private askChange(offer: Outgoing): CommandReply {
    const [first, second] = offer.own ? missingFields(offer) : [];
    if (first === undefined) {
      const prices = offer.lines.length > 0 ? 'монтаж 20 000, скидка 5%' : 'Клиент: Марат Ж.';
      return {
        html: `Что исправить? Ответьте на это сообщение, например: «${prices}».`,
        buttons: [],
        ask: offer.id,
        hint: 'Что исправить',
      };
    }
    return {
      html: second
        ? `Ответьте на это сообщение, каждое поле с новой строки:\n\n${missingFields(offer)
            .map((name) => `${safe(name, 60)}: …`)
            .join('\n')}`
        : `${safe(first, 60)} — что написать? Ответьте на это сообщение.`,
      buttons: [],
      ask: offer.id,
      hint: second ? 'Поле: значение' : first.slice(0, 60),
    };
  }

  private async chosen(userId: string, token: string, at: string): Promise<CommandReply> {
    const item = this.waiting.take(userId, token);
    if (!item) return plain('Кнопка устарела. Напишите ещё раз.');
    const id = at === 'n' ? null : item.deals[Number(at)];
    const deal = id ? await this.deps.deals()!.get(userId, id) : null;
    return id && !deal
      ? plain('Такой сделки уже нет.')
      : this.create(userId, item.words, item.key, deal, item.kind);
  }

  private async approve(offer: Outgoing, today: string): Promise<CommandReply> {
    const done = await this.finish(offer, today);
    if ('needs' in done) {
      return done.needs === 'business'
        ? this.askBusiness(offer)
        : // Пока владелец смотрел, документ могли поправить в кабинете.
          this.show((await this.deps.store()!.get(offer.userId, offer.id)) ?? offer);
    }
    const { ready, business } = done;
    return {
      ...this.sent(ready, offer.kind === 'invoice' && !canBePaid(business.details)),
      file: {
        name: documentFileName(ready),
        content: await documentPdf(printedOffer(ready, business)),
        type: 'application/pdf',
      },
    };
  }

  /** «Готово» — в боте и в кабинете: день, срок, ссылка, этап сделки. `needs` — чего не хватает. */
  async finish(
    offer: Outgoing,
    today: string,
  ): Promise<{ ready: Outgoing; business: BusinessCard } | { needs: 'business' | 'fields' }> {
    const store = this.deps.store()!;
    const business = await store.business(offer.userId);
    if (!business || (offer.own && needsDetails(offer.body, business))) {
      return { needs: 'business' };
    }
    if (offer.own && missingFields(offer).length > 0) return { needs: 'fields' };
    if (offer.status !== 'draft') return { ready: offer, business };
    const { days } = DOCUMENTS[offer.kind];
    const next = await store.approve(offer.userId, offer.id, {
      day: today,
      dueOn: days === null ? null : shiftDay(today, days),
    });
    if (!next) return { needs: 'fields' };
    const ready = (await store.openLink(offer.userId, offer.id)) ?? next;
    await this.toDeal(ready).catch((error: unknown) =>
      // Документ уже готов: из-за сделки его не теряем.
      console.error(`[skills] документ ${offer.id}: сделка не изменена: ${nameOf(error)}`),
    );
    return { ready, business };
  }

  private askBusiness(offer: Outgoing): CommandReply {
    const invoice = offer.kind === 'invoice' || offer.own;
    return {
      html: `Как назвать ваш бизнес в документе? Ответьте на это сообщение: первая строка — название, дальше — телефон, адрес${invoice ? ' и реквизиты' : ''}. Запомню для следующих.`,
      buttons: [],
      ask: `business:${offer.id}`,
      hint: invoice ? 'Название и реквизиты' : 'Название и телефон',
    };
  }

  /** Готовый документ: что с ним делать дальше. */
  private sent(offer: Outgoing, unpayable = false): CommandReply {
    const url = offer.link && this.deps.url(`/d/${offer.link}`);
    const edit: CommandButton = { text: '✏️ Исправить', callback_data: press('e', offer.id) };
    const next = NEXT_DOCUMENT[offer.kind];
    const more: CommandButton[][] = [
      ...(unpayable
        ? [[{ text: '✏️ Добавить реквизиты', callback_data: press('b', offer.id) }]]
        : []),
      ...(next
        ? [
            [
              {
                text: next === 'invoice' ? '📄 Выставить счёт' : '📄 Сделать акт',
                callback_data: press('n', offer.id),
              },
            ],
          ]
        : []),
    ];
    return {
      html: [
        `✅ ${this.name(offer)}${offer.customer ? ` · ${safe(offer.customer, 80)}` : ''}${offer.amount === null ? '' : ` — ${moneyText(offer.amount, offer.currency!)}`}. Проверьте и отправьте клиенту: файл или ссылку.`,
        url ? `Ссылка открывается ${LINK_DAYS} дней:\n${escapeHtml(url)}` : 'Ссылка закрыта.',
        ...(unpayable ? ['⚠️ Не видно, куда платить: в реквизитах нет счёта или карты.'] : []),
      ].join('\n\n'),
      buttons: url
        ? [
            [{ text: 'Скопировать ссылку', copy_text: { text: url } }],
            [edit, { text: 'Отозвать ссылку', callback_data: press('r', offer.id) }],
            ...more,
          ]
        : [[edit, { text: 'Новая ссылка', callback_data: press('l', offer.id) }], ...more],
    };
  }

  /** Клиент открыл ссылку: что написать владельцу. */
  opened(offer: Outgoing): CommandReply {
    return plain(
      `👀 Клиент открыл: ${this.name(offer)}${offer.customer ? ` · ${safe(offer.customer, 80)}` : ''}.`,
    );
  }

  /** Сделка — «Предложили» или «Договорились» с этой суммой. Дальше ушедшую не трогаем. */
  private async toDeal(offer: Outgoing): Promise<void> {
    const deals = this.deps.deals()!;
    const { stage } = DOCUMENTS[offer.kind];
    if (!stage) return;
    const { enabled } = await deals.settings(offer.userId);
    if (!enabled) return;
    const change = { stage, amount: offer.amount, currency: offer.currency! } as const;
    if (offer.dealId) {
      const deal = await deals.get(offer.userId, offer.dealId);
      if (deal && stageRank(deal.stage) <= stageRank(stage)) {
        await deals.edit(offer.userId, deal.id, change);
      }
      return;
    }
    const blank = newDeal(
      offer.userId,
      {
        at: new Date(this.now()).toISOString(),
        agentId: null,
        conversationId: null,
        sourceKey: `offer:${offer.id}`,
        source: 'manual',
        title: offer.lines[0]!.title,
        name: offer.customer,
        contact: null,
      },
      stage,
      'owner',
    );
    if (!(await deals.create({ ...blank, amount: offer.amount, currency: offer.currency }))) return;
    await this.deps.store()!.linkDeal(offer.userId, offer.id, blank.id);
  }

  /** Вопрос ушёл под этим номером: `<КП>` — поправка, `business:<КП>` — как назвать бизнес. */
  async asked(userId: string, ask: string, messageId: number): Promise<void> {
    const business = ask.startsWith('business:');
    await this.deps
      .store()
      ?.asked(
        userId,
        business ? ask.slice('business:'.length) : ask,
        business ? 'business' : 'words',
        messageId,
      );
  }

  /** Ответ владельца на вопрос о КП; `null` — это ответ не на него. */
  async answered(
    userId: string,
    messageId: number,
    message: string,
    today: string,
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    const store = this.deps.store()!;
    const offer = await store.byPrompt(userId, messageId);
    if (!offer) return null;
    if (offer.status === 'cancelled') return GONE;
    if (offer.asks === 'business') {
      const card = businessIn(message);
      if (!card) return plain('Нужно название.');
      await store.saveBusiness(userId, card);
      return this.approve(offer, today);
    }
    if (offer.own) {
      const answers = fieldAnswers(offer, message);
      if (answers) {
        const filled = await store.edit(userId, offer.id, {
          ...offer,
          currency: offer.currency ?? 'KZT',
          customer: answers.customer ?? offer.customer,
          fields: answers.fields,
        });
        return filled ? this.show(filled) : GONE;
      }
      if (offer.lines.length === 0) {
        return {
          ...this.askChange(offer),
          html: 'Не понял, какое поле менять. Напишите «Поле: значение».',
        };
      }
    }
    const deal = offer.dealId ? await this.deps.deals()!.get(userId, offer.dealId) : null;
    // Первая просьба остаётся всегда, из поправок — последние.
    const words = [
      ...offer.words.slice(0, 1),
      ...offer.words.slice(1).slice(-(OFFER_WORDS_MAX - 2)),
      message.trim().slice(0, 600),
    ];
    const written = await this.write(userId, words, deal, offer, offer.kind, offer);
    if ('html' in written) return written;
    const saved = await store.edit(userId, offer.id, written.content);
    return saved ? this.show(saved, written.notes) : GONE;
  }
}

const nameOf = (error: unknown) => (error instanceof Error ? error.name : 'unknown');
