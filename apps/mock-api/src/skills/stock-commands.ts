/**
 * Остатки в боте Ketner (docs/SKILLS_V4.md, 3.4): записать движение, показать остаток, предупредить о
 * нехватке. Знакомый товар записываем сразу — ошибку исправит «Отменить»; новый — только по кнопке:
 * иначе опечатка стала бы вторым товаром. Числа считает база.
 */

import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { Waiting } from '../owner-commands/waiting.js';
import type { NewMove, StockCommand } from './stock-parse.js';
import type { StockStore } from './stock-store.js';
import {
  REASON_NAME,
  STOCK_ITEMS_MAX,
  inUnit,
  isLow,
  itemName,
  quantityText,
  stems,
  type StockItem,
  type StockMove,
  type StockReason,
} from './stock.js';

export const STOCK_BUTTON = 'cm:j:';
const CHOICES = 8;
const ALIKE = 3;
const LIST = 50;

type Change =
  | { do: 'move'; move: NewMove; key: string | null }
  | { do: 'limit'; quantity: number | null; unit: NewMove['unit'] };
/** Ждёт, какой это товар. */
interface Pending {
  userId: string;
  change: Change;
  /** Имя для «Добавить». */
  name: string | null;
  choices: readonly string[];
}

export interface StockCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => StockStore | null;
  now?: () => number;
}

const press = (what: string, ...rest: ReadonlyArray<string | number>) =>
  `${STOCK_BUTTON}${[what, ...rest].join(':')}`;
const OUTDATED: CommandReply = {
  html: 'Кнопка устарела. Напишите ещё раз, например: «пришло 20 шампуней».',
  buttons: [],
};
const ALL: CommandButton[][] = [[{ text: 'Все остатки', callback_data: press('a') }]];

const reasonOf = (what: NewMove['what']): StockReason => (what === 'left' ? 'recount' : what);
const signed = ({ what, quantity }: NewMove, inItem: number) =>
  what === 'in' || what === 'left' || quantity === 0 ? inItem : -inItem;

export class StockCommands {
  private readonly pending: Waiting<Pending>;

  constructor(private readonly deps: StockCommandsDeps) {
    this.pending = new Waiting(deps.now ?? Date.now);
  }

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null;
  }

  /** Товары, из которых выбирает модель. */
  async items(userId: string): Promise<StockItem[]> {
    return this.deps.store()!.items(userId);
  }

  /** `key` — номер сообщения: Telegram прислал его ещё раз — второго движения нет. */
  async run(
    userId: string,
    command: StockCommand,
    key: string | null,
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    switch (command.do) {
      case 'unknown':
        return null;
      case 'digits':
        return {
          html: 'Напишите количество цифрами, например: «пришло 20 шампуней».',
          buttons: [],
        };
      case 'balance':
        return this.balance(userId, command.items);
      case 'limit': {
        const { itemId, name, quantity, unit } = command;
        return this.change(userId, { do: 'limit', quantity, unit }, itemId, name);
      }
      case 'moves': {
        const replies: CommandReply[] = [];
        for (const [at, move] of command.moves.entries()) {
          replies.push(
            await this.change(
              userId,
              { do: 'move', move, key: key && `${key}:${at + 1}` },
              move.itemId,
              move.name,
              command.moves.length > 1 ? at + 1 : null,
            ),
          );
        }
        return {
          html: replies.map(({ html }) => html).join('\n\n'),
          buttons: replies.flatMap(({ buttons }) => buttons),
        };
      }
    }
  }

  /** «Пришло 20 шт. · Шампунь»: что запишем, если голос расслышан верно; `null` — ничего не меняем. */
  async planned(userId: string, command: StockCommand): Promise<string | null> {
    if (command.do !== 'moves') return null;
    const items = await this.items(userId);
    const lines = command.moves.map((move) => {
      const item = items.find(({ id }) => id === move.itemId);
      const what = move.what === 'left' ? 'Осталось' : REASON_NAME[move.what];
      const name = item?.name ?? move.name;
      return `${what} ${quantityText(move.quantity, move.unit ?? item?.unit ?? 'pcs')}${name ? ` · ${itemName(name)}` : ''}`;
    });
    return `Записать?\n${lines.join('\n')}`;
  }

  private async balance(
    userId: string,
    asked: ReadonlyArray<{ itemId: string | null; name: string | null }>,
  ): Promise<CommandReply> {
    const items = await this.items(userId);
    if (items.length === 0) {
      return {
        html: 'Товаров пока нет. Напишите, что есть: «шампуня осталось 5» — и я начну считать.',
        buttons: [],
      };
    }
    const picked = items.filter(({ id }) => asked.some(({ itemId }) => itemId === id));
    const missing = asked.flatMap(({ itemId, name }) => (itemId === null && name ? [name] : []));
    if (picked.length + missing.length > 0) {
      return {
        html: [
          ...picked.map(balanceLine),
          ...missing.map((name) => `«${itemName(name)}» в списке нет.`),
        ].join('\n'),
        buttons: ALL,
      };
    }
    const rest = items.length - LIST;
    return {
      html: [
        '<b>Остатки</b>',
        '',
        ...items.slice(0, LIST).map(balanceLine),
        ...(rest > 0 ? [`…и ещё ${rest}. Спросите о товаре по названию.`] : []),
      ].join('\n'),
      buttons: [],
    };
  }

  private async change(
    userId: string,
    change: Change,
    itemId: string | null,
    name: string | null,
    number: number | null = null,
  ): Promise<CommandReply> {
    const items = await this.items(userId);
    const item =
      items.find(({ id }) => id === itemId) ??
      // «Продали 3», а товар один: спрашивать не о чем.
      (name === null && items.length === 1 ? items[0]! : null);
    if (item) return this.apply(userId, change, item, number);
    return this.askWhich(userId, change, name, items);
  }

  private askWhich(
    userId: string,
    change: Change,
    name: string | null,
    items: readonly StockItem[],
  ): CommandReply {
    const choices = name ? alike(name, items).slice(0, ALIKE) : items.slice(0, CHOICES);
    // Начать счёт можно с прихода и с «осталось»: «продали 3» нового товара увели бы остаток в минус.
    const fresh =
      name !== null &&
      change.do === 'move' &&
      (change.move.what === 'in' || change.move.what === 'left') &&
      items.length < STOCK_ITEMS_MAX;
    const token =
      fresh || choices.length > 0
        ? this.pending.keep({ userId, change, name, choices: choices.map(({ id }) => id) })
        : '';
    const buttons: CommandButton[][] = [
      ...(fresh ? [[{ text: `Добавить «${short(name)}»`, callback_data: press('n', token) }]] : []),
      ...choices.map((item, at) => [
        {
          text: name ? `Это «${short(item.name)}»` : short(item.name),
          callback_data: press('p', token, at),
        },
      ]),
    ];
    if (name === null) {
      return {
        html:
          items.length === 0
            ? 'Какой товар? Напишите с названием: «пришло 20 шампуней».'
            : `Какой товар?${items.length > CHOICES ? ' Если его нет на кнопках, напишите с названием.' : ''}`,
        buttons,
      };
    }
    const about = `Товара «${itemName(name)}» в списке нет.`;
    if (fresh) return { html: `${about} Добавить?`, buttons };
    return {
      html:
        items.length >= STOCK_ITEMS_MAX
          ? `${about} Больше ${STOCK_ITEMS_MAX} товаров Ketner не ведёт.`
          : `${about} Сначала напишите, сколько его есть: «${itemName(name)} — осталось 5».`,
      buttons,
    };
  }

  private async apply(
    userId: string,
    change: Change,
    item: StockItem,
    number: number | null = null,
  ): Promise<CommandReply> {
    const store = this.deps.store()!;
    const wrongUnit: CommandReply = {
      html: `«${itemName(item.name)}» считаем так: ${quantityText(1, item.unit)} Напишите количество в этих единицах.`,
      buttons: [],
    };
    if (change.do === 'limit') {
      const lowAt =
        change.quantity === null ? null : inUnit(change.quantity, change.unit, item.unit);
      if (lowAt === null && change.quantity !== null) return wrongUnit;
      const next = await store.edit(userId, item.id, { lowAt });
      if (!next || next === 'name_taken') return OUTDATED;
      if (lowAt === null) {
        return { html: `О нехватке «${itemName(next.name)}» больше не предупреждаю.`, buttons: [] };
      }
      const low = await store.claimLow(userId, item.id);
      return {
        html: `✅ Предупрежу, когда «${itemName(next.name)}» останется ${quantityText(lowAt, next.unit)} или меньше.${low ? `\n⚠️ Уже мало: ${quantityText(next.left, next.unit)}` : ''}`,
        buttons: [],
      };
    }
    const quantity = inUnit(change.move.quantity, change.move.unit, item.unit);
    if (quantity === null || (quantity === 0 && change.move.what !== 'left')) return wrongUnit;
    const saved = await store.move(userId, {
      itemId: item.id,
      quantity: signed(change.move, quantity),
      reason: reasonOf(change.move.what),
      sourceKey: change.key,
    });
    if (!saved) return OUTDATED;
    if (!saved.move) {
      return { html: `Так и записано: ${balanceLine(saved.item)}`, buttons: [] };
    }
    return this.told(userId, saved.item, saved.move, number);
  }

  /** Что записано, сколько осталось и не пора ли пополнить. */
  private async told(
    userId: string,
    item: StockItem,
    move: StockMove,
    number: number | null = null,
  ): Promise<CommandReply> {
    const low = await this.deps.store()!.claimLow(userId, item.id);
    const lines = [
      `✅ ${moveLine(item, move)}`,
      `Осталось: ${quantityText(item.left, item.unit)}`,
      ...(item.left < 0
        ? ['По записям его было меньше. Сколько есть на самом деле? Напишите: «осталось 5».']
        : low
          ? [`⚠️ Мало: вы просили предупредить при ${quantityText(item.lowAt!, item.unit)}`]
          : []),
    ];
    return {
      html: lines.join('\n'),
      buttons: [
        [
          {
            text: number ? `Отменить ${number}` : 'Отменить',
            callback_data: press('x', move.id),
          },
        ],
      ],
    };
  }

  /** Кнопка `cm:j:<что>[:<движение или ожидание>[:<номер>]]`. */
  async button(
    userId: string,
    [what = '', id = '', at = '']: readonly string[],
  ): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    const store = this.deps.store()!;
    if (what === 'a') return this.balance(userId, []);
    if (what === 'x' || what === 'r') {
      const done = await store.undo(userId, id, what === 'x');
      if (!done) return { html: 'Такой записи уже нет.', buttons: [] };
      const { item, move } = done;
      if (what === 'r') return this.told(userId, item, move);
      // Отменили приход — товара снова мало, но об этом владелец знает сам; отметку только обновляем.
      await store.claimLow(userId, item.id);
      return {
        html: `Отменил: <s>${moveLine(item, move)}</s>\nОсталось: ${quantityText(item.left, item.unit)}`,
        buttons: [[{ text: '↩️ Вернуть', callback_data: press('r', id) }]],
      };
    }
    if (what !== 'n' && what !== 'p') return OUTDATED;
    const wait = this.pending.take(userId, id);
    if (!wait) return OUTDATED;
    if (what === 'p') {
      const item = await store.get(userId, wait.choices[Number(at)] ?? '');
      return item ? this.apply(userId, wait.change, item) : OUTDATED;
    }
    if (wait.name === null || wait.change.do !== 'move') return OUTDATED;
    const item = await store.add(userId, wait.name, wait.change.move.unit ?? 'pcs');
    return item
      ? this.apply(userId, wait.change, item)
      : { html: `Больше ${STOCK_ITEMS_MAX} товаров Ketner не ведёт.`, buttons: [] };
  }
}

const short = (name: string) => (name.length > 40 ? `${name.slice(0, 39)}…` : name);

const balanceLine = (item: StockItem) =>
  `${isLow(item) ? '⚠️ ' : ''}${itemName(item.name)}: ${quantityText(item.left, item.unit)}`;

const moveLine = (item: StockItem, move: StockMove) =>
  move.reason === 'recount'
    ? `Пересчёт · ${itemName(item.name)} · ${move.quantity > 0 ? '+' : ''}${quantityText(move.quantity, item.unit)}`
    : `${REASON_NAME[move.reason]} ${quantityText(Math.abs(move.quantity), item.unit)} · ${itemName(item.name)}`;

/** Похожие имена: у какого-то слова то же начало. */
function alike(name: string, items: readonly StockItem[]): StockItem[] {
  const wanted = new Set(stems(name).map((stem) => stem.slice(0, 4)));
  return items.filter((item) => stems(item.name).some((stem) => wanted.has(stem.slice(0, 4))));
}
