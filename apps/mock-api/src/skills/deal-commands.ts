/**
 * Сделки в боте Ketner (docs/SKILLS_V4.md, 2.1): показать, добавить, сдвинуть словами. Модель только
 * достаёт из фразы имя, этап и сумму (skill-parse.ts); какая это сделка — ищет код по сделкам
 * владельца. Подошло несколько — спрашиваем. Оплату подтверждает кнопка, остальное
 * делаем сразу, с «Вернуть».
 */

import { DEALS_FULL, planReply } from './plan.js';
import { escapeHtml } from '../builder/lead-notify.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import type { DealStore } from './deal-store.js';
import {
  DEAL_STAGES,
  LOST_REASONS,
  dealText,
  isClosed,
  newDeal,
  ownerEdited,
  stageRank,
  type Deal,
  type DealStage,
  type LostReason,
  type OwnerChange,
} from './deals.js';
import { moneyText } from './money.js';

export const DEAL_BUTTON = 'cm:d:';
/** Кнопки КП (offer-commands.ts). */
export const OFFER_BUTTON = 'cm:o:';
const LINES = 10;
const CHOICES = 6;

export const STAGE_NAME: Record<DealStage, string> = {
  new: 'Новые',
  talking: 'Выясняем',
  offered: 'Предложили',
  agreed: 'Договорились',
  won: 'Оплачено',
  lost: 'Не купили',
};
/** Причины, которые спрашиваем кнопками; остальные — в кабинете. */
const ASKED_REASONS = [
  ['price', 'Дорого'],
  ['timing', 'Не подошло время'],
  ['competitor', 'Выбрали других'],
  ['not_available', 'Не было нужного'],
] as const satisfies ReadonlyArray<readonly [LostReason, string]>;

export interface DealCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => DealStore | null;
  /** Кнопка-ссылка на страницу кабинета; пусто — адрес не https. */
  link: (path: string) => CommandButton[];
  /** Кнопка «Записать приход» под оплаченной сделкой; пусто — всё записано (debt-commands.ts). */
  income?: (deal: Deal) => Promise<CommandButton[]>;
  /** Сколько ещё сделок можно открыть (plan.ts); нет — без предела. */
  dealRoom?: (userId: string) => Promise<number>;
  now?: () => number;
}

const safe = (value: string, max: number) => escapeHtml(dealText(value, max) ?? '');
const rows = (...buttons: CommandButton[][]) => buttons.filter((row) => row.length > 0);
export const words = (value: string) =>
  value
    .toLowerCase()
    .replaceAll('ё', 'е')
    .match(/[\p{L}\p{N}]+/gu) ?? [];
/** «Марата» и «Марат» — один клиент: окончание не сравниваем. */
export const stem = (word: string) =>
  word.length > 3 ? word.slice(0, word.length > 6 ? -2 : -1) : word;

/** Сделки, где есть все названные слова. Совпали целиком — похожие уже не нужны. */
export function findDeals(deals: readonly Deal[], who: string): Deal[] {
  const asked = words(who);
  if (asked.length === 0) return [];
  const match = (same: (word: string, have: string) => boolean) =>
    deals.filter((deal) => {
      const have = words(`${deal.customerName ?? ''} ${deal.title}`);
      return asked.every((word) => have.some((item) => same(word, item)));
    });
  const exact = match((word, have) => word === have);
  return exact.length > 0 ? exact : match((word, have) => have.startsWith(stem(word)));
}

/** Сделки, чей клиент назван в сообщении: «Сделай КП для Марата». По делу не ищем: слова общие. */
export function dealsNamed<T extends Pick<Deal, 'customerName'>>(
  deals: readonly T[],
  message: string,
): T[] {
  const said = words(message).filter((word) => word.length > 2);
  const match = (same: (word: string, have: string) => boolean) =>
    deals.filter((deal) => {
      const first = words(deal.customerName ?? '')[0];
      return first !== undefined && first.length > 2 && said.some((word) => same(word, first));
    });
  const exact = match((word, have) => word === have);
  // «Марата» — это «Марат», а «Марина» — нет.
  return exact.length > 0
    ? exact
    : match((word, have) => have.startsWith(stem(word)) && Math.abs(have.length - word.length) < 3);
}

/** «Марат — ремонт ванной, 450 000 ₸», уже экранировано. */
export function dealLine(deal: Deal, max = 60): string {
  const name = deal.customerName ? `${safe(deal.customerName, 40)} — ` : '';
  const sum =
    deal.amount !== null && deal.currency ? `, ${moneyText(deal.amount, deal.currency)}` : '';
  return `${name}${safe(deal.title, max)}${sum}`;
}

export class DealCommands {
  private readonly now: () => number;

  constructor(private readonly deps: DealCommandsDeps) {
    this.now = deps.now ?? Date.now;
  }

  open(userId: string): boolean {
    return this.deps.enabledFor(userId);
  }

  /** `null` — аккаунту «Продажи» не открыты. */
  private async ready(userId: string): Promise<DealStore | CommandReply | null> {
    const store = this.deps.store();
    if (!store || !this.deps.enabledFor(userId)) return null;
    if ((await store.settings(userId)).enabled) return store;
    return {
      html: '«Продажи» выключены. Включите их в кабинете — и заявки сами встанут по этапам.',
      buttons: rows(this.deps.link('/sales')),
    };
  }

  private async with(
    userId: string,
    run: (store: DealStore) => Promise<CommandReply>,
  ): Promise<CommandReply | null> {
    const found = await this.ready(userId);
    return found === null || 'html' in found ? found : run(found);
  }

  list(userId: string, stage: DealStage | null): Promise<CommandReply | null> {
    return this.with(userId, async (store) => {
      const { deals, totals } = await store.board(userId);
      const link = rows(this.deps.link('/sales'));
      const shown = deals.filter((deal) => (stage ? deal.stage === stage : !isClosed(deal.stage)));
      const summary = DEAL_STAGES.filter((item) => !stage || item === stage).flatMap((item) => {
        const own = totals.filter((total) => total.stage === item);
        const count = own.reduce((sum, total) => sum + total.count, 0);
        if (count === 0) return [];
        const sums = own.flatMap(({ currency, amount }) =>
          currency ? [moneyText(amount, currency)] : [],
        );
        return [`${STAGE_NAME[item]}: ${[count, ...sums].join(' · ')}`];
      });
      if (summary.length === 0) {
        const html = stage
          ? `Сделок «${STAGE_NAME[stage]}» нет.`
          : 'Сделок пока нет. Появится заявка или клиент спросит цену — сделка встанет сама.';
        return { html, buttons: link };
      }
      // Сначала те, у кого подошёл следующий шаг.
      const today = new Date(this.now()).toISOString().slice(0, 10);
      const due = (deal: Deal) => (deal.nextStepOn !== null && deal.nextStepOn <= today ? 0 : 1);
      const lines = [...shown]
        .sort((a, b) => due(a) - due(b))
        .slice(0, LINES)
        .map(
          (deal) =>
            `• ${dealLine(deal)}${stage ? '' : ` (${STAGE_NAME[deal.stage].toLowerCase()})`}`,
        );
      const more = shown.length - lines.length;
      return {
        html: [
          `<b>${stage ? 'Сделки' : 'Продажи'}</b>\n${summary.join('\n')}`,
          ...(lines.length > 0 ? [lines.join('\n')] : []),
          ...(more > 0 ? [`И ещё ${more}.`] : []),
        ].join('\n\n'),
        buttons: link,
      };
    });
  }

  add(
    userId: string,
    input: {
      customer: string | null;
      title: string | null;
      amount: number | null;
      currency: string | null;
    },
  ): Promise<CommandReply | null> {
    return this.with(userId, async (store) => {
      if (((await this.deps.dealRoom?.(userId)) ?? 1) <= 0) {
        return planReply(DEALS_FULL, this.deps.link('/pricing'));
      }
      const at = new Date(this.now()).toISOString();
      const blank = newDeal(
        userId,
        {
          at,
          agentId: null,
          conversationId: null,
          sourceKey: null,
          source: 'manual',
          title: input.title ?? 'Сделка',
          name: input.customer,
          contact: null,
        },
        'new',
        'owner',
      );
      const currency = input.currency ?? (await store.settings(userId)).currency;
      const deal: Deal = {
        ...ownerEdited(blank, { amount: input.amount }, at, currency),
        ownerFields: ['title', 'customer', 'amount', 'next_step'],
      };
      await store.create(deal);
      return {
        html: `✅ Новая сделка: ${dealLine(deal, 160)}`,
        buttons: rows(
          [
            { text: '📄 Сделать КП', callback_data: `${OFFER_BUTTON}d:${deal.id}` },
            { text: 'Убрать', callback_data: `${DEAL_BUTTON}drop:${deal.id}` },
          ],
          this.deps.link('/sales'),
        ),
      };
    });
  }

  move(
    userId: string,
    input: { who: string; stage: DealStage; reason: LostReason | null; amount: number | null },
  ): Promise<CommandReply | null> {
    return this.with(userId, async (store) => {
      const { deals } = await store.board(userId);
      const found = findDeals(deals, input.who);
      // Закрытая сделка нужна, только если открытой у этого клиента нет.
      const open = found.filter((deal) => !isClosed(deal.stage));
      const fits = open.length > 0 ? open : found;
      const [only] = fits;
      if (!only) {
        return {
          html: `Сделки «${safe(input.who, 60)}» не нашёл. Проверьте имя или добавьте: «Добавь сделку: имя, что нужно, сумма».`,
          buttons: rows(this.deps.link('/sales')),
        };
      }
      if (fits.length > 1) {
        return {
          html: `Какую сделку перенести в «${STAGE_NAME[input.stage]}»?`,
          buttons: [
            ...fits.slice(0, CHOICES).map((deal) => [
              {
                text: dealText([deal.customerName, deal.title].filter(Boolean).join(' — '), 50)!,
                callback_data: press(input.stage, deal.id, input.amount),
              },
            ]),
            ...(fits.length > CHOICES ? rows(this.deps.link('/sales')) : []),
          ],
        };
      }
      // Деньги — только по нажатию: «оплатил» в чужой фразе не должно закрыть сделку.
      if (input.stage === 'won' && only.stage !== 'won') {
        const { currency } = await store.settings(userId);
        const at = new Date(this.now()).toISOString();
        const sum =
          input.amount === null ? only : ownerEdited(only, { amount: input.amount }, at, currency);
        return {
          html: `${dealLine(sum, 160)}\n\nОтметить оплаченной?`,
          buttons: [[{ text: '✅ Оплачено', callback_data: press('won', only.id, input.amount) }]],
        };
      }
      return this.apply(store, only, {
        stage: input.stage,
        ...(input.reason ? { lostReason: input.reason } : {}),
        ...(input.amount === null ? {} : { amount: input.amount }),
      });
    });
  }

  /** Кнопка `cm:d:<что>:<сделка>[:<сумма>]`. Сумма 0 — «суммы не было». */
  async button(userId: string, parts: readonly string[]): Promise<CommandReply | null> {
    const [what = '', id = '', sum] = parts;
    return this.with(userId, async (store) => {
      const deal = await store.get(userId, id);
      if (!deal) return { html: 'Такой сделки уже нет.', buttons: [] };
      if (what === 'drop') {
        const gone = await store.edit(userId, id, { stage: 'lost', lostReason: 'not_a_deal' });
        return { html: gone.ok ? 'Убрал.' : TRY_AGAIN, buttons: [] };
      }
      const reason = LOST_REASONS.find((item) => item === what);
      if (reason) return this.apply(store, deal, { stage: 'lost', lostReason: reason });
      const stage = DEAL_STAGES.find((item) => item === what);
      if (!stage) return { html: 'Кнопка устарела. Напишите ещё раз.', buttons: [] };
      const amount = sum === undefined ? undefined : Number(sum);
      return this.apply(store, deal, {
        stage,
        ...(amount !== undefined && Number.isFinite(amount) ? { amount: amount || null } : {}),
      });
    });
  }

  private async apply(store: DealStore, deal: Deal, change: OwnerChange): Promise<CommandReply> {
    const result = await store.edit(deal.userId, deal.id, change);
    if (!result.ok) {
      const html =
        result.why === 'chat_has_deal'
          ? 'В этом разговоре уже есть новая сделка. Продолжите в ней.'
          : TRY_AGAIN;
      return { html, buttons: rows(this.deps.link('/sales')) };
    }
    const next = result.deal;
    const { stage } = next;
    const same = stage === deal.stage;
    const noReason = stage === 'lost' && change.lostReason === undefined;
    const back = press(
      deal.stage,
      deal.id,
      change.amount === undefined ? null : (deal.amount ?? 0),
    );
    const undo: CommandButton[] = same ? [] : [{ text: '↩️ Вернуть', callback_data: back }];
    const reasons: CommandButton[][] = noReason
      ? ASKED_REASONS.map(([key, text]) => [
          { text, callback_data: `${DEAL_BUTTON}${key}:${deal.id}` },
        ])
      : [];
    const income =
      stage === 'won'
        ? await (this.deps.income?.(next) ?? Promise.resolve([])).catch(() => [])
        : [];
    const arrow = same || stageRank(stage) > stageRank(deal.stage) ? '✅' : '↩️';
    return {
      html: `${arrow} ${dealLine(next, 160)}: ${STAGE_NAME[stage].toLowerCase()}.${noReason ? '\n\nПочему?' : ''}`,
      buttons: rows(...reasons, income, undo),
    };
  }
}

const TRY_AGAIN = 'Сделку только что изменили. Попробуйте ещё раз.';
const press = (stage: DealStage, id: string, amount: number | null) =>
  `${DEAL_BUTTON}${stage}:${id}${amount === null ? '' : `:${amount}`}`;
