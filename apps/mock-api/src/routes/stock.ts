/**
 * Остатки владельца (docs/SKILLS_V4.md, 3.4): товары, приход, расход, пересчёт и порог предупреждения.
 *
 *   GET   /api/stock              — товары и сколько осталось
 *   POST  /api/stock              — новый товар; `left` — сколько его сейчас
 *   GET   /api/stock/:id          — товар и последние движения
 *   PATCH /api/stock/:id          — имя, порог `lowAt`, `archived` — убрать из списка
 *   POST  /api/stock/:id/moves    — движение; `key` — чтобы двойное нажатие не записало дважды
 *   PATCH /api/stock/moves/:id    — `voided`: отменить или вернуть
 *
 * Только вошедшему, которому открыты умения (skills/switch.ts). Владелец — в каждом запросе к базе.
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
import type { StockStore } from '../skills/stock-store.js';
import {
  STOCK_ITEMS_MAX,
  STOCK_NAME_MAX,
  STOCK_QUANTITY_MAX,
  STOCK_REASONS,
  STOCK_UNITS,
  isLow,
  milli,
  sameName,
  type StockItem,
  type StockMove,
} from '../skills/stock.js';

export const STOCK_EDITS_PER_MINUTE = 60;

export interface StockRouterDeps {
  enabledFor: (userId: string) => boolean;
  store: () => StockStore | null;
  now?: () => number;
}

const quantity = z.number().min(0).max(STOCK_QUANTITY_MAX).transform(milli);
const name = z
  .string()
  .transform((value) => value.replace(/\s+/gu, ' ').trim())
  .pipe(z.string().min(1).max(STOCK_NAME_MAX));
const createSchema = z.strictObject({
  name,
  unit: z.enum(STOCK_UNITS),
  left: quantity.default(0),
  lowAt: quantity.nullable().default(null),
});
const patchSchema = z
  .strictObject({ name, lowAt: quantity.nullable(), archived: z.literal(true) })
  .partial()
  .refine((value) => Object.keys(value).length > 0);
const moveSchema = z
  .strictObject({ reason: z.enum(STOCK_REASONS), quantity, key: z.uuid() })
  // «Осталось 0» — обычное дело, «пришло 0» — пустая запись.
  .refine((move) => move.quantity > 0 || move.reason === 'recount');
const voidSchema = z.strictObject({ voided: z.boolean() });

const itemView = (item: StockItem) => ({
  id: item.id,
  name: item.name,
  unit: item.unit,
  left: item.left,
  lowAt: item.lowAt,
  low: isLow(item),
});
const moveView = (move: StockMove) => ({
  id: move.id,
  quantity: move.quantity,
  reason: move.reason,
  voided: move.voidedAt !== null,
  createdAt: move.createdAt,
});

export function createStockRouter(deps: StockRouterDeps): Router {
  const router = Router();
  const base = '/stock';
  const edits = new RateLimiter(60_000, STOCK_EDITS_PER_MINUTE, deps.now ?? Date.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
      next();
      return;
    }
    sendError(response, 503, 'feature_unavailable', '«Остатки» пока недоступны.', {
      feature: 'skills',
    });
  });

  const on =
    (
      run: (
        userId: string,
        store: StockStore,
        request: Request,
        response: Response,
      ) => Promise<unknown>,
    ): RequestHandler =>
    (request: Request, response: Response, next: NextFunction) => {
      const store = deps.store();
      if (!store) {
        sendError(response, 503, 'stock_unavailable', '«Остатки» сейчас недоступны.');
        return;
      }
      if (request.method !== 'GET' && edits.hit(request.user!.id)) {
        sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
        return;
      }
      run(request.user!.id, store, request, response).catch(next);
    };
  const invalid = (response: Response) =>
    sendError(response, 400, 'invalid_request', 'Проверьте поля товара.');
  const missing = (response: Response) => sendError(response, 404, 'not_found', 'Товар не найден.');
  const taken = (response: Response) =>
    sendError(response, 409, 'name_taken', 'Товар с таким названием уже есть.');
  /** Нехватку владелец видит на экране: бот о ней второй раз не скажет. */
  const changed = async (userId: string, store: StockStore, item: StockItem) => {
    await store.claimLow(userId, item.id);
    return itemView(item);
  };

  router.get(
    base,
    on(async (userId, store, _request, response) => {
      const items = await store.items(userId);
      response.json({ items: items.map(itemView), limit: STOCK_ITEMS_MAX });
    }),
  );

  router.post(
    base,
    on(async (userId, store, request, response) => {
      const body = createSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const { left, lowAt, ...input } = body.data;
      const items = await store.items(userId);
      if (items.some((item) => sameName(item.name, input.name))) return taken(response);
      const made = await store.add(userId, input.name, input.unit);
      if (!made) {
        return sendError(response, 409, 'limit_reached', `Не больше ${STOCK_ITEMS_MAX} товаров.`);
      }
      if (left > 0) {
        await store.move(userId, {
          itemId: made.id,
          quantity: left,
          reason: 'recount',
          sourceKey: null,
        });
      }
      if (lowAt !== null) await store.edit(userId, made.id, { lowAt });
      const item = (await store.get(userId, made.id)) ?? made;
      response.status(201).json({ item: await changed(userId, store, item) });
    }),
  );

  router.get(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const item = await store.get(userId, String(request.params.id));
      if (!item) return missing(response);
      const moves = await store.history(userId, item.id);
      response.json({ item: itemView(item), moves: moves.map(moveView) });
    }),
  );

  router.patch(
    `${base}/moves/:id`,
    on(async (userId, store, request, response) => {
      const body = voidSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const done = await store.undo(userId, String(request.params.id), body.data.voided);
      if (!done) return sendError(response, 404, 'not_found', 'Запись не найдена.');
      response.json({ item: await changed(userId, store, done.item), move: moveView(done.move) });
    }),
  );

  router.patch(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const body = patchSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      // `archived_at` в ответе уже стоит, поэтому товар ещё виден один раз.
      const item = await store.edit(userId, String(request.params.id), body.data);
      if (item === 'name_taken') return taken(response);
      if (!item) return missing(response);
      response.json({ item: await changed(userId, store, item) });
    }),
  );

  router.post(
    `${base}/:id/moves`,
    on(async (userId, store, request, response) => {
      const body = moveSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const { reason, key } = body.data;
      const gives = reason === 'in' || reason === 'recount';
      const done = await store.move(userId, {
        itemId: String(request.params.id),
        quantity: gives ? body.data.quantity : -body.data.quantity,
        reason,
        sourceKey: `web:${key}`,
      });
      if (!done) return missing(response);
      response.status(201).json({
        item: await changed(userId, store, done.item),
        /** `null` — пересчитали, а остаток такой же. */
        move: done.move && moveView(done.move),
      });
    }),
  );

  return router;
}
