/**
 * «Деньги» владельца (docs/SKILLS_V4.md, 3.1): приход и расход за период, своя запись, правка, отмена.
 *
 *   GET   /api/ledger?period=month — записи и суммы; `period` — как в skills/ledger.ts или `2026-12`
 *   POST  /api/ledger              — своя запись; `key` — чтобы двойное нажатие не записало дважды
 *   PATCH /api/ledger/:id          — правка; `voided` — отменить или вернуть
 *
 * Только вошедшему, которому открыты умения (skills/switch.ts). Владелец — в каждом запросе к базе.
 * Удаления нет: отменённая запись остаётся видна, но в суммы не входит.
 */

import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import type { DealStore } from '../skills/deal-store.js';
import {
  CATEGORIES,
  LEDGER_AMOUNT_MAX,
  LEDGER_NOTE_MAX,
  NAMED_PERIODS,
  kindOf,
  periodDays,
  shiftDay,
  totalsOf,
  type LedgerEntry,
  type LedgerPeriod,
} from '../skills/ledger.js';
import { LEDGER_LIST, type LedgerStore } from '../skills/ledger-store.js';
import { CURRENCIES } from '../skills/money.js';

export const LEDGER_EDITS_PER_MINUTE = 60;
/** Записать можно и прошлые годы, но не опечатку вроде 0227 года. */
const OLDEST_DAYS = 3_660;

export interface LedgerRouterDeps {
  enabledFor: (userId: string) => boolean;
  store: () => LedgerStore | null;
  /** Валюта бизнеса и свои сделки. */
  deals: () => Pick<DealStore, 'settings'> | null;
  /** Сегодня по часам владельца, `2027-01-13`. */
  today: (userId: string) => Promise<string>;
  now?: () => number;
}

const periodSchema = z
  .union([z.enum(NAMED_PERIODS), z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/)])
  .default('month');
/** Приход это или расход, видно по категории. */
const fields = {
  amount: z
    .number()
    .positive()
    .max(LEDGER_AMOUNT_MAX)
    .transform((value) => Math.round(value * 100) / 100)
    .refine((value) => value > 0),
  currency: z.enum(CURRENCIES),
  category: z.enum(CATEGORIES),
  note: z.string().trim().min(1).max(LEDGER_NOTE_MAX).nullable(),
  occurredOn: z.iso.date(),
};
const createSchema = z.strictObject({ ...fields, note: fields.note.default(null), key: z.uuid() });
const patchSchema = z
  .strictObject({ ...fields, voided: z.boolean() })
  .partial()
  .refine((value) => Object.keys(value).length > 0);

export const ledgerView = (entry: LedgerEntry & { deal?: string | null }) => ({
  id: entry.id,
  kind: entry.kind,
  amount: entry.amount,
  currency: entry.currency,
  category: entry.category,
  note: entry.note,
  occurredOn: entry.occurredOn,
  source: entry.source,
  /** Чья это сделка — словами. */
  deal: entry.deal ?? null,
  voided: entry.voidedAt !== null,
  createdAt: entry.createdAt,
});

export function createLedgerRouter(deps: LedgerRouterDeps): Router {
  const router = Router();
  const base = '/ledger';
  const edits = new RateLimiter(60_000, LEDGER_EDITS_PER_MINUTE, deps.now ?? Date.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
      next();
      return;
    }
    sendError(response, 503, 'feature_unavailable', '«Деньги» пока недоступны.', {
      feature: 'skills',
    });
  });

  const on =
    (
      run: (
        userId: string,
        store: LedgerStore,
        request: Request,
        response: Response,
      ) => Promise<unknown>,
    ): RequestHandler =>
    (request: Request, response: Response, next: NextFunction) => {
      const store = deps.store();
      if (!store) {
        sendError(response, 503, 'ledger_unavailable', '«Деньги» сейчас недоступны.');
        return;
      }
      if (request.method !== 'GET' && edits.hit(request.user!.id)) {
        sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
        return;
      }
      run(request.user!.id, store, request, response).catch(next);
    };
  const invalid = (response: Response) =>
    sendError(response, 400, 'invalid_request', 'Проверьте поля записи.');
  /** День записи: не из будущего. */
  const dayFits = async (userId: string, day: string) => {
    const today = await deps.today(userId);
    return day <= today && day >= shiftDay(today, -OLDEST_DAYS);
  };

  router.get(
    base,
    on(async (userId, store, request, response) => {
      const period = periodSchema.safeParse(request.query.period);
      if (!period.success) return invalid(response);
      const today = await deps.today(userId);
      const range = periodDays(period.data as LedgerPeriod, today);
      if (!range) return invalid(response);
      const [entries, categories, previous, settings] = await Promise.all([
        store.list(userId, range),
        store.sums(userId, range),
        store.sums(userId, range.previous),
        deps.deals()!.settings(userId),
      ]);
      response.json({
        currency: settings.currency,
        today,
        from: range.from,
        to: range.to,
        entries: entries.map(ledgerView),
        /** Показаны не все: суммы всё равно полные. */
        cut: entries.length === LEDGER_LIST,
        totals: totalsOf(categories),
        categories,
        previous: totalsOf(previous),
      });
    }),
  );

  router.post(
    base,
    on(async (userId, store, request, response) => {
      const body = createSchema.safeParse(request.body);
      if (!body.success || !(await dayFits(userId, body.data.occurredOn))) return invalid(response);
      const { key, ...input } = body.data;
      const entry = await store.add(userId, {
        ...input,
        kind: kindOf(input.category),
        source: 'manual',
        sourceKey: `web:${key}`,
      });
      response.status(201).json({ entry: ledgerView(entry) });
    }),
  );

  router.patch(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const body = patchSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const { occurredOn, category } = body.data;
      if (occurredOn && !(await dayFits(userId, occurredOn))) return invalid(response);
      const entry = await store.edit(userId, String(request.params.id), {
        ...body.data,
        ...(category ? { kind: kindOf(category) } : {}),
      });
      if (!entry) return sendError(response, 404, 'not_found', 'Запись не найдена.');
      response.json({ entry: ledgerView(entry) });
    }),
  );

  return router;
}
