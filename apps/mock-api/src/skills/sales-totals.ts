/**
 * Итоги продаж (docs/SKILLS_V4.md, 2.6): заявки за период и докуда они дошли, оплаты, откуда приходят
 * и где теряем. Считает код по датам этапов, модель не нужна.
 */

import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import type { DealStore } from './deal-store.js';
import {
  DEAL_STAGES,
  stageRank,
  type DealSource,
  type DealStage,
  type LostReason,
} from './deals.js';
import {
  dateText,
  dayOf,
  periodDays,
  readPeriod,
  type DayRange,
  type LedgerPeriod,
  type PeriodRange,
} from './ledger.js';
import { moneyText } from './money.js';
import { units } from './words.js';

/** По стольким сделкам конверсия уже что-то значит. */
export const PERCENT_FROM = 10;

/** Дни — по часам бизнеса. */
export interface SalesRow {
  source: DealSource;
  stage: DealStage;
  reached: Partial<Record<DealStage, string>>;
  lostReason: LostReason | null;
  amount: number | null;
  currency: string | null;
  createdOn: string;
  /** День оплаты; `null` — не оплачена. */
  wonOn: string | null;
}

export interface PaidTotals {
  count: number;
  /** Оплачены, но сумма не указана: в сумму и средний чек не входят. */
  unpriced: number;
  sums: Array<{ currency: string; amount: number; average: number }>;
}
export interface SalesTotals {
  /** Заявки периода и докуда они дошли к сегодняшнему дню. */
  leads: number;
  offered: number;
  agreed: number;
  won: number;
  /** Доля оплаченных из заявок периода, в процентах; `null` — заявок мало. */
  percent: number | null;
  /** Всё, что оплатили за период, даже если заявка пришла раньше. */
  paid: PaidTotals;
  sources: Array<{ source: DealSource; count: number }>;
  /** На каком этапе потеряли больше всего заявок периода; `null` — ни одной. */
  lost: {
    /** Докуда дошли. */
    after: DealStage;
    count: number;
    /** Сколько заявок вообще дошло до этого этапа. */
    of: number;
    /** Самая частая причина среди всех потерянных. */
    reason: { code: LostReason; count: number } | null;
  } | null;
  /** Такой же отрезок перед этим. */
  before: { leads: number; paid: PaidTotals };
}

const inside = (day: string | null, { from, to }: DayRange) =>
  day !== null && day >= from && day <= to;
const cents = (value: number) => Math.round(value * 100) / 100;

/** Докуда дошла сделка: перепрыгнутые этапы тоже пройдены, «не купили» — не этап пути. */
const depth = ({ reached, stage }: SalesRow) =>
  Math.max(
    0,
    ...[stage, ...(Object.keys(reached) as DealStage[])]
      .filter((item) => item !== 'lost')
      .map(stageRank),
  );

function counted<T>(items: readonly T[]): Array<{ item: T; count: number }> {
  const found = new Map<T, number>();
  for (const item of items) found.set(item, (found.get(item) ?? 0) + 1);
  return [...found].map(([item, count]) => ({ item, count })).sort((a, b) => b.count - a.count);
}

function paidIn(rows: readonly SalesRow[], range: DayRange): PaidTotals {
  const paid = rows.filter((row) => row.stage === 'won' && inside(row.wonOn, range));
  const byCurrency = new Map<string, number[]>();
  for (const { amount, currency } of paid) {
    if (amount === null || currency === null) continue;
    byCurrency.set(currency, [...(byCurrency.get(currency) ?? []), amount]);
  }
  const sums = [...byCurrency].map(([currency, amounts]) => {
    const amount = cents(amounts.reduce((sum, value) => sum + value, 0));
    return { currency, amount, average: Math.round(amount / amounts.length) };
  });
  return {
    count: paid.length,
    unpriced: paid.filter(({ amount }) => amount === null).length,
    sums: sums.sort((a, b) => b.amount - a.amount),
  };
}

export function salesTotals(
  rows: readonly SalesRow[],
  range: Pick<PeriodRange, 'from' | 'to' | 'previous'>,
): SalesTotals {
  const leads = rows.filter(({ createdOn }) => inside(createdOn, range));
  const reachedTo = (stage: DealStage) =>
    leads.filter((row) => depth(row) >= stageRank(stage)).length;
  const lost = leads.filter(({ stage }) => stage === 'lost');
  const [worst] = counted(lost.map(depth));
  const [reason] = counted(
    lost.flatMap(({ lostReason }) => (lostReason && lostReason !== 'other' ? [lostReason] : [])),
  );
  const won = reachedTo('won');
  return {
    leads: leads.length,
    offered: reachedTo('offered'),
    agreed: reachedTo('agreed'),
    won,
    percent: leads.length >= PERCENT_FROM ? Math.round((won / leads.length) * 100) : null,
    paid: paidIn(rows, range),
    sources: counted(leads.map(({ source }) => source)).map(({ item, count }) => ({
      source: item,
      count,
    })),
    lost: worst
      ? {
          after: DEAL_STAGES[worst.item]!,
          count: worst.count,
          of: reachedTo(DEAL_STAGES[worst.item]!),
          reason: reason ? { code: reason.item, count: reason.count } : null,
        }
      : null,
    before: {
      leads: rows.filter(({ createdOn }) => inside(createdOn, range.previous)).length,
      paid: paidIn(rows, range.previous),
    },
  };
}

const SOURCE_NAME: Record<DealSource, string> = {
  web: 'страница агента',
  telegram: 'Telegram-бот',
  telegram_personal: 'личный Telegram',
  whatsapp: 'WhatsApp',
  form: 'форма сайта',
  mail: 'почта',
  manual: 'добавлены вами',
};
const LOST_AFTER: Partial<Record<DealStage, string>> = {
  new: 'до разговора',
  talking: 'в разговоре, до цены',
  offered: 'после цены',
  agreed: 'после договорённости',
  won: 'после оплаты',
};
const REASON_NAME: Partial<Record<LostReason, string>> = {
  price: 'дорого',
  timing: 'не подошло время',
  competitor: 'выбрали других',
  no_reply: 'не ответил',
  not_available: 'не было нужного',
  opt_out: 'просил не писать',
};

const sumsText = ({ sums }: PaidTotals) =>
  sums.map(({ amount, currency }) => moneyText(amount, currency)).join(' и ');

/** Сообщение владельцу. Слов клиентов здесь нет — экранировать нечего. */
export function totalsText(
  totals: SalesTotals,
  range: Pick<PeriodRange, 'from' | 'to' | 'title'>,
  today: string,
): string {
  const { leads, offered, agreed, won, percent, paid, sources, lost, before } = totals;
  const days =
    range.from === range.to
      ? dateText(range.from, today)
      : `${dateText(range.from, today)} – ${dateText(range.to, today)}`;
  const head = `<b>Продажи ${range.title}</b>\n${days}`;
  const earlier =
    before.leads > 0 || before.paid.count > 0
      ? `Перед этим: ${[
          `заявок ${before.leads}`,
          before.paid.sums.length > 0
            ? `оплачено ${sumsText(before.paid)}`
            : `оплат ${before.paid.count}`,
        ].join(', ')}.`
      : null;
  if (leads === 0 && paid.count === 0) {
    return [head, 'Заявок и оплат нет.', earlier].filter(Boolean).join('\n\n');
  }
  const averages = paid.sums.map(({ average, currency }) => moneyText(average, currency));
  const lines = [
    leads > 0
      ? `Заявок ${leads} → предложили ${offered} → договорились ${agreed} → оплатили ${won}${percent === null ? '' : ` (${percent}%)`}`
      : 'Новых заявок нет.',
    paid.count > 0
      ? [
          `Оплат за это время: ${paid.count}`,
          ...(paid.sums.length > 0
            ? [`на ${sumsText(paid)}, средний чек ${averages.join(' и ')}`]
            : []),
        ].join(' ') + (paid.unpriced > 0 ? `. Без суммы: ${paid.unpriced}.` : '.')
      : 'Оплат за это время нет.',
    leads > 0
      ? `Откуда: ${sources.map(({ source, count }) => `${SOURCE_NAME[source]} ${count}`).join(', ')}.`
      : null,
    lost
      ? `Где теряем: ${LOST_AFTER[lost.after]} — ${lost.count} из ${lost.of}.${
          lost.reason
            ? ` Чаще всего: «${REASON_NAME[lost.reason.code]}» (${lost.reason.count}).`
            : ''
        }`
      : null,
  ].filter(Boolean);
  return [
    head,
    lines.join('\n'),
    earlier,
    leads > 0 && percent === null
      ? `Долю оплат считаю от ${units(PERCENT_FROM, ['заявки', 'заявок', 'заявок'])}: по меньшему числу она ничего не значит.`
      : null,
  ]
    .filter(Boolean)
    .join('\n\n');
}

const MONTH_STEMS = [
  'январ',
  'феврал',
  'март',
  'апрел',
  'ма[йяе]',
  'июн',
  'июл',
  'август',
  'сентябр',
  'октябр',
  'ноябр',
  'декабр',
];
const ASKS =
  /(?<!\p{L})((итог|отч[её]т|статистик|конверси|воронк)\p{L}*(\s+(по|моих|наших|о|за|прошл\p{L}*|недел\p{L}*|месяц\p{L}*))*\s+продаж\p{L}*|как\s+(у\s+нас\s+|там\s+)?(идут\s+|прошли\s+|дела\s+с\s+)?продаж\p{L}*|(где|на\s+ч[её]м)\s+(мы\s+)?теряем\s+(клиент|заяв|сдел|продаж)\p{L}*|sales\s+(report|summary|totals|results)|how\s+are\s+(the\s+|my\s+)?sales)(?!\p{L})/iu;

/** «Итоги продаж за декабрь», «как идут продажи?»; `null` — не о том. Без периода — 7 дней. */
export function asksSales(message: string, today: string): LedgerPeriod | null {
  if (message.length > 120 || !ASKS.test(message)) return null;
  const has = (words: string) => new RegExp(`(?<!\\p{L})(${words})`, 'iu').test(message);
  const month = MONTH_STEMS.findIndex((stem) => has(stem));
  if (month >= 0) {
    const [year, now] = today.split('-').map(Number) as [number, number];
    return `${month + 1 > now ? year - 1 : year}-${String(month + 1).padStart(2, '0')}` as LedgerPeriod;
  }
  const last = has('прошл|last');
  if (has('месяц|month')) return last ? 'last_month' : 'month';
  if (has('сегодня|today')) return 'today';
  if (has('вчера|yesterday')) return 'yesterday';
  return last && has('недел|week') ? 'last_week' : 'week';
}

const BUTTONS: ReadonlyArray<readonly [LedgerPeriod, string]> = [
  ['week', '7 дней'],
  ['last_week', 'Прошлая неделя'],
  ['month', 'Этот месяц'],
  ['last_month', 'Прошлый месяц'],
];

export interface SalesSummaryDeps {
  enabledFor: (userId: string) => boolean;
  store: () => Pick<DealStore, 'settings' | 'salesRows'> | null;
  timeZoneOf: (userId: string) => Promise<string>;
  link: (path: string) => CommandButton[];
  now?: () => number;
}

export class SalesSummary {
  private readonly now: () => number;

  constructor(private readonly deps: SalesSummaryDeps) {
    this.now = deps.now ?? Date.now;
  }

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null;
  }

  /** `null` — такого периода нет. */
  async view(
    userId: string,
    period: LedgerPeriod,
  ): Promise<{ today: string; range: PeriodRange; totals: SalesTotals } | null> {
    const zone = await this.deps.timeZoneOf(userId);
    const today = dayOf(this.now(), zone);
    const range = periodDays(period, today);
    if (!range) return null;
    const rows = await this.deps
      .store()!
      .salesRows(userId, { from: range.previous.from, to: range.to }, zone);
    return { today, range, totals: salesTotals(rows, range) };
  }

  /** Ответ в боте: «Итоги продаж» и кнопки `cm:t:<период>`. */
  async show(userId: string, value: string): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    if (!(await this.deps.store()!.settings(userId)).enabled) {
      return {
        html: '«Продажи» выключены. Включите их в кабинете — и заявки сами встанут по этапам.',
        buttons: [this.deps.link('/sales')].filter((row) => row.length > 0),
      };
    }
    const period = readPeriod(value);
    const found = period && (await this.view(userId, period));
    if (!found) return { html: 'Этот период ещё не начался.', buttons: [] };
    const other = BUTTONS.filter(([item]) => item !== period).map(([item, text]) => ({
      text,
      callback_data: `cm:t:${item}`,
    }));
    return {
      html: totalsText(found.totals, found.range, found.today),
      buttons: [other, this.deps.link('/sales')].filter((row) => row.length > 0),
    };
  }

  /** Итоги прошлой недели — с первым утренним списком новой; `null` — рассказывать не о чем. */
  async weekly(userId: string): Promise<CommandReply | null> {
    if (!this.open(userId)) return null;
    const found = await this.view(userId, 'last_week');
    if (!found || (found.totals.leads === 0 && found.totals.paid.count === 0)) return null;
    return this.show(userId, 'last_week');
  }
}
