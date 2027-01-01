/**
 * Умения в тарифах (docs/SKILLS_V4.md, раздел 10, ответ 3). На любом тарифе — всё и без пределов. Без
 * тарифа — воронка и учёт, чтобы пользу было видно до оплаты: до 20 открытых сделок и 50 записей учёта в
 * месяц. Документы, «Кому написать сегодня», сообщения клиентам, остатки и поручения — на тарифе.
 *
 * Тариф кончился — созданное остаётся: его можно открыть, скачать, закрыть и удалить.
 */

import { Router, type RequestHandler } from 'express';
import { tierEnforced } from '../billing/tier-usage.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import type { CommandReply } from '../owner-commands/run.js';
import type { CounterStore } from '../billing/cost-counters.js';
import { SCENARIOS_PILOT_ACCOUNTS } from '../scenarios/switch.js';
import { SUBSCRIPTION_TRIAL_DAYS, type TierId } from '../services/tiers.js';
import type { DealStore } from './deal-store.js';
import type { LedgerStore } from './ledger-store.js';

export const FREE_OPEN_DEALS = 20;
export const FREE_LEDGER_MONTH = 50;

export const PLAN_NEEDED =
  'Это входит в любой тариф: документы, «Кому написать сегодня», сообщения клиентам, остатки и поручения. Без тарифа работают сделки и учёт денег.';
/** С пробным периодом впереди — сразу о нём: попробовать можно без оплаты. */
export const planNeeded = (trialAvailable: boolean): string =>
  trialAvailable
    ? `${PLAN_NEEDED} Первые ${SUBSCRIPTION_TRIAL_DAYS} дней — бесплатно, карта не нужна.`
    : PLAN_NEEDED;
export const DEALS_FULL = `Без тарифа — до ${FREE_OPEN_DEALS} открытых сделок, и они уже заняты. Закройте ненужные или выберите тариф: там предела нет.`;
export const ledgerFull = (left: number) =>
  `Без тарифа — ${FREE_LEDGER_MONTH} записей учёта в месяц. ${
    left > 0 ? `Осталось ${left}, а здесь больше.` : 'В этом месяце они закончились.'
  } На тарифе предела нет, а новые записи без тарифа — с 1-го числа.`;

export interface SkillsPlanDeps {
  tierOf: (userId: string) => TierId | null;
  deals: () => Pick<DealStore, 'openCount'> | null;
  ledger: () => Pick<LedgerStore, 'addedThisMonth'> | null;
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  tellOwner: (userId: string, subject: string, text: string) => Promise<boolean>;
  /** Можно ли ещё начать пробный период (billing/trials.ts). */
  trialAvailable?: (userId: string) => boolean;
  pilot?: readonly string[];
  now?: () => number;
}

export class SkillsPlan {
  constructor(private readonly deps: SkillsPlanDeps) {}

  /** Всё и без пределов: тариф, пилот или тарифы выключены. */
  readonly full = (userId: string): boolean =>
    !tierEnforced() ||
    (this.deps.pilot ?? SCENARIOS_PILOT_ACCOUNTS).includes(userId) ||
    this.deps.tierOf(userId) !== null;

  /** Почему не вышло без тарифа — и что можно попробовать бесплатно. */
  readonly needed = (userId: string): string =>
    planNeeded(this.deps.trialAvailable?.(userId) ?? false);

  /** Сколько ещё сделок можно открыть. */
  readonly dealRoom = async (userId: string): Promise<number> => {
    if (this.full(userId)) return Infinity;
    return Math.max(0, FREE_OPEN_DEALS - ((await this.deps.deals()?.openCount(userId)) ?? 0));
  };

  /** Сколько ещё записей учёта можно сделать в этом месяце. */
  readonly ledgerRoom = async (userId: string): Promise<number> => {
    if (this.full(userId)) return Infinity;
    const added = (await this.deps.ledger()?.addedThisMonth(userId)) ?? 0;
    return Math.max(0, FREE_LEDGER_MONTH - added);
  };

  /** Новая заявка в воронку не поместилась: владельцу — один раз в месяц. */
  readonly dealSkipped = async (userId: string): Promise<void> => {
    const month = new Date(this.deps.now?.() ?? Date.now()).toISOString().slice(0, 7);
    const key = `skills-deals-full:${userId}:${month}`;
    const claims = this.deps.claims();
    if (!claims || !(await claims.claim(key))) return;
    const sent = await this.deps
      .tellOwner(
        userId,
        'В «Продажах» закончилось место',
        `${DEALS_FULL} Сами заявки приходят вам как раньше, агент отвечает клиентам.`,
      )
      .catch(() => false);
    if (!sent) await claims.release(key);
  };

  async view(userId: string) {
    if (this.full(userId)) return { full: true as const };
    const [deals, ledger] = await Promise.all([this.dealRoom(userId), this.ledgerRoom(userId)]);
    return {
      full: false as const,
      deals: { used: FREE_OPEN_DEALS - deals, limit: FREE_OPEN_DEALS },
      ledger: { used: FREE_LEDGER_MONTH - ledger, limit: FREE_LEDGER_MONTH },
    };
  }
}

/** Ответ бота вместо умения, которого без тарифа нет. */
export const planReply = (
  html: string,
  buttons: CommandReply['buttons'][number],
): CommandReply => ({
  html,
  buttons: buttons.length > 0 ? [buttons] : [],
});

const ON_PLAN = [
  '/documents',
  '/document-templates',
  '/business-card',
  '/business-files',
  '/papers',
  '/reviews',
  '/winback',
  '/stock',
  '/staff',
];
/** Закрыть, убрать и выключить можно и без тарифа. */
const CLOSES = /^\/staff\/(?:tasks\/[^/]+|settings|[^/]+\/remove)\/?$/;

/** Стоит перед маршрутами умений: сами они о тарифе не знают. */
export function createSkillsPlanRouter(deps: {
  plan: SkillsPlan;
  enabledFor: (userId: string) => boolean;
}): Router {
  const router = Router();
  const { plan } = deps;
  const refuse = (response: Parameters<RequestHandler>[1], code: string, message: string) =>
    sendError(response, 403, code, message, { pricingUrl: '/pricing' });

  router.get('/skills/plan', requireAuth, (request, response, next) => {
    const userId = request.user!.id;
    if (!deps.enabledFor(userId)) {
      sendError(response, 503, 'feature_unavailable', 'Умения пока недоступны.', {
        feature: 'skills',
      });
      return;
    }
    plan.view(userId).then((view) => response.json(view), next);
  });

  router.use(ON_PLAN, requireAuth, (request, response, next) => {
    const path = `${request.baseUrl.slice(request.baseUrl.lastIndexOf('/'))}${request.path}`;
    const userId = request.user!.id;
    if (
      ['GET', 'HEAD', 'DELETE'].includes(request.method) ||
      !deps.enabledFor(userId) ||
      plan.full(userId) ||
      CLOSES.test(path) ||
      (request.body as { enabled?: unknown } | undefined)?.enabled === false
    ) {
      next();
      return;
    }
    refuse(response, 'tier_required', plan.needed(userId));
  });

  const room =
    (
      left: (userId: string) => Promise<number>,
      message: () => string,
      applies: (body: Record<string, unknown> | undefined) => boolean = () => true,
    ): RequestHandler =>
    (request, response, next) => {
      const userId = request.user!.id;
      if (!deps.enabledFor(userId) || !applies(request.body as Record<string, unknown>)) {
        next();
        return;
      }
      left(userId).then(
        (count) => (count > 0 ? next() : refuse(response, 'plan_limit', message())),
        next,
      );
    };
  const noRecords = () => ledgerFull(0);
  router.post(
    '/deals',
    requireAuth,
    room(plan.dealRoom, () => DEALS_FULL),
  );
  router.post(['/ledger', '/debts/:key/paid'], requireAuth, room(plan.ledgerRoom, noRecords));
  // Убранную запись вернули — она снова в счёте.
  router.patch(
    '/ledger/:id',
    requireAuth,
    room(plan.ledgerRoom, noRecords, (body) => body?.voided === false),
  );
  return router;
}
