/**
 * Документы бизнеса, по которым отвечает ИИ (docs/SKILLS_V4.md, 4.4).
 *
 *   GET    /api/business-files      — список без текста и сколько места занято
 *   POST   /api/business-files      — извлечённый браузером текст `{ name, format, sizeBytes, sections }`
 *   PATCH  /api/business-files/:id  — `{ forCustomers }`: отвечать ли по нему клиентам
 *   DELETE /api/business-files/:id  — убрать документ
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
import { buildMaterial, extractedDocumentSchema } from '../builder/tools/materials.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { FILES_CHARS, FILES_MAX, type BusinessFileStore } from '../skills/file-store.js';

export const FILE_EDITS_PER_MINUTE = 20;
const patchSchema = z.strictObject({ forCustomers: z.boolean() });

export interface BusinessFilesDeps {
  enabledFor: (userId: string) => boolean;
  store: () => BusinessFileStore | null;
  now?: () => number;
}

export function createBusinessFilesRouter(deps: BusinessFilesDeps): Router {
  const router = Router();
  const base = '/business-files';
  const edits = new RateLimiter(60_000, FILE_EDITS_PER_MINUTE, deps.now ?? Date.now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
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
        store: BusinessFileStore,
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

  router.get(
    base,
    on(async (userId, store, _request, response) => {
      const files = await store.list(userId);
      const chars = files.reduce((sum, { charCount }) => sum + charCount, 0);
      response.json({ files, usage: { chars, maxChars: FILES_CHARS, maxFiles: FILES_MAX } });
    }),
  );

  router.post(
    base,
    on(async (userId, store, request, response) => {
      const parsed = extractedDocumentSchema.safeParse(request.body);
      if (!parsed.success) {
        return sendError(response, 400, 'invalid_request', 'Не получилось прочитать документ.');
      }
      const built = buildMaterial(parsed.data);
      if (!built.ok) {
        return built.code === 'material_no_text'
          ? sendError(response, 422, 'material_no_text', 'В файле нет текста — похоже, это скан.')
          : sendError(response, 413, 'material_too_large', 'Документ длиннее 200 000 знаков.');
      }
      const result = await store.add(userId, built);
      if (result.status === 'full') {
        return sendError(
          response,
          409,
          'files_limit',
          `Больше не помещается: до ${FILES_MAX} документов. Уберите ненужные.`,
        );
      }
      response
        .status(result.status === 'created' ? 201 : 200)
        .json({ file: result.file, duplicate: result.status === 'duplicate' });
    }),
  );

  router.patch(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const body = patchSchema.safeParse(request.body);
      if (!body.success) return sendError(response, 400, 'invalid_request', 'Проверьте запрос.');
      const file = await store.setForCustomers(
        userId,
        String(request.params.id),
        body.data.forCustomers,
      );
      if (!file) return sendError(response, 404, 'not_found', 'Такого документа уже нет.');
      response.json({ file });
    }),
  );

  router.delete(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      if (!(await store.remove(userId, String(request.params.id)))) {
        return sendError(response, 404, 'not_found', 'Такого документа уже нет.');
      }
      response.json({ ok: true });
    }),
  );

  return router;
}
