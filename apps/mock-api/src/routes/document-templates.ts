/**
 * Свои документы владельца (docs/SKILLS_V4.md, 4.3): шаблоны счёта, акта и договора, реквизиты.
 *
 *   GET    /api/document-templates         — шаблоны и реквизиты
 *   POST   /api/document-templates/fields  — `{ text }` → где в тексте поля, предложение ИИ
 *   PUT    /api/document-templates/:kind   — `{ body }` — сохранить свой текст
 *   DELETE /api/document-templates/:kind   — вернуть стандартный
 *   PUT    /api/business-card              — `{ name, details }` — название и реквизиты
 *
 * Только вошедшему, которому открыты умения. Владелец — в каждом запросе к базе. Файл превращает в текст
 * браузер; текст уходит модели только по кнопке «Найти поля».
 */

import { randomUUID } from 'node:crypto';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import type { AIGateway } from '../ai/gateway.js';
import type { TaskCaller } from '../discovery/run-task.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { dealText } from '../skills/deals.js';
import {
  OWN_FIELDS,
  TEMPLATE_CHARS,
  checkTemplate,
  fieldsIn,
  type TemplateProblem,
} from '../skills/doc-templates.js';
import { DOCUMENTS } from '../skills/document-kinds.js';
import type { OutgoingStore } from '../skills/outgoing-store.js';
import { TEMPLATE_READ_CHARS, readTemplate } from '../skills/template-reader.js';

export const TEMPLATE_READS_PER_DAY = 20;
export const TEMPLATE_EDITS_PER_MINUTE = 30;
/** КП пишет ИИ: своего текста у него пока нет. */
export const TEMPLATE_KINDS = ['invoice', 'act', 'contract'] as const;

export interface DocumentTemplatesDeps {
  enabledFor: (userId: string) => boolean;
  store: () => Pick<
    OutgoingStore,
    'templates' | 'saveTemplate' | 'dropTemplate' | 'business' | 'saveBusiness'
  > | null;
  gateway: Pick<AIGateway, 'stream'>;
  callerOf: (userId: string) => TaskCaller | null;
  now?: () => number;
}

const kindSchema = z.enum(TEMPLATE_KINDS);
const textSchema = z.strictObject({ text: z.string().trim().min(1).max(TEMPLATE_CHARS) });
const bodySchema = z.strictObject({ body: z.string().max(TEMPLATE_CHARS * 2) });
const cardSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  details: z.string().trim().max(500),
});
const PROBLEMS: Record<TemplateProblem, string> = {
  empty: 'Вставьте текст документа.',
  long: 'Документ слишком длинный: до 60 000 знаков.',
  lines: 'Поле {{позиции}} может быть только одно.',
  fields: 'Слишком много разных полей: до 40.',
  name: 'Проверьте поля: {{название}}, до 60 знаков, скобки закрыты.',
};

export function createDocumentTemplatesRouter(deps: DocumentTemplatesDeps): Router {
  const router = Router();
  const base = '/document-templates';
  const now = deps.now ?? Date.now;
  const edits = new RateLimiter(60_000, TEMPLATE_EDITS_PER_MINUTE, now);
  const reads = new RateLimiter(24 * 60 * 60_000, TEMPLATE_READS_PER_DAY, now);

  router.use([base, '/business-card'], requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
      next();
      return;
    }
    sendError(response, 503, 'feature_unavailable', 'Документы пока недоступны.', {
      feature: 'skills',
    });
  });

  type Store = NonNullable<ReturnType<DocumentTemplatesDeps['store']>>;
  const on =
    (
      run: (userId: string, store: Store, request: Request, response: Response) => Promise<unknown>,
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
  const invalid = (response: Response, message = 'Проверьте документ.') =>
    sendError(response, 400, 'invalid_request', message);
  const view = async (userId: string, store: Store) => {
    const [templates, business] = await Promise.all([
      store.templates(userId),
      store.business(userId),
    ]);
    return {
      business,
      ownFields: OWN_FIELDS,
      templates: TEMPLATE_KINDS.map((kind) => {
        const saved = templates.find((item) => item.kind === kind);
        return {
          kind,
          /** `null` — стандартный текст; у договора его нет. */
          body: saved?.body ?? null,
          fields: saved ? fieldsIn(saved.body).map(({ name }) => name) : [],
        };
      }),
    };
  };

  router.get(
    base,
    on(async (userId, store, _request, response) => {
      response.json(await view(userId, store));
    }),
  );

  router.post(
    `${base}/fields`,
    on(async (userId, _store, request, response) => {
      const body = textSchema.safeParse(request.body);
      if (!body.success) return invalid(response, PROBLEMS.long);
      const caller = deps.callerOf(userId);
      if (caller && reads.hit(userId)) {
        return sendError(response, 429, 'templates_limit', 'На сегодня хватит. Продолжите завтра.');
      }
      const { text } = body.data;
      const result =
        caller &&
        (await readTemplate({
          gateway: deps.gateway,
          caller,
          taskId: `template-${randomUUID()}`,
          text,
        }));
      if (!result?.ok) {
        console.warn(`[skills] поля шаблона не найдены (${result?.code ?? 'no_caller'})`);
        return sendError(
          response,
          502,
          'template_unread',
          'Не получилось найти поля. Попробуйте чуть позже или отметьте их сами.',
        );
      }
      response.json({ text, found: result.found, cut: text.length > TEMPLATE_READ_CHARS });
    }),
  );

  router.put(
    `${base}/:kind`,
    on(async (userId, store, request, response) => {
      const kind = kindSchema.safeParse(request.params.kind);
      const body = bodySchema.safeParse(request.body);
      if (!kind.success || !body.success) return invalid(response);
      const checked = checkTemplate(body.data.body);
      if (!checked.ok) return invalid(response, PROBLEMS[checked.problem]);
      await store.saveTemplate(userId, kind.data, DOCUMENTS[kind.data].title, checked.body);
      response.json(await view(userId, store));
    }),
  );

  router.delete(
    `${base}/:kind`,
    on(async (userId, store, request, response) => {
      const kind = kindSchema.safeParse(request.params.kind);
      if (!kind.success) return invalid(response);
      await store.dropTemplate(userId, kind.data);
      response.json(await view(userId, store));
    }),
  );

  router.put(
    '/business-card',
    on(async (userId, store, request, response) => {
      const body = cardSchema.safeParse(request.body);
      if (!body.success) return invalid(response, 'Нужно название; реквизиты — до 500 знаков.');
      await store.saveBusiness(userId, {
        name: dealText(body.data.name, 120)!,
        details: body.data.details.replace(/\r\n?/gu, '\n'),
      });
      response.json(await view(userId, store));
    }),
  );

  return router;
}
