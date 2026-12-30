/**
 * Исходящие документы в кабинете (docs/SKILLS_V4.md, 4.2–4.3): КП, счета, акты, договоры. Новый документ
 * просят у бота; здесь его правят по полям, без модели.
 *
 *   GET    /api/documents              — последние 100, без убранных
 *   PATCH  /api/documents/:id          — `{ customer, lines, fields }`; готовый снова становится черновиком
 *   DELETE /api/documents/:id          — убрать черновик
 *   DELETE /api/documents/:id/customer — стереть данные клиента (skills/customer-erase.ts)
 *   POST   /api/documents/:id/approve  — «Готово»: день, срок, ссылка, этап сделки
 *   POST   /api/documents/:id/link     — новая ссылка; DELETE — отозвать
 *   GET    /api/documents/:id/pdf      — файл; у черновика — без даты и срока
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
import { dealText } from '../skills/deals.js';
import {
  FIELD_VALUE_MAX,
  FIELDS_MAX,
  fieldsIn,
  filledByCode,
  missingFields,
} from '../skills/doc-templates.js';
import type { CustomerErase } from '../skills/customer-erase.js';
import type { OfferCommands } from '../skills/offer-commands.js';
import { documentFileName, documentPdf, printedOffer } from '../skills/offer-pdf.js';
import {
  LINE_TITLE_MAX,
  OFFER_LINES_MAX,
  PRICE_MAX,
  QTY_MAX,
  UNIT_MAX,
  lineTotal,
  offerTotal,
} from '../skills/offers.js';
import type { Outgoing, OutgoingStore } from '../skills/outgoing-store.js';

export const DOCUMENT_EDITS_PER_MINUTE = 60;
export const OWN_FILES_PER_MINUTE = 20;

export interface DocumentsDeps {
  offers: Pick<OfferCommands, 'open' | 'finish'>;
  store: () => OutgoingStore | null;
  /** Сегодня по часам владельца, `2027-01-13`. */
  today: (userId: string) => Promise<string>;
  url: (path: string) => string;
  erase?: () => Pick<CustomerErase, 'byDeal' | 'byDocument'> | null;
  now?: () => number;
}

const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;
const patchSchema = z.strictObject({
  customer: z.string().trim().max(200),
  lines: z
    .array(
      z.strictObject({
        title: z.string().trim().min(1).max(LINE_TITLE_MAX),
        qty: z
          .number()
          .max(QTY_MAX)
          .transform((value) => round(value, 3))
          .refine((value) => value > 0),
        unit: z.string().trim().max(UNIT_MAX).nullable(),
        price: z
          .number()
          .max(PRICE_MAX)
          .transform((value) => round(value, 2))
          .refine((value) => value > 0)
          .nullable(),
        discount: z.number().min(0).max(100),
      }),
    )
    .max(OFFER_LINES_MAX),
  /** Поля шаблона: имя → значение; пустое — снова не заполнено. */
  fields: z
    .record(z.string().max(80), z.string().trim().max(FIELD_VALUE_MAX))
    .refine((fields) => Object.keys(fields).length <= FIELDS_MAX),
});

export function createDocumentsRouter(deps: DocumentsDeps): Router {
  const router = Router();
  const base = '/documents';
  const now = deps.now ?? Date.now;
  const edits = new RateLimiter(60_000, DOCUMENT_EDITS_PER_MINUTE, now);
  const files = new RateLimiter(60_000, OWN_FILES_PER_MINUTE, now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.offers.open(request.user!.id)) {
      next();
      return;
    }
    sendError(response, 503, 'feature_unavailable', 'Документы пока недоступны.', {
      feature: 'skills',
    });
  });

  const view = (offer: Outgoing) => {
    const missing = offer.own ? missingFields(offer) : [];
    return {
      id: offer.id,
      kind: offer.kind,
      number: offer.number,
      customer: offer.customer,
      ready: offer.status === 'approved',
      lines: offer.lines.map((line) => ({ ...line, total: lineTotal(line) })),
      amount: offer.amount,
      currency: offer.currency ?? 'KZT',
      day: offer.day,
      dueOn: offer.dueOn,
      own: offer.own,
      /** Что спрашивает шаблон; клиент — отдельным полем. */
      fields: (offer.own ? fieldsIn(offer.body) : [])
        .filter(({ key, name }) => Object.hasOwn(offer.fields, key) || missing.includes(name))
        .filter(({ key }) => key !== 'клиент')
        .map(({ key, name }) => ({ key, name, value: offer.fields[key] ?? '' })),
      link: offer.link && deps.url(`/d/${offer.link}`),
      linkUntil: offer.linkUntil,
      viewedAt: offer.viewedAt,
      createdAt: offer.createdAt,
    };
  };

  const on =
    (
      run: (
        userId: string,
        store: OutgoingStore,
        request: Request,
        response: Response,
      ) => Promise<unknown>,
    ): RequestHandler =>
    (request: Request, response: Response, next: NextFunction) => {
      const store = deps.store();
      if (!store) {
        sendError(response, 503, 'documents_unavailable', 'Документы сейчас недоступны.');
        return;
      }
      if (request.method !== 'GET' && edits.hit(request.user!.id)) {
        sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
        return;
      }
      run(request.user!.id, store, request, response).catch(next);
    };
  /** Свой и не убранный документ; иначе — 404. */
  const onOne = (
    run: (
      offer: Outgoing,
      store: OutgoingStore,
      request: Request,
      response: Response,
    ) => Promise<unknown>,
  ) =>
    on(async (userId, store, request, response) => {
      const offer = await store.get(userId, String(request.params.id));
      if (!offer || offer.status === 'cancelled') return missing(response);
      return run(offer, store, request, response);
    });
  const missing = (response: Response) =>
    sendError(response, 404, 'not_found', 'Документ не найден.');
  const send = (response: Response, offer: Outgoing | null) =>
    offer ? response.json({ document: view(offer) }) : missing(response);

  router.get(
    base,
    on(async (userId, store, _request, response) => {
      response.json({ documents: (await store.list(userId)).map(view) });
    }),
  );

  router.patch(
    `${base}/:id`,
    onOne(async (offer, store, request, response) => {
      const body = patchSchema.safeParse(request.body);
      // Позиции не добавляются документу, в котором их нет, и не пропадают там, где есть.
      if (!body.success || (body.data.lines.length === 0) !== (offer.lines.length === 0)) {
        return sendError(response, 400, 'invalid_request', 'Проверьте поля документа.');
      }
      const { lines, customer } = body.data;
      const known = new Set(
        fieldsIn(offer.body)
          .filter(({ key }) => key !== 'клиент' && !filledByCode(key, offer.kind))
          .map(({ key }) => key),
      );
      const fields = Object.entries(offer.own ? body.data.fields : {}).flatMap(([key, value]) => {
        const text = dealText(value, FIELD_VALUE_MAX);
        return known.has(key) && text ? [[key, text] as const] : [];
      });
      const saved = await store.edit(offer.userId, offer.id, {
        customer: dealText(customer, 200),
        lines: lines.map((line) => ({
          ...line,
          title: dealText(line.title, LINE_TITLE_MAX)!,
          unit: dealText(line.unit, UNIT_MAX),
        })),
        body: offer.body,
        own: offer.own,
        amount: offerTotal(lines),
        currency: offer.currency ?? 'KZT',
        words: offer.words,
        fields: Object.fromEntries(fields),
      });
      send(response, saved);
    }),
  );

  router.delete(
    `${base}/:id`,
    onOne(async (offer, store, _request, response) => {
      if (offer.status !== 'draft') {
        return sendError(response, 409, 'already_ready', 'Готовый документ убрать нельзя.');
      }
      await store.cancel(offer.userId, offer.id);
      response.json({ ok: true });
    }),
  );

  router.post(
    `${base}/:id/approve`,
    onOne(async (offer, _store, _request, response) => {
      const done = await deps.offers.finish(offer, await deps.today(offer.userId));
      if ('ready' in done) return send(response, done.ready);
      const [code, message] = {
        business: ['no_business', 'Сначала заполните название бизнеса и реквизиты.'],
        fields: ['not_filled', 'Заполните все поля и цены.'],
      }[done.needs] as [string, string];
      sendError(response, 409, code, message);
    }),
  );

  router.post(
    `${base}/:id/link`,
    onOne(async (offer, store, _request, response) =>
      send(response, await store.openLink(offer.userId, offer.id)),
    ),
  );
  /** Готовый документ без сделки: клиента стираем в нём самом, у сделки — в сделке. */
  router.delete(
    `${base}/:id/customer`,
    onOne(async (offer, _store, _request, response) => {
      const erase = deps.erase?.();
      if (!erase) {
        return sendError(response, 503, 'documents_unavailable', 'Документы сейчас недоступны.');
      }
      if (offer.dealId) await erase.byDeal(offer.userId, offer.dealId);
      else await erase.byDocument(offer.userId, offer.id);
      response.json({ ok: true });
    }),
  );
  router.delete(
    `${base}/:id/link`,
    onOne(async (offer, store, _request, response) =>
      send(response, await store.closeLink(offer.userId, offer.id)),
    ),
  );

  router.get(
    `${base}/:id/pdf`,
    onOne(async (offer, store, _request, response) => {
      if (files.hit(offer.userId)) {
        return sendError(response, 429, 'rate_limited', 'Слишком много файлов. Подождите минуту.');
      }
      const business = (await store.business(offer.userId)) ?? { name: '', details: '' };
      const file = await documentPdf(printedOffer(offer, business));
      response.type('application/pdf');
      response.setHeader('Cache-Control', 'private, no-store');
      response.setHeader(
        'Content-Disposition',
        `attachment; filename="${documentFileName(offer)}"`,
      );
      response.send(file);
    }),
  );

  return router;
}
