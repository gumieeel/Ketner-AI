/**
 * Сторож расходов на модели (docs/COST_GUARD.md, очередь H; пределы — решения владельца 17.12.2026).
 *
 * Три суточных предела по деньгам, которые сервис платит провайдеру (UsageStore: фактическая цена
 * запроса, иначе оценка; ответы из кэша — 0), сутки — UTC:
 * - **аккаунт** — `COST_GUARD_ACCOUNT_DAILY_USD`: всё, что аккаунт тратит за сутки (чат, сборка и
 *   проверки агентов, анализы, ответы его агентов клиентам), с тарифом и без. Достигнут — новые
 *   вызовы модели для аккаунта не начинаются до конца суток UTC; агенты для клиентов вместо ответа
 *   предлагают оставить заявку; владельцу — одно уведомление за сутки (письмо и Telegram);
 * - **без тарифа** — `COST_GUARD_FREE_DAILY_USD`: сумма по аккаунтам без тарифа и гостям. Достигнут —
 *   останавливаются только они; аккаунты с тарифом этот пул не тратят и им не ограничиваются, так
 *   что бесплатные пользователи не могут остановить ботов платящих клиентов;
 * - **аварийный общий** — `COST_GUARD_SERVICE_DAILY_USD`: сумма по всем. С 80% — оповещение
 *   администратору (docs/OPS_ALERTS.md); достигнут — новые вызовы модели не начинаются ни у кого.
 *
 * С тарифом ли аккаунт — смотрится в момент проверки (назначенный тариф, billing/account-tiers.ts),
 * поэтому смена тарифа действует сразу, в том числе на уже потраченное за сутки.
 *
 * `0` выключает предел. Проверка — до вызова модели: начатый ответ доводится, поэтому предел может
 * быть превышен на стоимость ответов, которые шли в тот момент.
 */

import { config } from '../config.js';
import type { Language } from '../types.js';
import { accountTiers } from './account-tiers.js';

export const COST_CEILING_CODE = 'cost_ceiling';

/** С какой доли общего предела (и пула без тарифа) администратору уходит предупреждение. */
export const SERVICE_WARN_SHARE = 0.8;

export interface CostLimits {
  /** Суточный предел аккаунта, $; 0 — выключен. */
  accountDailyUsd: number;
  /** Суточный пул аккаунтов без тарифа и гостей, $; 0 — выключен. */
  freeDailyUsd: number;
  /** Аварийный суточный предел сервиса для всех, $; 0 — выключен. */
  serviceDailyUsd: number;
}

/** Где взять расход: UsageStore (у каждого шлюза — свой). */
export interface SpendSource {
  spendSince(userId: string, sinceMs: number): number;
  serviceSpendSince(dayStartMs: number): number;
  /** Расход за сутки по аккаунтам (только с расходом). */
  spendByUserSince(dayStartMs: number): ReadonlyMap<string, number>;
}

/** `free` — пул аккаунтов без тарифа, `service` — аварийный общий предел. */
export type CostScope = 'account' | 'free' | 'service';

export interface CostBlock {
  scope: CostScope;
  userId: string;
  spentUsd: number;
  limitUsd: number;
  /** Когда предел снова откроется: начало следующих суток UTC (ISO). */
  resetsAt: string;
}

export interface CostGuardEvents {
  /** Вызов модели не начат: предел достигнут. Уведомления сами решают, слать ли повторно. */
  blocked?(block: CostBlock): void;
  /** Расход перешёл долю `SERVICE_WARN_SHARE` общего предела или пула без тарифа (ещё не предел). */
  spendWarning?(warning: { pool: 'free' | 'service'; spentUsd: number; limitUsd: number }): void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function utcDayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/**
 * С тарифом ли аккаунт (по умолчанию — назначенный тариф или подписка). Пробный период — нет: его
 * расход — в общем пуле аккаунтов без тарифа.
 */
export type PaidCheck = (userId: string) => boolean;

const defaultPaid: PaidCheck = (userId) => accountTiers.paidTierOf(userId) !== null;

export class CostGuard {
  private events: CostGuardEvents = {};
  /**
   * О чём уже сообщено в эти сутки (в памяти процесса): заблокированный аккаунт может слать сотни
   * сообщений, а отметка оповещения — запись в базу. Повторы за сутки сюда не доходят.
   */
  private reported = { day: 0, keys: new Set<string>() };

  constructor(
    private limits: () => CostLimits,
    private now: () => number = Date.now,
    private isPaid: PaidCheck = defaultPaid,
  ) {}

  /** Оповещения администратору (server.ts, после старта). */
  configure(events: CostGuardEvents): void {
    this.events = { ...this.events, ...events };
  }

  /**
   * Можно ли начать вызов модели. `null` — можно. Гость (без аккаунта) — без предела аккаунта (у
   * него бесплатная модель и свой ограничитель), но в пуле без тарифа. `paid` — тариф уже известен
   * вызывающему; иначе смотрится назначенный тариф.
   */
  check(
    source: SpendSource,
    userId: string,
    options: { anonymous?: boolean; paid?: boolean } = {},
  ): CostBlock | null {
    const { accountDailyUsd, freeDailyUsd, serviceDailyUsd } = this.limits();
    const now = this.now();
    const dayStart = utcDayStart(now);
    const resetsAt = new Date(dayStart + DAY_MS).toISOString();
    const over = (scope: CostScope, spentUsd: number, limitUsd: number) =>
      this.block({ scope, userId, spentUsd, limitUsd, resetsAt });
    if (serviceDailyUsd > 0) {
      const spent = source.serviceSpendSince(dayStart);
      if (spent >= serviceDailyUsd) return over('service', spent, serviceDailyUsd);
      this.warnAt('service', spent, serviceDailyUsd, dayStart);
    }
    const paid = options.paid ?? (!options.anonymous && this.isPaid(userId));
    if (freeDailyUsd > 0 && !paid) {
      const spent = this.freeSpend(source, dayStart);
      if (spent >= freeDailyUsd) return over('free', spent, freeDailyUsd);
      this.warnAt('free', spent, freeDailyUsd, dayStart);
    }
    if (accountDailyUsd > 0 && !options.anonymous) {
      const spent = source.spendSince(userId, dayStart);
      if (spent >= accountDailyUsd) return over('account', spent, accountDailyUsd);
    }
    return null;
  }

  /** Расход за сутки (по умолчанию — текущие) аккаунтов без тарифа и гостей. */
  freeSpend(source: SpendSource, dayStart = utcDayStart(this.now())): number {
    let usd = 0;
    for (const [userId, spent] of source.spendByUserSince(dayStart)) {
      if (!this.isPaid(userId)) usd += spent;
    }
    return usd;
  }

  private warnAt(pool: 'free' | 'service', spentUsd: number, limitUsd: number, dayStart: number) {
    if (spentUsd >= limitUsd * SERVICE_WARN_SHARE && this.firstToday(`warn:${pool}`, dayStart)) {
      this.events.spendWarning?.({ pool, spentUsd, limitUsd });
    }
  }

  private block(block: CostBlock): CostBlock {
    const key = block.scope === 'account' ? `account:${block.userId}` : block.scope;
    if (this.firstToday(key, utcDayStart(this.now()))) this.events.blocked?.(block);
    return block;
  }

  private firstToday(key: string, dayStart: number): boolean {
    if (this.reported.day !== dayStart) this.reported = { day: dayStart, keys: new Set() };
    if (this.reported.keys.has(key)) return false;
    this.reported.keys.add(key);
    return true;
  }
}

/** Сторож с пределами из окружения (config.costGuard) — общий для всех шлюзов сервера. */
export const costGuard = new CostGuard(() => config.costGuard);

const usd = (value: number) => `$${value.toFixed(2)}`;

/** Сколько осталось до `resetsAt`: «3 ч 12 мин» / «3 h 12 min». */
export function untilText(resetsAt: string, now: number, language: Language): string {
  const minutes = Math.max(1, Math.ceil((Date.parse(resetsAt) - now) / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (language === 'en') return hours > 0 ? `${hours} h ${rest} min` : `${rest} min`;
  return hours > 0 ? `${hours} ч ${rest} мин` : `${rest} мин`;
}

/** Текст владельцу в кабинете (ошибка вызова модели). Без данных клиентов. */
export function costBlockMessage(block: CostBlock, language: Language, now = Date.now()): string {
  const until = untilText(block.resetsAt, now, language);
  if (block.scope === 'free') {
    return language === 'en'
      ? `Free AI replies in Ketner are used up for today: the shared daily limit for accounts without a plan is reached. It resets at 00:00 UTC (in ${until}). Accounts with a plan are not affected by this limit — see the Pricing page.`
      : `Бесплатные ответы ИИ в Ketner на сегодня закончились: достигнут общий дневной предел для аккаунтов без тарифа. Он обновится в 00:00 UTC (через ${until}). С тарифом этого предела нет — страница «Тарифы».`;
  }
  if (block.scope === 'service') {
    return language === 'en'
      ? `AI replies are paused across Ketner for now: the service-wide daily spending limit is reached. We have been notified. It resets at 00:00 UTC (in ${until}).`
      : `Ответы ИИ в Ketner сейчас на паузе: достигнут общий дневной предел расходов сервиса. Мы уже знаем об этом. Предел обновится в 00:00 UTC (через ${until}).`;
  }
  return language === 'en'
    ? `Your account’s daily AI spending limit is reached (${usd(block.spentUsd)} of ${usd(block.limitUsd)}). It protects you from accidental large spending. It resets at 00:00 UTC (in ${until}); until then your customer agents collect requests instead of answering. Need a higher limit? Write to support.`
    : `Дневной предел расходов на ИИ для вашего аккаунта исчерпан (${usd(block.spentUsd)} из ${usd(block.limitUsd)}). Он защищает от случайных больших трат. Предел обновится в 00:00 UTC (через ${until}); до этого агенты для клиентов принимают заявки вместо ответов. Нужен предел больше — напишите в поддержку.`;
}

/** Уведомление владельцу (письмо и Telegram, простой текст). */
export function costOwnerNotice(
  block: CostBlock,
  links: { solutions: string; support: string },
): { subject: string; lines: string[] } {
  return {
    subject: 'Ketner: дневной предел расходов на ИИ исчерпан',
    lines: [
      `Ваш аккаунт за сегодня потратил на ответы ИИ ${usd(block.spentUsd)} — это дневной предел (${usd(block.limitUsd)}).`,
      'Это защита от случайных больших трат: например, если агента засыпали сообщениями.',
      'До 00:00 UTC агенты для клиентов не отвечают сами, а предлагают оставить заявку — заявки приходят как обычно. Сборка, проверка агентов и чат тоже ждут до 00:00 UTC.',
      `Ваши агенты: ${links.solutions}`,
      `Если такой расход ожидаем и нужен предел больше — напишите нам: ${links.support}`,
    ],
  };
}

/** То же для бота Ketner (HTML Telegram): всё экранировано. */
export function costTelegramText(notice: { subject: string; lines: string[] }): string {
  const escape = (value: string) =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return [`<b>${escape(notice.subject)}</b>`, '', ...notice.lines.map(escape)].join('\n');
}

/** Канал уведомления владельца: письмо или бот Ketner в Telegram. */
export interface CostAlertChannel {
  name: 'email' | 'telegram';
  available(userId: string): boolean;
  send(userId: string, notice: { subject: string; lines: string[] }): Promise<void>;
}

/**
 * Уведомление владельцу «предел аккаунта исчерпан»: одно за сутки UTC на канал. Отметка — в общем
 * хранилище счётчиков (переживает перезапуск), ставится до отправки и снимается, если не ушло.
 */
export class CostOwnerAlerts {
  private seen = new Set<string>();

  constructor(
    private deps: {
      channels: CostAlertChannel[];
      claim: (key: string) => Promise<boolean>;
      release: (key: string) => Promise<void>;
      links: () => { solutions: string; support: string };
    },
  ) {}

  async notify(block: CostBlock): Promise<void> {
    if (block.scope !== 'account') return;
    const notice = costOwnerNotice(block, this.deps.links());
    const day = block.resetsAt.slice(0, 10);
    for (const channel of this.deps.channels) {
      if (!channel.available(block.userId)) continue;
      const key = `cost-ceiling:${block.userId}:${day}:${channel.name}`;
      // Отметка в памяти — чтобы каждое сообщение посетителя не ходило в базу за отметкой.
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      if (this.seen.size > 5000) this.seen = new Set([key]);
      if (!(await this.deps.claim(key))) continue;
      try {
        await channel.send(block.userId, notice);
      } catch (error) {
        console.error(
          `[cost-guard] уведомление владельцу не отправлено (${channel.name}): ${error instanceof Error ? error.message : String(error)}`,
        );
        this.seen.delete(key);
        await this.deps.release(key).catch(() => undefined);
      }
    }
  }
}
