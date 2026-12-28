/**
 * Приём заявок с форм сайта (docs/CORE_V3.md, раздел 7).
 *
 * Снаружи, без входа:
 *   POST /api/forms/:id/:secret            — заявка (Tilda и любая форма, которая умеет POST)
 *
 * Владельцу (доступ — как у сценариев, routes/scenarios.ts):
 *   GET    /api/scenarios/forms            — его адреса; самого секрета в ответе нет
 *   POST   /api/scenarios/forms            — новый адрес, показывается один раз
 *   POST   /api/scenarios/forms/:id/rotate — заменить адрес
 *   GET    /api/scenarios/forms/:id/sample — последняя заявка: что пришло и как мы это поняли
 *   PUT    /api/scenarios/forms/:id/fields — поправить, где имя, телефон, почта, вопрос
 *   DELETE /api/scenarios/forms/:id
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { sendError } from '../middleware/errors.js';
import { RateLimiter, clientIp } from '../middleware/rate-limit.js';
import { parseFieldMap } from '../scenarios/form-fields.js';
import type { FormHook, FormHookStore } from '../scenarios/form-hooks.js';
import type { FormIntake } from '../scenarios/form-intake.js';

export const FORM_BODY_BYTES = 64 * 1024;
export const FORMS_PER_MINUTE = 60;
export const FORMS_PER_DAY = 1_000;
/** Неверные адреса с одного IP. Верные не считаются: у Tilda все сайты шлют с одних серверов. */
export const WRONG_PER_MINUTE = 30;
export const HOOKS_PER_ACCOUNT = 20;

export interface FormRoutesDeps {
  hooks: () => FormHookStore | null;
  intake: FormIntake;
  enabledFor: (userId: string) => boolean;
  agentExists: (userId: string, agentId: string) => Promise<boolean>;
  siteUrl: () => string;
  /** Ссылка «Продолжить в Telegram» для страницы «Спасибо»; `null` — бот к агенту не подключён. */
  continueUrl?: (userId: string, agentId: string) => string | null;
  now?: () => number;
}

/** Публичный приём. В лог не пишутся ни адрес, ни содержимое заявки. */
export function createFormIntakeRouter(deps: FormRoutesDeps): Router {
  const router = Router();
  const wrong = new RateLimiter(60_000, WRONG_PER_MINUTE, deps.now);
  const perMinute = new RateLimiter(60_000, FORMS_PER_MINUTE, deps.now);
  const perDay = new RateLimiter(24 * 60 * 60_000, FORMS_PER_DAY, deps.now);
  const plain = (response: Response, status: number, text: string) =>
    response.status(status).type('text/plain').send(text);

  router.post('/forms/:id/:secret', (request, response, next) => {
    const accept = async () => {
      const ip = clientIp(request);
      if (wrong.isLimited(ip)) return plain(response, 429, 'too many requests');
      if (Buffer.byteLength(JSON.stringify(request.body ?? {})) > FORM_BODY_BYTES) {
        return plain(response, 413, 'too large');
      }
      const hooks = deps.hooks();
      if (!hooks) return plain(response, 503, 'unavailable');
      const hook = await hooks.open(String(request.params.id), String(request.params.secret));
      if (!hook || !deps.enabledFor(hook.userId)) {
        wrong.record(ip);
        return plain(response, 404, 'not found');
      }
      if (perMinute.hit(hook.id) || perDay.hit(hook.id)) {
        return plain(response, 429, 'too many requests');
      }
      const received = await deps.intake.receive(hook, request.body);
      if (received.result === 'unavailable') return plain(response, 503, 'unavailable');
      if (received.result === 'empty') return plain(response, 400, 'no fields');
      plain(response, 200, 'ok');
      if (received.result === 'accepted') {
        deps.intake.process(received.runs).catch((error: unknown) => {
          // Запуски в базе: их продолжит минутный обход.
          console.error(`[forms] ${hook.id}: ${error instanceof Error ? error.name : 'unknown'}`);
        });
      }
    };
    accept().catch(next);
  });
  return router;
}

const createSchema = z.strictObject({
  agentId: z.string().min(1).max(100),
  kind: z.enum(['tilda', 'other']).default('tilda'),
});

export function addFormRoutes(router: Router, deps: FormRoutesDeps): void {
  const base = '/scenarios/forms';
  const on =
    (run: (request: Request, response: Response, hooks: FormHookStore) => Promise<void>) =>
    (request: Request, response: Response, next: NextFunction) => {
      const hooks = deps.hooks();
      if (!hooks) {
        sendError(response, 503, 'scenarios_unavailable', 'Сценарии сейчас недоступны.');
        return;
      }
      run(request, response, hooks).catch(next);
    };
  const missing = (response: Response) =>
    sendError(response, 404, 'not_found', 'Адрес для заявок не найден.');
  const id = (request: Request) => String(request.params.id);
  const view = ({ userId, ...hook }: FormHook) => ({
    ...hook,
    continueUrl: deps.continueUrl?.(userId, hook.agentId) ?? null,
  });
  const withAddress = ({ hook, secret }: { hook: FormHook; secret: string }) => ({
    form: view(hook),
    address: `${deps.siteUrl()}/api/forms/${hook.id}/${secret}`,
  });

  router.get(
    base,
    on(async (request, response, hooks) => {
      response.json({ forms: (await hooks.list(request.user!.id)).map(view) });
    }),
  );

  router.post(
    base,
    on(async (request, response, hooks) => {
      const userId = request.user!.id;
      const body = createSchema.safeParse(request.body);
      if (!body.success) {
        return sendError(response, 400, 'invalid_request', 'Проверьте данные запроса.');
      }
      if (!(await deps.agentExists(userId, body.data.agentId))) {
        return sendError(response, 404, 'not_found', 'Агент не найден.');
      }
      if ((await hooks.list(userId)).length >= HOOKS_PER_ACCOUNT) {
        return sendError(
          response,
          409,
          'too_many_forms',
          `Адресов может быть до ${HOOKS_PER_ACCOUNT}. Удалите ненужные.`,
        );
      }
      response.status(201).json(withAddress(await hooks.create({ userId, ...body.data })));
    }),
  );

  router.post(
    `${base}/:id/rotate`,
    on(async (request, response, hooks) => {
      const rotated = await hooks.rotate(request.user!.id, id(request));
      if (!rotated) return missing(response);
      deps.intake.forget(rotated.hook.id);
      response.json(withAddress(rotated));
    }),
  );

  router.get(
    `${base}/:id/sample`,
    on(async (request, response, hooks) => {
      const hook = await hooks.get(request.user!.id, id(request));
      if (!hook) return missing(response);
      response.json({ form: view(hook), sample: deps.intake.sample(hook) });
    }),
  );

  router.put(
    `${base}/:id/fields`,
    on(async (request, response, hooks) => {
      const map = parseFieldMap(request.body?.fieldMap);
      if (!map) return sendError(response, 400, 'invalid_request', 'Проверьте поля формы.');
      const hook = await hooks.setFieldMap(request.user!.id, id(request), map);
      if (!hook) return missing(response);
      response.json({ form: view(hook), sample: deps.intake.sample(hook) });
    }),
  );

  router.delete(
    `${base}/:id`,
    on(async (request, response, hooks) => {
      if (!(await hooks.remove(request.user!.id, id(request)))) return missing(response);
      deps.intake.forget(id(request));
      response.status(204).end();
    }),
  );
}
