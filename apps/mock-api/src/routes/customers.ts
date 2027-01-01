/**
 * «Клиенты» владельца (docs/SKILLS_V4.md, 2.7): своя база для бизнеса без CRM.
 *
 *   GET    /api/customers              — список: `?q=` поиск, `?filter=open|debt|quiet`, `?page=0`
 *   POST   /api/customers              — новый клиент
 *   POST   /api/customers/import       — строки файла, до 500 за раз
 *   GET    /api/customers/:id          — карточка: сделки, документы, оплаты, записи
 *   PATCH  /api/customers/:id          — правка; `version` — та, что владелец видел
 *   DELETE /api/customers/:id          — стереть данные клиента (skills/customer-erase.ts)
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
import { chatLinks } from '../scenarios/chat-links.js';
import type { CustomerErase } from '../skills/customer-erase.js';
import {
  CUSTOMER_PAGE,
  type CustomerRow,
  type CustomerStore,
  type Sum,
} from '../skills/customer-store.js';
import {
  CUSTOMER_FILTERS,
  CUSTOMER_NOTE_MAX,
  CUSTOMER_TAGS_MAX,
  CUSTOMER_TAG_CHARS,
  CUSTOMERS_MAX,
  IMPORT_ROWS,
  cleanCustomer,
  type Customer,
} from '../skills/customers.js';
import { CUSTOMER_MAX } from '../skills/deals.js';
import type { Debt } from '../skills/debts.js';
import { dealView } from './deals.js';

export const CUSTOMER_EDITS_PER_MINUTE = 60;

export interface CustomersRouterDeps {
  enabledFor: (userId: string) => boolean;
  store: () => CustomerStore | null;
  /** Кто должен, по сделкам (skills/debt-commands.ts). */
  debts: (userId: string) => Promise<readonly Debt[]>;
  erase: () => Pick<CustomerErase, 'byCustomer'> | null;
  /** «Продажи» включены: заявки сами становятся сделками и клиентами. */
  auto: (userId: string) => Promise<boolean>;
  now?: () => number;
}

const line = z.string().max(CUSTOMER_MAX).nullable();
const fields = {
  name: line,
  phone: line,
  email: line,
  note: z.string().max(CUSTOMER_NOTE_MAX).nullable(),
  tags: z.array(z.string().max(CUSTOMER_TAG_CHARS)).max(CUSTOMER_TAGS_MAX),
};
const createSchema = z.strictObject(fields).partial();
const patchSchema = z.strictObject({
  ...createSchema.shape,
  version: z.number().int().positive(),
});
/** Длинное в файле обрезаем, а не отказываем: из-за одной ячейки не должен пропасть весь файл. */
const cell = z.string().max(10_000).nullable().optional();
const importSchema = z.strictObject({
  rows: z
    .array(
      z.strictObject({
        name: cell,
        phone: cell,
        email: cell,
        note: cell,
        tags: z.array(z.string().max(1_000)).max(100).optional(),
      }),
    )
    .min(1)
    .max(IMPORT_ROWS),
});
const listSchema = z.object({
  q: z.string().max(100).default(''),
  filter: z.enum(CUSTOMER_FILTERS).default('all'),
  page: z.coerce.number().int().min(0).max(1_000).default(0),
});

const customerView = (customer: Customer) => ({
  id: customer.id,
  name: customer.name,
  phone: customer.phone,
  email: customer.email,
  note: customer.note,
  tags: customer.tags,
  source: customer.source,
  version: customer.version,
  createdAt: customer.createdAt,
});
const rowView = (row: CustomerRow, owes: Sum[]) => ({
  id: row.id,
  name: row.name,
  phone: row.phone,
  email: row.email,
  tags: row.tags,
  deals: row.deals,
  openDeals: row.openDeals,
  bought: row.bought,
  owes,
  lastAt: row.lastAt,
});

/** Долги по клиентам: в каждой валюте — одной суммой. */
function owesOf(debts: readonly Debt[], owners: ReadonlyMap<string, string>): Map<string, Sum[]> {
  const found = new Map<string, Sum[]>();
  for (const { dealId, left, currency } of debts) {
    const customer = dealId && owners.get(dealId);
    if (!customer) continue;
    const sums = found.get(customer) ?? [];
    const same = sums.find((sum) => sum.currency === currency);
    if (same) same.amount = Math.round((same.amount + left) * 100) / 100;
    else sums.push({ currency, amount: left });
    found.set(customer, sums);
  }
  return found;
}

export function createCustomersRouter(deps: CustomersRouterDeps): Router {
  const router = Router();
  const base = '/customers';
  const edits = new RateLimiter(60_000, CUSTOMER_EDITS_PER_MINUTE, deps.now ?? Date.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
      next();
      return;
    }
    sendError(response, 503, 'feature_unavailable', '«Клиенты» пока недоступны.', {
      feature: 'skills',
    });
  });

  const on =
    (
      run: (
        userId: string,
        store: CustomerStore,
        request: Request,
        response: Response,
      ) => Promise<unknown>,
    ): RequestHandler =>
    (request: Request, response: Response, next: NextFunction) => {
      const store = deps.store();
      if (!store) {
        sendError(response, 503, 'customers_unavailable', '«Клиенты» сейчас недоступны.');
        return;
      }
      if (request.method !== 'GET' && edits.hit(request.user!.id)) {
        sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
        return;
      }
      run(request.user!.id, store, request, response).catch(next);
    };
  const invalid = (response: Response) =>
    sendError(response, 400, 'invalid_request', 'Проверьте поля клиента.');
  const nobody = (response: Response) =>
    sendError(response, 400, 'customer_empty', 'Нужно имя, телефон или почта.');
  const missing = (response: Response) =>
    sendError(response, 404, 'not_found', 'Клиент не найден.');
  const taken = (response: Response, same: string | null) =>
    sendError(response, 409, 'customer_exists', 'Клиент с таким телефоном или почтой уже есть.', {
      customerId: same,
    });

  const owes = async (userId: string, store: CustomerStore) => {
    const debts = (await deps.debts(userId)).filter(({ dealId }) => dealId !== null);
    return owesOf(
      debts,
      await store.ofDeals(
        userId,
        debts.map(({ dealId }) => dealId!),
      ),
    );
  };

  router.get(
    base,
    on(async (userId, store, request, response) => {
      const query = listSchema.safeParse(request.query);
      if (!query.success) return invalid(response);
      const { q, filter, page } = query.data;
      // Новые сделки раскладывает обход раз в минуту; открыли список — ждать его не надо.
      if (page === 0 && q === '') await store.collect(userId);
      const debts = await owes(userId, store);
      const [{ customers, total }, all, auto] = await Promise.all([
        store.list(userId, {
          query: q,
          filter,
          page,
          ...(filter === 'debt' ? { among: [...debts.keys()] } : {}),
        }),
        store.count(userId),
        deps.auto(userId),
      ]);
      response.json({
        customers: customers.map((row) => rowView(row, debts.get(row.id) ?? [])),
        /** Подходит под поиск и фильтр. */
        total,
        /** Всего в базе. */
        all,
        pageSize: CUSTOMER_PAGE,
        auto,
      });
    }),
  );

  router.post(
    base,
    on(async (userId, store, request, response) => {
      const body = createSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const customer = cleanCustomer(body.data);
      if (!customer) return nobody(response);
      if ((await store.count(userId)) >= CUSTOMERS_MAX) {
        return sendError(response, 409, 'limit_reached', `Не больше ${CUSTOMERS_MAX} клиентов.`);
      }
      const made = await store.add(userId, customer);
      if (!made.ok) return taken(response, made.same);
      response.status(201).json({ customer: customerView(made.customer) });
    }),
  );

  router.post(
    `${base}/import`,
    on(async (userId, store, request, response) => {
      const body = importSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      response.json(await store.import(userId, body.data.rows));
    }),
  );

  router.get(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const customer = await store.get(userId, String(request.params.id));
      if (!customer) return missing(response);
      const [history, bought, debts] = await Promise.all([
        store.history(userId, customer.id),
        store.bought(userId, customer.id),
        owes(userId, store),
      ]);
      response.json({
        customer: customerView(customer),
        bought,
        owes: debts.get(customer.id) ?? [],
        links: chatLinks(customer.phone, ''),
        ...history,
        deals: history.deals.map(dealView),
      });
    }),
  );

  router.patch(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const body = patchSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const { version, ...change } = body.data;
      const old = await store.get(userId, String(request.params.id));
      if (!old) return missing(response);
      const customer = cleanCustomer({ ...old, ...change });
      if (!customer) return nobody(response);
      const result = await store.edit(userId, old.id, customer, version);
      if (result.ok) {
        response.json({ customer: customerView(result.customer) });
        return;
      }
      if (result.why === 'taken') return taken(response, result.same);
      if (result.why === 'missing') return missing(response);
      sendError(response, 409, 'customer_changed', 'Карточку уже изменили. Обновите страницу.');
    }),
  );

  router.delete(
    `${base}/:id`,
    on(async (userId, _store, request, response) => {
      const erase = deps.erase();
      if (!erase) {
        return sendError(response, 503, 'customers_unavailable', '«Клиенты» сейчас недоступны.');
      }
      const erased = await erase.byCustomer(userId, String(request.params.id));
      if (!erased) return missing(response);
      response.json(erased);
    }),
  );

  return router;
}
