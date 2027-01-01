/**
 * Выгрузка (docs/SKILLS_V4.md, 3.5): файл CSV и листы в Google Таблице владельца.
 *
 *   GET  /api/exports/ledger.csv?period=month&lang=ru — деньги за период
 *   GET  /api/exports/deals.csv?lang=ru               — сделки
 *   GET  /api/exports/stock.csv?lang=ru               — остатки
 *   GET  /api/exports/customers.csv?lang=ru           — клиенты
 *   GET  /api/exports/sheet                           — обновляются ли листы, когда и что мешает
 *   PUT  /api/exports/sheet {enabled}                 — включить (листы обновятся сразу) или выключить
 *   POST /api/exports/sheet                           — обновить сейчас
 *
 * Только вошедшему, которому открыты умения. Владелец — в каждом запросе к базе.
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
import type { CustomerStore } from '../skills/customer-store.js';
import type { DealStore } from '../skills/deal-store.js';
import {
  EXPORT_ROWS,
  csvOf,
  customersTable,
  dealsTable,
  fileName,
  ledgerTable,
  stockTable,
} from '../skills/export.js';
import type { LedgerStore } from '../skills/ledger-store.js';
import { dayOf, periodDays, readPeriod } from '../skills/ledger.js';
import type { StockStore } from '../skills/stock-store.js';
import type { SheetExport } from '../skills/sheet-export.js';

export const FILES_PER_MINUTE = 20;
export const SHEET_RUNS_PER_MINUTE = 5;

export interface ExportsRouterDeps {
  enabledFor: (userId: string) => boolean;
  ledger: () => Pick<LedgerStore, 'list'> | null;
  deals: () => Pick<DealStore, 'all'> | null;
  stock: () => Pick<StockStore, 'items'> | null;
  customers?: () => Pick<CustomerStore, 'list'> | null;
  sheet: Pick<SheetExport, 'view' | 'run' | 'save'>;
  timeZoneOf: (userId: string) => Promise<string>;
  now?: () => number;
}

export function createExportsRouter(deps: ExportsRouterDeps): Router {
  const router = Router();
  const now = deps.now ?? Date.now;
  const files = new RateLimiter(60_000, FILES_PER_MINUTE, now);
  const runs = new RateLimiter(60_000, SHEET_RUNS_PER_MINUTE, now);

  router.use('/exports', requireAuth, (request, response, next) => {
    if (!deps.enabledFor(request.user!.id)) {
      sendError(response, 503, 'feature_unavailable', 'Выгрузка пока недоступна.', {
        feature: 'skills',
      });
    } else if (!deps.ledger() || !deps.deals() || !deps.stock()) {
      sendError(response, 503, 'exports_unavailable', 'Выгрузка сейчас недоступна.');
    } else next();
  });

  const on =
    (
      limiter: RateLimiter | null,
      run: (userId: string, request: Request, response: Response) => Promise<unknown>,
    ): RequestHandler =>
    (request: Request, response: Response, next: NextFunction) => {
      if (limiter?.hit(request.user!.id)) {
        sendError(response, 429, 'rate_limited', 'Слишком часто. Подождите минуту.');
        return;
      }
      run(request.user!.id, request, response).catch(next);
    };
  const send = (response: Response, name: string, csv: string) => {
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(csv);
  };
  const english = (request: Request) => request.query.lang === 'en';

  router.get(
    '/exports/ledger.csv',
    on(files, async (userId, request, response) => {
      const today = dayOf(now(), await deps.timeZoneOf(userId));
      const period = readPeriod(request.query.period ?? 'month');
      const range = period && periodDays(period, today);
      if (!range) return sendError(response, 400, 'invalid_request', 'Проверьте период.');
      const entries = await deps.ledger()!.list(userId, range, EXPORT_ROWS, false);
      const name = fileName('ledger', range.from, range.to);
      send(response, name, csvOf(ledgerTable(entries), english(request)));
    }),
  );

  router.get(
    '/exports/deals.csv',
    on(files, async (userId, request, response) => {
      const timeZone = await deps.timeZoneOf(userId);
      const found = await deps.deals()!.all(userId, EXPORT_ROWS);
      const name = fileName('deals', dayOf(now(), timeZone));
      send(response, name, csvOf(dealsTable(found, timeZone), english(request)));
    }),
  );

  router.get(
    '/exports/stock.csv',
    on(files, async (userId, request, response) => {
      const name = fileName('stock', dayOf(now(), await deps.timeZoneOf(userId)));
      const items = await deps.stock()!.items(userId);
      send(response, name, csvOf(stockTable(items), english(request)));
    }),
  );

  router.get(
    '/exports/customers.csv',
    on(files, async (userId, request, response) => {
      const store = deps.customers?.();
      if (!store) return sendError(response, 503, 'exports_unavailable', 'Выгрузка недоступна.');
      const timeZone = await deps.timeZoneOf(userId);
      const { customers } = await store.list(userId, { limit: EXPORT_ROWS });
      const name = fileName('customers', dayOf(now(), timeZone));
      send(response, name, csvOf(customersTable(customers, timeZone), english(request)));
    }),
  );

  const view = async (userId: string, response: Response) =>
    response.json(await deps.sheet.view(userId));
  router.get(
    '/exports/sheet',
    on(null, (userId, _request, response) => view(userId, response)),
  );
  router.put(
    '/exports/sheet',
    on(runs, async (userId, request, response) => {
      const body = z.strictObject({ enabled: z.boolean() }).safeParse(request.body);
      if (!body.success) return sendError(response, 400, 'invalid_request', 'Проверьте запрос.');
      await deps.sheet.save(userId, body.data.enabled);
      // Сразу видно, получилось ли; сбой останется в ответе.
      if (body.data.enabled) await deps.sheet.run(userId);
      await view(userId, response);
    }),
  );
  router.post(
    '/exports/sheet',
    on(runs, async (userId, _request, response) => {
      await deps.sheet.run(userId);
      await view(userId, response);
    }),
  );
  return router;
}
