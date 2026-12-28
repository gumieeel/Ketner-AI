/**
 * Сотрудники и поручения владельца (docs/SKILLS_V4.md, раздел 5).
 *
 *   GET   /api/staff              — сотрудники, открытые поручения и сделанные за неделю; `evening`
 *   POST  /api/staff              — новый сотрудник; в ответе — ссылка-приглашение, один раз
 *   PATCH /api/staff/:id          — имя
 *   POST  /api/staff/:id/invite   — новая ссылка, прежняя перестаёт работать
 *   POST  /api/staff/:id/remove   — убрать: бот перестаёт ему писать и отвечать
 *   PATCH /api/staff/settings     — `evening`: присылать ли итог дня в бот
 *   POST  /api/staff/tasks        — поручение; `key` — чтобы двойное нажатие не записало дважды
 *   PATCH /api/staff/tasks/:id    — `done` или `cancelled`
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
import type { StaffCommands } from '../skills/staff-commands.js';
import type { StaffStore } from '../skills/staff-store.js';
import {
  STAFF_MAX,
  STAFF_NAME_MAX,
  TASKS_OPEN_MAX,
  TASK_TEXT_MAX,
  inviteLink,
  isLate,
  newSecret,
  secretHash,
  type StaffTask,
} from '../skills/staff.js';

export const STAFF_EDITS_PER_MINUTE = 60;
const DONE_DAYS = 7;
const DAY = 86_400_000;

export interface StaffRouterDeps {
  enabledFor: (userId: string) => boolean;
  store: () => StaffStore | null;
  commands: () => Pick<StaffCommands, 'give' | 'close'>;
  botUsername: () => string;
  now?: () => number;
}

const line = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/\s+/gu, ' ').trim())
    .pipe(z.string().min(1).max(max));
const nameSchema = z.strictObject({ name: line(STAFF_NAME_MAX) });
const taskSchema = z.strictObject({
  staffId: z.string().min(1).max(64),
  text: line(TASK_TEXT_MAX),
  dueAt: z.iso.datetime({ offset: true }).nullable().default(null),
  key: z.uuid(),
});
const settingsSchema = z.strictObject({ evening: z.boolean() });
const closeSchema = z.strictObject({ status: z.enum(['done', 'cancelled']) });

const taskView = (task: StaffTask, now: number) => ({
  id: task.id,
  staffId: task.staffId,
  staff: task.staff,
  text: task.text,
  dueAt: task.dueAt,
  status: task.status,
  late: isLate(task, now),
  trouble: task.trouble,
  delivered: task.delivered,
  finishedAt: task.finishedAt,
});

export function createStaffRouter(deps: StaffRouterDeps): Router {
  const router = Router();
  const base = '/staff';
  const now = deps.now ?? Date.now;
  const edits = new RateLimiter(60_000, STAFF_EDITS_PER_MINUTE, now);

  router.use(base, requireAuth, (request, response, next) => {
    if (deps.enabledFor(request.user!.id)) {
      next();
      return;
    }
    sendError(response, 503, 'feature_unavailable', '«Сотрудники» пока недоступны.', {
      feature: 'skills',
    });
  });

  const on =
    (
      run: (
        userId: string,
        store: StaffStore,
        request: Request,
        response: Response,
      ) => Promise<unknown>,
    ): RequestHandler =>
    (request: Request, response: Response, next: NextFunction) => {
      const store = deps.store();
      if (!store) {
        sendError(response, 503, 'staff_unavailable', '«Сотрудники» сейчас недоступны.');
        return;
      }
      if (request.method !== 'GET' && edits.hit(request.user!.id)) {
        sendError(response, 429, 'rate_limited', 'Слишком много изменений. Подождите минуту.');
        return;
      }
      run(request.user!.id, store, request, response).catch(next);
    };
  const invalid = (response: Response, message = 'Проверьте поля.') =>
    sendError(response, 400, 'invalid_request', message);
  const missing = (response: Response, message = 'Сотрудник не найден.') =>
    sendError(response, 404, 'not_found', message);

  router.get(
    base,
    on(async (userId, store, _request, response) => {
      const [members, open, done, evening] = await Promise.all([
        store.members(userId),
        store.open(userId),
        store.doneSince(userId, now() - DONE_DAYS * DAY),
        store.evening(userId),
      ]);
      response.json({
        members,
        open: open.map((task) => taskView(task, now())),
        done: done.map((task) => taskView(task, now())),
        limit: STAFF_MAX,
        evening,
      });
    }),
  );

  router.post(
    base,
    on(async (userId, store, request, response) => {
      const body = nameSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const secret = newSecret();
      const member = await store.add(userId, body.data.name, secretHash(secret));
      if (!member) {
        return sendError(response, 409, 'limit_reached', `Не больше ${STAFF_MAX} сотрудников.`);
      }
      response.status(201).json({ member, link: inviteLink(deps.botUsername(), secret) });
    }),
  );

  router.post(
    `${base}/tasks`,
    on(async (userId, store, request, response) => {
      const body = taskSchema.safeParse(request.body);
      if (!body.success) return invalid(response, 'Проверьте текст и срок поручения.');
      const { staffId, text, key } = body.data;
      const due = body.data.dueAt === null ? null : Date.parse(body.data.dueAt);
      if (due !== null && due <= now()) return invalid(response, 'Этот срок уже прошёл.');
      if (!(await store.members(userId)).some(({ id }) => id === staffId)) return missing(response);
      const task = await deps.commands().give(userId, { staffId, text, due, key: `web:${key}` });
      if (!task) {
        return sendError(
          response,
          409,
          'limit_reached',
          `Не больше ${TASKS_OPEN_MAX} открытых поручений.`,
        );
      }
      response.status(201).json({ task: taskView(task, now()) });
    }),
  );

  router.patch(
    `${base}/tasks/:id`,
    on(async (userId, _store, request, response) => {
      const body = closeSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const task = await deps.commands().close(userId, String(request.params.id), body.data.status);
      if (!task) return missing(response, 'Поручение уже закрыто.');
      response.json({ task: taskView(task, now()) });
    }),
  );

  router.patch(
    `${base}/settings`,
    on(async (userId, store, request, response) => {
      const body = settingsSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      await store.setEvening(userId, body.data.evening);
      response.json(body.data);
    }),
  );

  router.patch(
    `${base}/:id`,
    on(async (userId, store, request, response) => {
      const body = nameSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const member = await store.rename(userId, String(request.params.id), body.data.name);
      if (!member) return missing(response);
      response.json({ member });
    }),
  );

  router.post(
    `${base}/:id/invite`,
    on(async (userId, store, request, response) => {
      const secret = newSecret();
      const member = await store.invite(userId, String(request.params.id), secretHash(secret));
      if (!member) return missing(response, 'Сотрудник уже подключён или убран.');
      response.json({ member, link: inviteLink(deps.botUsername(), secret) });
    }),
  );

  router.post(
    `${base}/:id/remove`,
    on(async (userId, store, request, response) => {
      const gone = await store.remove(userId, String(request.params.id));
      if (!gone) return missing(response);
      response.json({ removed: true });
    }),
  );

  return router;
}
