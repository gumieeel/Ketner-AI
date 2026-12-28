/**
 * Документы владельца в кабинете (docs/SKILLS_V4.md, 4.1): загрузить, сверить поля, записать расход.
 *
 *   GET   /api/papers             — последние документы, без убранных
 *   POST  /api/papers             — `{ images }` (страницы одного документа) или `{ text, cut }` из PDF
 *   PATCH /api/papers/:id         — `{ fields }` — поля после сверки или `{ dismissed }` — убрать, вернуть
 *   POST  /api/papers/:id/expense — записать расход; второй раз — та же запись
 *
 * Только вошедшему, которому открыты умения. Владелец — в каждом запросе к базе. Файл превращает в
 * картинки или текст браузер; картинки уходят модели и нигде не сохраняются.
 */

import { createHash } from 'node:crypto';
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
import { EXPENSE_CATEGORIES, LEDGER_AMOUNT_MAX, shiftDay } from '../skills/ledger.js';
import { CURRENCIES } from '../skills/money.js';
import type { PaperCommands, PaperTaken } from '../skills/paper-commands.js';
import { PAPER_PAGES } from '../skills/paper-reader.js';
import type { ListedPaper, PaperStore } from '../skills/paper-store.js';
import { COUNTERPARTY_MAX, DOC_NUMBER_MAX, PAPER_KINDS } from '../skills/papers.js';
import { PDF_CHARS } from '../skills/pdf-text.js';

export const PAPER_EDITS_PER_MINUTE = 60;
/** Страница 1024 px — до 400 КБ; больше — браузер её не уменьшил. */
const IMAGE_CHARS = 1_100_000;
/** Лист может быть старым, а срок — далёким; опечатку вроде 0227 года не берём. */
const DAYS_AWAY = 3_660;

export interface PapersRouterDeps {
  papers: Pick<PaperCommands, 'open' | 'take' | 'spend'>;
  store: () => PaperStore | null;
  deals: () => Pick<DealStore, 'settings'> | null;
  /** Сегодня по часам владельца, `2027-01-13`. */
  today: (userId: string) => Promise<string>;
  now?: () => number;
}

/** Настоящее начало JPEG в base64: байты FF D8 FF. */
const image = z
  .string()
  .max(IMAGE_CHARS)
  .regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/);
const uploadSchema = z.union([
  z.strictObject({ images: z.array(image).min(1).max(PAPER_PAGES) }),
  z.strictObject({ text: z.string().trim().min(1).max(PDF_CHARS), cut: z.boolean() }),
]);
const line = (max: number) => z.string().trim().min(1).max(max).nullable();
const patchSchema = z.union([
  z.strictObject({ dismissed: z.boolean() }),
  z.strictObject({
    fields: z.strictObject({
      kind: z.enum(PAPER_KINDS),
      counterparty: line(COUNTERPARTY_MAX),
      number: line(DOC_NUMBER_MAX),
      docDate: z.iso.date().nullable(),
      dueOn: z.iso.date().nullable(),
      amount: z
        .number()
        .positive()
        .max(LEDGER_AMOUNT_MAX)
        .transform((value) => Math.round(value * 100) / 100)
        .refine((value) => value > 0)
        .nullable(),
      currency: z.enum(CURRENCIES),
      category: z.enum(EXPENSE_CATEGORIES),
    }),
  }),
]);

const REFUSAL: Record<
  Exclude<PaperTaken, { ok: true }>['reason'],
  [status: number, code: string, message: string]
> = {
  limit: [429, 'papers_limit', 'Сегодня документов уже много. Продолжите завтра.'],
  none: [422, 'not_a_paper', 'Не вижу здесь чека или документа.'],
  failed: [502, 'paper_unread', 'Не получилось прочитать. Попробуйте чуть позже.'],
  // PDF на этом пути открывает браузер.
  busy: [502, 'paper_unread', 'Не получилось прочитать. Попробуйте чуть позже.'],
  scan: [422, 'not_a_paper', 'Не вижу здесь чека или документа.'],
  encrypted: [422, 'not_a_paper', 'Не вижу здесь чека или документа.'],
  unreadable: [422, 'not_a_paper', 'Не вижу здесь чека или документа.'],
};

const paperView = (paper: ListedPaper, twin = false) => ({
  id: paper.id,
  kind: paper.kind,
  counterparty: paper.counterparty,
  number: paper.number,
  docDate: paper.docDate,
  dueOn: paper.dueOn,
  amount: paper.amount,
  currency: paper.currency,
  category: paper.category,
  items: paper.items,
  /** Прочитано неуверенно: сверить с листом. */
  unsure: paper.unsure,
  source: paper.source,
  deal: paper.deal,
  recorded: paper.recorded,
  dismissed: paper.status === 'dismissed',
  /** Похожий документ уже записан. */
  twin,
  createdAt: paper.createdAt,
});

export function createPapersRouter(deps: PapersRouterDeps): Router {
  const router = Router();
  const base = '/papers';
  const edits = new RateLimiter(60_000, PAPER_EDITS_PER_MINUTE, deps.now ?? Date.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.papers.open(request.user!.id)) {
      next();
      return;
    }
    sendError(response, 503, 'feature_unavailable', 'Документы пока недоступны.', {
      feature: 'skills',
    });
  });

  const on =
    (
      run: (
        userId: string,
        store: PaperStore,
        request: Request,
        response: Response,
      ) => Promise<unknown>,
    ): RequestHandler =>
    (request: Request, response: Response, next: NextFunction) => {
      const store = deps.store();
      if (!store) {
        sendError(response, 503, 'papers_unavailable', 'Документы сейчас недоступны.');
        return;
      }
      if (request.method !== 'GET' && edits.hit(request.user!.id)) {
        sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
        return;
      }
      run(request.user!.id, store, request, response).catch(next);
    };
  const invalid = (response: Response) =>
    sendError(response, 400, 'invalid_request', 'Проверьте поля документа.');
  const missing = (response: Response) =>
    sendError(response, 404, 'not_found', 'Документ не найден.');
  const send = async (
    response: Response,
    store: PaperStore,
    userId: string,
    id: string,
    status = 200,
  ) => {
    const [paper] = await store.list(userId, id);
    if (!paper) return missing(response);
    const twin = !paper.recorded && (await store.recordedTwin(userId, paper)) !== null;
    response.status(status).json({ paper: paperView(paper, twin) });
  };

  router.get(
    base,
    on(async (userId, store, _request, response) => {
      const [papers, settings, today] = await Promise.all([
        store.list(userId),
        deps.deals()!.settings(userId),
        deps.today(userId),
      ]);
      response.json({
        currency: settings.currency,
        today,
        papers: papers.map((paper) => paperView(paper)),
      });
    }),
  );

  router.post(
    base,
    on(async (userId, store, request, response) => {
      const body = uploadSchema.safeParse(request.body);
      if (!body.success) {
        return sendError(response, 400, 'invalid_request', 'Файл не подходит. Загрузите фото.');
      }
      const source = body.data;
      const taken = await deps.papers.take(
        userId,
        {
          fileHash: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
          load: async () => ({ ok: true, ...source }),
          origin: { source: 'web', telegramFileId: null, pdf: 'text' in source },
        },
        await deps.today(userId),
      );
      if (!taken.ok) return sendError(response, ...REFUSAL[taken.reason]);
      await send(response, store, userId, taken.paper.id, 201);
    }),
  );

  router.patch(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const id = String(request.params.id);
      const body = patchSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const [paper] = await store.list(userId, id);
      if (!paper) return missing(response);
      const locked = () =>
        sendError(
          response,
          409,
          'already_recorded',
          'Расход уже записан. Правьте его в списке записей.',
        );
      if (paper.recorded) return locked();
      if ('dismissed' in body.data) {
        await store.edit(userId, id, { status: body.data.dismissed ? 'dismissed' : 'review' });
      } else {
        const { fields } = body.data;
        const today = await deps.today(userId);
        const fits = (day: string | null, last: string) =>
          day === null || (day >= shiftDay(today, -DAYS_AWAY) && day <= last);
        if (!fits(fields.docDate, today) || !fits(fields.dueOn, shiftDay(today, DAYS_AWAY))) {
          return invalid(response);
        }
        if (!(await store.fill(userId, id, fields))) return locked();
      }
      await send(response, store, userId, id);
    }),
  );

  router.post(
    `${base}/:id/expense`,
    on(async (userId, store, request, response) => {
      const paper = await store.get(userId, String(request.params.id));
      if (!paper) return missing(response);
      if (!(await deps.papers.spend(userId, paper, await deps.today(userId)))) {
        return sendError(response, 409, 'no_amount', 'Сначала укажите сумму.');
      }
      await send(response, store, userId, paper.id);
    }),
  );

  return router;
}
