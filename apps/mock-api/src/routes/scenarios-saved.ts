/**
 * Сохранённые сценарии и журнал действий (docs/CORE_V3.md, разделы 3.2 и 6). Доступ — как у сборки
 * (routes/scenarios.ts): вошедший владелец, которому сценарии открыты.
 *
 *   GET    /api/scenarios                  — список
 *   POST   /api/scenarios                  — сохранить собранное
 *   GET    /api/scenarios/:id              — сценарий: текущая версия словами, чего не хватает
 *   PUT    /api/scenarios/:id              — новая версия (включённая продолжает работать)
 *   DELETE /api/scenarios/:id
 *   POST   /api/scenarios/:id/trial        — проба на примере
 *   POST   /api/scenarios/:id/enable, /pause
 *   GET    /api/scenarios/actions          — журнал
 *   POST   /api/scenarios/actions/:id/decision, /undo
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { sendError } from '../middleware/errors.js';
import { undoable } from '../scenarios/actions.js';
import { REQUEST_CHARS, withOwnerApproval } from '../scenarios/build.js';
import { EVENTS, type ConnectionId } from '../scenarios/catalog.js';
import { describeScenario } from '../scenarios/describe.js';
import { parseScenario, requiredConnections, type ScenarioSpec } from '../scenarios/format.js';
import { collectFields } from '../scenarios/plan.js';
import { unsupportedSteps } from '../scenarios/runner.js';
import type { ScenarioRuntime } from '../scenarios/runtime.js';
import {
  isPermitted,
  type AiAction,
  type Scenario,
  type ScenarioRun,
  type ScenarioStore,
  type ScenarioVersion,
} from '../scenarios/store.js';
import type { Language } from '../types.js';

export const SCENARIOS_PER_ACCOUNT = 100;
export const TRIALS_PER_DAY = 10;
/** Дольше ответ экрану не держим: проба доделается сама и появится в журнале. */
const TRIAL_WAIT_MS = 45_000;
const JOURNAL_PAGE = 50;

/** Подключение проверяется для аккаунта, а форма сайта — ещё и для агента. */
export type ConnectionCheck = (userId: string, agentId: string) => boolean | Promise<boolean>;

export interface SavedScenariosDeps {
  runtime: ScenarioRuntime;
  agentExists: (userId: string, agentId: string) => Promise<boolean>;
  /** Подключено ли. Подключения нет в списке — сценарии с ним работать ещё не умеют. */
  connected: Partial<Record<ConnectionId, ConnectionCheck>>;
  /** Подключение открыто не всем (amoCRM — пилот). Нет функции — открыто. */
  openTo?: (userId: string, connection: ConnectionId) => boolean;
  /** Сколько сценариев может работать у аккаунта. */
  limitOf: (userId: string) => number;
  /** Сколько действий входит в месяц; `null` — предела нет. */
  actionLimitOf: (userId: string) => number | null;
  trialWaitMs?: number;
}

export function scenarioView(spec: ScenarioSpec, language: Language) {
  return {
    spec,
    described: describeScenario(spec, language),
    connections: requiredConnections(spec),
    // Что вписать в пример для пробы.
    eventFields: Object.entries(EVENTS[spec.event.type].fields).map(([key, field]) => ({
      key,
      type: field.type,
      label: field.label[language],
    })),
  };
}

const languageOf = (request: Request): Language => (request.query.language === 'en' ? 'en' : 'ru');

const saveSchema = z.strictObject({
  agentId: z.string().min(1).max(100),
  spec: z.unknown(),
  request: z.string().trim().max(REQUEST_CHARS).optional(),
  source: z.enum(['described', 'analysis', 'starter']).default('described'),
});
const editSchema = z.strictObject({
  version: z.number().int().min(1),
  spec: z.unknown(),
  request: z.string().trim().max(REQUEST_CHARS).optional(),
});
const enableSchema = z.strictObject({
  version: z.number().int().min(1),
  number: z.number().int().min(1),
});
const trialSchema = z.strictObject({
  number: z.number().int().min(1),
  /** Поля события по ключу: `name`, `contact`, `question`. */
  example: z.record(z.string().max(60), z.union([z.string().max(2_000), z.number()])),
});
const decisionSchema = z.strictObject({ approve: z.boolean() });

function actionView(action: AiAction, now: number) {
  const { userId: _owner, targetRef: _ref, decidedAt: _decided, undoUntil, ...rest } = action;
  return {
    ...rest,
    // Согласие получено или сервис временно не принял: выполнится само.
    status: isPermitted(action) ? ('scheduled' as const) : action.status,
    undo: undoable(action, now) ? { until: undoUntil } : null,
  };
}

function summary(scenario: Scenario) {
  const { userId: _owner, ...rest } = scenario;
  return rest;
}

export function addSavedScenarioRoutes(router: Router, deps: SavedScenariosDeps): void {
  const base = '/scenarios';
  /** Аккаунты, у которых проба идёт сейчас. Сервер у нас один. */
  const trying = new Set<string>();

  /** Обработчик с хранилищем: базы нет — 503, сбой — общий обработчик ошибок. */
  const on =
    (run: (request: Request, response: Response, store: ScenarioStore) => Promise<void>) =>
    (request: Request, response: Response, next: NextFunction) => {
      const store = deps.runtime.store();
      if (!store) {
        sendError(response, 503, 'scenarios_unavailable', 'Сценарии сейчас недоступны.');
        return;
      }
      run(request, response, store).catch(next);
    };
  const invalid = (response: Response) =>
    sendError(response, 400, 'invalid_request', 'Проверьте данные запроса.');
  const missing = (response: Response) =>
    sendError(response, 404, 'not_found', 'Сценарий не найден.');
  const outdated = (response: Response) =>
    sendError(response, 409, 'scenario_changed', 'Сценарий уже изменили. Обновите страницу.');
  const id = (request: Request) => String(request.params.id);

  /** Чего не хватает версии, чтобы работать. */
  const blockers = async ({ userId, agentId }: Scenario, spec: ScenarioSpec) => {
    const needed = requiredConnections(spec);
    const connect: ConnectionId[] = [];
    const open = (item: ConnectionId) =>
      deps.connected[item] !== undefined && (deps.openTo?.(userId, item) ?? true);
    for (const item of needed.filter(open)) {
      const check = deps.connected[item];
      if (check && !(await check(userId, agentId))) connect.push(item);
    }
    return {
      unsupportedSteps: unsupportedSteps(spec, deps.runtime.handlers),
      unsupportedConnections: needed.filter((item) => !open(item)),
      connect,
    };
  };
  const detail = async (
    scenario: Scenario,
    version: ScenarioVersion | null,
    language: Language,
  ) => ({
    scenario: summary(scenario),
    current: version && {
      number: version.number,
      request: version.request,
      trialPassed: version.trialPassedAt !== null,
      ...scenarioView(version.spec, language),
      blockers: await blockers(scenario, version.spec),
    },
  });

  router.get(
    base,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      const actionLimit = deps.actionLimitOf(userId);
      const [items, week, used] = await Promise.all([
        store.list(userId),
        store.week(userId),
        actionLimit === null ? 0 : store.actionsThisMonth(userId),
      ]);
      response.json({
        scenarios: items.map((item) => ({
          ...summary(item),
          week: week.get(item.id) ?? { runs: 0, done: 0, failed: 0 },
        })),
        active: {
          count: items.filter((item) => item.status === 'active').length,
          limit: deps.limitOf(userId),
        },
        month: actionLimit === null ? null : { used, limit: actionLimit },
      });
    }),
  );

  router.post(
    base,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      const body = saveSchema.safeParse(request.body);
      const parsed = body.success ? parseScenario(body.data.spec) : null;
      if (!body.success || !parsed?.ok) return invalid(response);
      const { agentId, request: words, source } = body.data;
      if (!(await deps.agentExists(userId, agentId))) {
        return sendError(response, 404, 'not_found', 'Агент не найден.');
      }
      if ((await store.list(userId)).length >= SCENARIOS_PER_ACCOUNT) {
        return sendError(
          response,
          409,
          'too_many_scenarios',
          `Сохранить можно до ${SCENARIOS_PER_ACCOUNT} сценариев. Удалите ненужные.`,
        );
      }
      // «Писать клиенту самому» из запроса не принимается: сначала согласия на каждое сообщение.
      const scenario = await store.create({
        userId,
        agentId,
        spec: withOwnerApproval(parsed.spec),
        request: words || null,
        source,
        createdBy: source === 'starter' ? 'starter' : 'ai',
      });
      const version = await store.versionOf(userId, scenario.id, 1);
      response.status(201).json(await detail(scenario, version, languageOf(request)));
    }),
  );

  // Журнал — до `/:id`: иначе «actions» прочлось бы как id сценария.
  router.get(
    `${base}/actions`,
    on(async (request, response, store) => {
      const { scenario, waiting, before } = request.query;
      const cursor = /^([^,]{1,40}),(ac[0-9a-z]{1,60})$/.exec(String(before ?? ''));
      if (before !== undefined && (!cursor || Number.isNaN(Date.parse(cursor[1]!)))) {
        return invalid(response);
      }
      const found = await store.journal(request.user!.id, {
        limit: JOURNAL_PAGE + 1,
        ...(typeof scenario === 'string' ? { scenarioId: scenario } : {}),
        waiting: waiting === '1',
        ...(cursor
          ? { before: { createdAt: new Date(cursor[1]!).toISOString(), id: cursor[2]! } }
          : {}),
      });
      const page = found.slice(0, JOURNAL_PAGE);
      const last = page.at(-1);
      response.json({
        actions: page.map((action) => actionView(action, Date.now())),
        next: found.length > page.length && last ? `${last.createdAt},${last.id}` : null,
      });
    }),
  );

  router.post(
    `${base}/actions/:id/decision`,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      const body = decisionSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const decided = await deps.runtime.runner()!.decide(userId, id(request), body.data.approve);
      const action = decided && (await store.action(userId, decided.id));
      if (!action) {
        return sendError(
          response,
          409,
          'not_pending',
          'Решать уже нечего: ответ дан или срок прошёл.',
        );
      }
      response.json({ action: actionView(action, Date.now()) });
    }),
  );

  router.post(
    `${base}/actions/:id/undo`,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      const undone = await deps.runtime.undo(userId, id(request));
      const deal =
        undone.result === 'changed' || undone.result === 'failed'
          ? (await store.action(userId, id(request)))?.action === 'record.create_external'
          : false;
      switch (undone.result) {
        case 'undone': {
          const action = await store.action(userId, id(request));
          response.json({ action: action && actionView(action, Date.now()) });
          return;
        }
        case 'not_available':
          return sendError(response, 409, 'undo_unavailable', 'Это действие отменить нельзя.');
        case 'changed':
          return sendError(
            response,
            409,
            deal ? 'deal_changed' : 'row_changed',
            deal
              ? 'Сделку уже изменили, поэтому мы её не трогаем. Закройте её в amoCRM сами.'
              : 'Вы изменили эту строку, поэтому мы её не трогаем. Удалите её в таблице сами.',
            { url: undone.url },
          );
        case 'failed':
          return sendError(
            response,
            502,
            'undo_failed',
            deal
              ? 'amoCRM сейчас недоступна. Проверьте подключение и попробуйте ещё раз.'
              : 'Таблица сейчас недоступна. Проверьте подключение Google и попробуйте ещё раз.',
          );
      }
    }),
  );

  router.get(
    `${base}/:id`,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      const scenario = await store.get(userId, id(request));
      if (!scenario) return missing(response);
      const version = await store.versionOf(userId, scenario.id, scenario.currentVersion);
      response.json(await detail(scenario, version, languageOf(request)));
    }),
  );

  router.put(
    `${base}/:id`,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      const body = editSchema.safeParse(request.body);
      const parsed = body.success ? parseScenario(body.data.spec) : null;
      if (!body.success || !parsed?.ok) return invalid(response);
      const scenario = await store.get(userId, id(request));
      if (!scenario) return missing(response);
      // Прежнее «сам» берётся из базы, а не из запроса.
      const before = await store.versionOf(userId, scenario.id, scenario.currentVersion);
      const changed = await store.addVersion(userId, scenario.id, body.data.version, {
        spec: withOwnerApproval(parsed.spec, before?.spec),
        request: body.data.request || null,
        createdBy: body.data.request ? 'ai' : 'owner',
      });
      if (!changed) return outdated(response);
      const version = await store.versionOf(userId, changed.id, changed.currentVersion);
      response.json(await detail(changed, version, languageOf(request)));
    }),
  );

  router.delete(
    `${base}/:id`,
    on(async (request, response, store) => {
      if (!(await store.remove(request.user!.id, id(request)))) return missing(response);
      response.status(204).end();
    }),
  );

  router.post(
    `${base}/:id/trial`,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      const body = trialSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const scenario = await store.get(userId, id(request));
      const version = scenario && (await store.versionOf(userId, scenario.id, body.data.number));
      if (!scenario || !version) return missing(response);
      const missingParts = await blockers(scenario, version.spec);
      if (missingParts.unsupportedSteps.length > 0) {
        return sendError(
          response,
          409,
          'not_supported_yet',
          'В сценарии есть шаг, который Ketner пока не умеет выполнять.',
          missingParts,
        );
      }
      // Место занимаем до первого ожидания: двойное нажатие не пройдёт мимо счёта за сутки.
      if (trying.has(userId)) {
        return sendError(response, 409, 'trial_running', 'Проба ещё идёт. Подождите минуту.');
      }
      trying.add(userId);
      let work: Promise<unknown> = Promise.resolve();
      let run: ScenarioRun;
      try {
        if ((await store.trialsToday(userId)) >= TRIALS_PER_DAY) {
          return sendError(
            response,
            429,
            'too_many_requests',
            `В сутки — до ${TRIALS_PER_DAY} проб. Попробуйте завтра.`,
          );
        }
        run = (await store.startRun({
          userId,
          scenarioId: id(request),
          scenarioVersion: version.number,
          mode: 'trial',
          eventKey: `trial:${randomUUID()}`,
          data: collectFields(version.spec, 'event', body.data.example),
        }))!;
        work = deps.runtime.runner()!.kick(run.id);
      } finally {
        const free = () => trying.delete(userId);
        void work.then(free, free);
      }
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise((resolve) => {
        timer = setTimeout(resolve, deps.trialWaitMs ?? TRIAL_WAIT_MS);
      });
      await Promise.race([work, late]).finally(() => clearTimeout(timer));
      const [state, actions, after] = await Promise.all([
        store.run(userId, run.id),
        store.actionsOf(run.id),
        store.versionOf(userId, id(request), version.number),
      ]);
      response.json({
        passed: after?.trialPassedAt != null,
        status: state?.status ?? null,
        errorCode: state?.errorCode ?? null,
        actions: actions.map((action) => actionView(action, Date.now())),
      });
    }),
  );

  router.post(
    `${base}/:id/enable`,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      const body = enableSchema.safeParse(request.body);
      if (!body.success) return invalid(response);
      const scenario = await store.get(userId, id(request));
      const version = scenario && (await store.versionOf(userId, scenario.id, body.data.number));
      if (!scenario || !version) return missing(response);
      const {
        unsupportedSteps: steps,
        unsupportedConnections,
        connect,
      } = await blockers(scenario, version.spec);
      if (steps.length > 0 || unsupportedConnections.length > 0) {
        return sendError(
          response,
          409,
          'not_supported_yet',
          'Этот сценарий Ketner пока не умеет выполнять полностью.',
          { unsupportedSteps: steps, unsupportedConnections },
        );
      }
      if (connect.length > 0) {
        return sendError(response, 409, 'connection_required', 'Сначала подключите сервисы.', {
          connect,
        });
      }
      if (version.trialPassedAt === null) {
        return sendError(response, 409, 'trial_required', 'Сначала проверьте сценарий на примере.');
      }
      const limit = deps.limitOf(userId);
      const others = (await store.list(userId)).filter(
        (item) => item.status === 'active' && item.id !== scenario.id,
      );
      if (others.length >= limit) {
        return sendError(
          response,
          402,
          'scenario_limit',
          limit === 0
            ? 'Чтобы включить сценарий, выберите тариф.'
            : `Одновременно может работать сценариев: ${limit}. Поставьте другой на паузу или смените тариф.`,
          { limit },
        );
      }
      const enabled = await store.enable(userId, scenario.id, body.data.version, version.number);
      if (!enabled) return outdated(response);
      response.json({ scenario: summary(enabled) });
    }),
  );

  router.post(
    `${base}/:id/pause`,
    on(async (request, response, store) => {
      const userId = request.user!.id;
      await store.pause(userId, id(request), 'owner');
      const scenario = await store.get(userId, id(request));
      if (!scenario) return missing(response);
      response.json({ scenario: summary(scenario) });
    }),
  );
}
