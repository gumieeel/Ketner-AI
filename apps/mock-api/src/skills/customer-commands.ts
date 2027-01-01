/**
 * Клиенты в боте Ketner (docs/SKILLS_V4.md, 2.7): «клиент Марат» — карточка, «запиши про клиента
 * Марата: любит утро» — заметка, «новый клиент: Асель, 8 700 …» — в базу. Фразы узнаёт код, без модели.
 */

import { escapeHtml } from '../builder/lead-notify.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { chatLinks, phoneDigits } from '../scenarios/chat-links.js';
import type { CustomerRow, CustomerStore, Sum } from './customer-store.js';
import {
  CUSTOMER_NOTE_MAX,
  cleanCustomer,
  noteText,
  searchDigits,
  type Customer,
} from './customers.js';
import { STAGE_NAME, stem, words } from './deal-commands.js';
import { dealText } from './deals.js';
import type { Debt } from './debts.js';
import { moneyText } from './money.js';
import { units } from './words.js';

export type CustomerAsk =
  | { do: 'find'; who: string }
  | { do: 'note'; who: string; text: string }
  | { do: 'add'; words: string }
  /** «Сколько у меня клиентов», «покажи клиентов». */
  | { do: 'list' };

const LIST =
  /^(?:покажи\s|открой\s|сколько\s(?:у\s(?:меня|нас)\s)?)?(?:всех\s|все\s)?(?:мои\s|моих\s)?(?:клиенты|клиентов|баз[ау]\sклиентов)[?.!]*$/u;
/** «Запиши клиента» — это на время, поэтому такого слова здесь нет. */
const ADD =
  /^(?:нов(?:ый|ая)\sклиент(?:ка)?|(?:добавь|занеси|внеси)\s(?:нов(?:ого|ую)\s)?клиент(?:а|ку)(?:\sв\sбазу)?)\s*[:,—–-]?\s*(.+)$/su;
const NOTE =
  /^(?:запиши|запомни|отметь|добавь|допиши)\s(?:заметку\s)?(?:про|об?|к|у|в)\s(?:карточк[уе]\s)?(?:клиент(?:а|у|е|ку|ке|ки)\s)?(.{2,80}?)\s*(?::|\s[—–-]\s)\s*(.+)$/su;
const FIND =
  /^(?:(?:покажи|найди|открой|дай)\s(?:мне\s)?)?(?:(?:что\s(?:там\s)?(?:с|у|по)|кто\sтак(?:ой|ая)|про|карточк[ауи])\s)?клиент(?:а|ка|ку|ки|у|ом|кой|е)?\s(.{2,80}?)[?.!]*$/u;
const CARD = /^(?:(?:покажи|найди|открой|дай)\s(?:мне\s)?)?карточк[ауи]\s(.{2,80}?)[?.!]*$/u;
const WHOSE =
  /^(?:кто\sэто|чей\s(?:это\s)?(?:номер|телефон)|найди(?:\sномер)?)\s?[:,]?\s*(\+?\d[\d\s().-]{5,})\??$/u;
/** «Клиент Марат оплатил», «клиент просит скидку» — рассказ, а не поиск. */
const TELLS =
  /(?:^|\s)\p{L}+(?:[иаеуыя]л(?:а|и|ся|ась|ись)?|[иеаяую]т(?:ся)?|ш[её]л|шла|хоч[еу]т|[аиеяыу]ть(?:ся)?)(?=\s|$)/u;

/** Имена, похожие на глагол: «михаил ким» — человек, «просил скидку» — нет. */
const NAMES = /^(?:дании|михаи|рафаи|гаврии|самуи|ками|шами|д?жами|д?жали|наи|ади)л/u;

function isPerson(who: string): boolean {
  if (phoneDigits(who)) return true;
  const [first = '', ...rest] = who.split(/\s+/u);
  // Одно слово — всегда имя: «Марат», «Камила».
  if (rest.length === 0) return !/^\d+$/u.test(first);
  const acts = (word: string) => TELLS.test(word) && !NAMES.test(word.toLowerCase());
  return (
    rest.length <= 3 &&
    !/\d/u.test(who) &&
    !rest.some(acts) &&
    (/^\p{Lu}/u.test(first) || !acts(first) || rest.every((word) => /^\p{Lu}/u.test(word)))
  );
}

/** `null` — фраза не о базе клиентов: её разберут остальные. */
export function asksCustomer(message: string): CustomerAsk | null {
  const text = message.trim().replace(/^\p{L}/u, (letter) => letter.toLowerCase());
  const plain = text.replaceAll('ё', 'е');
  if (LIST.test(plain)) return { do: 'list' };
  const add = ADD.exec(text)?.[1];
  // «Добавь клиента в сделку» — не о базе.
  if (add && !/^в\s/u.test(add)) return { do: 'add', words: add };
  const note = /клиент|карточк/u.test(plain) ? NOTE.exec(text) : null;
  // «Запомни про клиентов: …» — правило для агента, а не заметка об одном.
  if (note && !/^клиент/u.test(note[1]!) && isPerson(note[1]!)) {
    return { do: 'note', who: note[1]!, text: note[2]! };
  }
  const who = (FIND.exec(plain) ?? CARD.exec(plain) ?? WHOSE.exec(plain))?.[1];
  return who && !/[:;]/u.test(who) && isPerson(who) ? { do: 'find', who } : null;
}

/** «Асель, 8 700 123-45-67, любит утро» → имя, телефон, заметка. */
export function readCustomer(text: string) {
  const mail = /[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+/u.exec(text)?.[0] ?? null;
  const rest = mail ? text.replace(mail, ' ') : text;
  const phone =
    /\+?\d[\d\s().-]{6,}\d/u.exec(rest)?.[0] ?? /(?:^|\s)(@[\w.]{4,32})/u.exec(rest)?.[1];
  const [name = '', ...note] = (phone ? rest.replace(phone, ',') : rest)
    .split(/[,;\n]/u)
    .map((part) => part.trim())
    .filter((part) => /[\p{L}\p{N}]/u.test(part));
  return cleanCustomer({ name, phone: phone ?? null, email: mail, note: note.join(', ') });
}

export interface CustomerCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => CustomerStore | null;
  debts: (userId: string) => Promise<readonly Debt[]>;
  link: (path: string) => CommandButton[];
}

const SHOWN = 8;
const safe = (value: string | null, max: number) => escapeHtml(dealText(value, max) ?? '');
const nameOf = (item: Pick<Customer, 'name' | 'phone' | 'email'>) =>
  item.name ?? item.phone ?? item.email;
const sumsText = (sums: readonly Sum[]) =>
  sums.map(({ amount, currency }) => moneyText(amount, currency)).join(', ');
const rows = (...buttons: CommandButton[][]) => buttons.filter((row) => row.length > 0);

export class CustomerCommands {
  constructor(private readonly deps: CustomerCommandsDeps) {}

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null;
  }

  async run(userId: string, ask: CustomerAsk): Promise<CommandReply | null> {
    const store = this.deps.store();
    if (!store || !this.deps.enabledFor(userId)) return null;
    await store.collect(userId);
    if (ask.do === 'list') return this.list(userId, store);
    if (ask.do === 'add') return this.add(userId, store, ask.words);
    const found = await this.find(userId, store, ask.who);
    const [only] = found;
    if (!only) {
      return {
        html: `Клиента «${safe(ask.who, 60)}» в базе нет. Добавить: «новый клиент: Марат, 8 700 123-45-67».`,
        buttons: rows(this.deps.link('/customers')),
      };
    }
    if (found.length > 1) return this.choose(found, ask);
    return ask.do === 'find'
      ? this.card(userId, store, only)
      : this.note(userId, store, only.id, ask.text);
  }

  /** Имя в любом падеже или номер; совпали целиком — похожие уже не нужны. */
  private async find(userId: string, store: CustomerStore, who: string): Promise<CustomerRow[]> {
    const digits = phoneDigits(who) ?? searchDigits(who);
    if (digits) return (await store.list(userId, { query: digits, limit: SHOWN + 1 })).customers;
    const asked = words(who);
    const longest = [...asked].sort((a, b) => b.length - a.length)[0];
    if (!longest) return [];
    const near = await store.list(userId, { query: stem(longest), limit: 200 });
    const match = (same: (word: string, have: string) => boolean) =>
      near.customers.filter((item) => {
        const have = words(item.name ?? item.phone ?? '');
        return asked.every((word) => have.some((part) => same(word, part)));
      });
    const exact = match((word, have) => word === have);
    return (
      exact.length > 0
        ? exact
        : match(
            (word, have) => have.startsWith(stem(word)) && Math.abs(have.length - word.length) < 3,
          )
    ).slice(0, SHOWN + 1);
  }

  private async list(userId: string, store: CustomerStore): Promise<CommandReply> {
    const { customers, total } = await store.list(userId, { limit: SHOWN });
    if (total === 0) {
      return {
        html: 'Клиентов в базе пока нет. Добавьте: «новый клиент: Марат, 8 700 123-45-67» — или загрузите таблицу в кабинете.',
        buttons: rows(this.deps.link('/customers')),
      };
    }
    return {
      html: [
        `<b>В базе ${units(total, ['клиент', 'клиента', 'клиентов'])}</b>`,
        customers.map((item) => `• ${this.line(item)}`).join('\n'),
        'Карточка: «клиент Марат».',
      ].join('\n\n'),
      buttons: rows(this.deps.link('/customers')),
    };
  }

  private line(item: CustomerRow): string {
    const phone = item.name ? item.phone : null;
    const bought = item.bought.length > 0 ? `, купил на ${sumsText(item.bought)}` : '';
    return `${safe(nameOf(item), 60)}${phone ? `, ${safe(phone, 30)}` : ''}${bought}`;
  }

  private choose(found: readonly CustomerRow[], ask: CustomerAsk): CommandReply {
    const shown = found.slice(0, SHOWN);
    return {
      html: [
        found.length > SHOWN ? 'Таких клиентов много. Вот первые:' : 'Таких клиентов несколько:',
        shown.map((item) => `• ${this.line(item)}`).join('\n'),
        ask.do === 'note'
          ? 'Напишите ещё раз с номером вместо имени: «запиши про клиента 8 700 123-45-67: …».'
          : 'Напишите имя полностью или номер: «клиент 8 700 123-45-67».',
      ].join('\n\n'),
      buttons: rows(this.deps.link('/customers')),
    };
  }

  private async card(
    userId: string,
    store: CustomerStore,
    row: CustomerRow,
  ): Promise<CommandReply> {
    const [customer, { deals, visits }, debts] = await Promise.all([
      store.get(userId, row.id),
      store.history(userId, row.id),
      this.deps.debts(userId),
    ]);
    const mine = new Set(deals.map(({ id }) => id));
    const owes = debts
      .filter(({ dealId }) => dealId !== null && mine.has(dealId))
      .map(({ left, currency }) => moneyText(left, currency));
    const open = deals.filter(({ closedAt }) => closedAt === null).slice(0, 3);
    const visit = visits.find(
      ({ status, startsAt }) => status === 'confirmed' && Date.parse(startsAt) > Date.now(),
    );
    const contacts = [customer?.name ? row.phone : null, row.email].filter(Boolean).join(', ');
    return {
      html: [
        `<b>${safe(nameOf(row), 100)}</b>${contacts ? `\n${escapeHtml(contacts)}` : ''}${row.tags.length > 0 ? `\n${safe(row.tags.join(', '), 200)}` : ''}`,
        [
          row.bought.length > 0 ? `Купил на ${sumsText(row.bought)}` : 'Покупок пока нет',
          ...(owes.length > 0 ? [`должен ${owes.join(', ')}`] : []),
        ].join(', '),
        ...(open.length > 0
          ? [
              open
                .map(
                  (deal) =>
                    `• ${safe(deal.title, 80)}${deal.amount !== null && deal.currency ? `, ${moneyText(deal.amount, deal.currency)}` : ''} — ${STAGE_NAME[deal.stage]}`,
                )
                .join('\n'),
            ]
          : []),
        ...(visit ? [`Записан: ${safe(visit.service, 80)}`] : []),
        ...(customer?.note ? [`<i>${safe(customer.note, 600)}</i>`] : []),
      ].join('\n\n'),
      buttons: rows(
        chatLinks(row.phone, '').map(({ app, url }) => ({
          text: app === 'whatsapp' ? 'WhatsApp' : 'Telegram',
          url,
        })),
        this.deps.link(`/customers/${row.id}`),
      ),
    };
  }

  private async note(
    userId: string,
    store: CustomerStore,
    id: string,
    text: string,
  ): Promise<CommandReply> {
    const button = rows(this.deps.link(`/customers/${id}`));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const customer = await store.get(userId, id);
      if (!customer) break;
      const line = noteText(text);
      const note = noteText([customer.note, line].filter(Boolean).join('\n'));
      if (line === null || `${customer.note ?? ''}\n${line}`.length > CUSTOMER_NOTE_MAX) {
        return { html: 'Заметка не поместилась. Сократите её в кабинете.', buttons: button };
      }
      const saved = await store.edit(userId, id, { ...customer, note }, customer.version);
      if (saved.ok) {
        return {
          html: `✅ Записал в карточку «${safe(nameOf(customer), 60)}»: ${safe(line, 300)}`,
          buttons: button,
        };
      }
    }
    return { html: 'Не получилось записать. Попробуйте ещё раз.', buttons: button };
  }

  private async add(userId: string, store: CustomerStore, text: string): Promise<CommandReply> {
    const fields = readCustomer(text);
    if (!fields) {
      return {
        html: 'Напишите имя и номер: «новый клиент: Марат, 8 700 123-45-67».',
        buttons: [],
      };
    }
    const made = await store.add(userId, fields);
    if (!made.ok) {
      return {
        html: 'Клиент с таким телефоном или почтой уже есть.',
        buttons: made.same ? rows(this.deps.link(`/customers/${made.same}`)) : [],
      };
    }
    const { customer } = made;
    return {
      html: [
        `✅ Новый клиент: <b>${safe(nameOf(customer), 100)}</b>`,
        ...[customer.name ? customer.phone : null, customer.email, customer.note]
          .filter((item) => item !== null)
          .map((item) => safe(item, 300)),
      ].join('\n'),
      buttons: rows(this.deps.link(`/customers/${customer.id}`)),
    };
  }
}
