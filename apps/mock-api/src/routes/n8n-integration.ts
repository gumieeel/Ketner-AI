import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { fallbackReturnTo, safeReturnTo } from '../github/oauth.js';
import { withFragment } from '../google/oauth.js';
import { checkServiceConnect } from '../billing/external-services.js';
import { tierById, type TierId } from '../services/tiers.js';
import type { IntegrationConnection, IntegrationConnectionStore } from '../n8n/connection-store.js';
import { NotionConnectionError, type NotionConnections } from '../n8n/notion-connections.js';
import {
  NotionOAuthError,
  createNotionState,
  exchangeNotionCode,
  notionAuthorizeUrl,
  notionOAuthSettings,
  readNotionState,
  type NotionOAuthSettings,
} from '../n8n/notion-oauth.js';
import type { NotionStateStore } from '../n8n/notion-state-store.js';
import { n8nConfigFromEnv } from '../n8n/adapter.js';
import { n8nSchemaInMigrations, n8nTemplatesEnabledFor } from '../n8n/switch.js';
import type { AutomationDeployment, AutomationDeploymentStore } from '../n8n/deployment-store.js';
import {
  DeploymentError,
  templateSpec,
  type DeploymentErrorCode,
  type Deployments,
} from '../n8n/deployments.js';
import { providerOf, type N8nDelivery } from '../n8n/delivery.js';

export interface N8nIntegrationRouterDeps {
  store: IntegrationConnectionStore;
  states: NotionStateStore;
  connections: NotionConnections;
  /** Подмена настроек OAuth Notion в тестах; по умолчанию — из переменных окружения. */
  settings?: () => NotionOAuthSettings | null;
  /** Настроен ли n8n; по умолчанию — `N8N_BASE_URL` и `N8N_API_KEY`. */
  n8nConfigured?: () => boolean;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  /** Тариф: подключение — внешний сервис (billing/external-services.ts), как Google Таблицы. */
  tiers?: {
    enforced: () => boolean;
    tierOf: (userId: string) => TierId | null;
    /** Другие подключённые внешние сервисы аккаунта (аккаунты Google: Таблица и шаблоны). */
    otherServices?: (userId: string) => number;
  };
  /** Шаблоны у агентов и доставка заявок (шаг 5b); без них адреса шаблонов отвечают 404. */
  templates?: {
    store: AutomationDeploymentStore;
    service: Deployments;
    delivery: N8nDelivery;
  };
}

const UNAVAILABLE_MESSAGE = 'Подключение Notion пока недоступно.';

/** Шаблон у агента для сайта: без id копии в n8n, адреса и секрета вебхука. */
export function publicDeployment(deployment: AutomationDeployment) {
  return {
    id: deployment.id,
    solutionId: deployment.solutionId,
    templateId: deployment.templateId,
    fields: deployment.fields,
    status: deployment.status,
    lastErrorCode: deployment.lastErrorCode,
    lastErrorAt: deployment.lastErrorAt,
    lastOkAt: deployment.lastOkAt,
    createdAt: deployment.createdAt,
  };
}

const DEPLOYMENT_ERRORS: Record<DeploymentErrorCode, [number, string, string]> = {
  template_unknown: [404, 'template_unknown', 'Такого шаблона нет.'],
  solution_not_found: [404, 'not_found', 'Агент не найден.'],
  not_found: [404, 'not_found', 'Шаблон у агента не найден.'],
  not_connected: [409, 'notion_not_connected', 'Сначала подключите Notion.'],
  reconnect_required: [
    409,
    'notion_reconnect_required',
    'Доступ к Notion отозван или устарел. Подключите Notion снова.',
  ],
  fields_invalid: [
    400,
    'fields_invalid',
    'Проверьте базу и свойства: нужно свойство-заголовок и текстовое свойство «ID заявки».',
  ],
  database_not_found: [
    400,
    'notion_database_not_found',
    'База не найдена или Ketner не дан к ней доступ. Выберите базу из списка.',
  ],
  notion_unavailable: [502, 'notion_unavailable', 'Notion не ответил. Попробуйте через минуту.'],
  scope_missing: [409, 'scope_missing', 'Нужное разрешение не выдано. Подключите снова.'],
  google_unavailable: [502, 'google_unavailable', 'Google не ответил. Попробуйте через минуту.'],
  amocrm_unavailable: [502, 'amocrm_unavailable', 'amoCRM не ответила. Попробуйте через минуту.'],
  preview_changed: [409, 'preview_changed', 'Текст письма изменился. Посмотрите его ещё раз.'],
  approval_unavailable: [503, 'feature_unavailable', 'Шаблон пока недоступен.'],
  n8n_unavailable: [
    502,
    'n8n_unavailable',
    'Сервис шаблонов временно недоступен. Попробуйте через минуту.',
  ],
  not_configured: [503, 'feature_unavailable', 'Шаблоны пока недоступны.'],
  storage_failed: [500, 'not_saved', 'Не сохранено. Попробуйте ещё раз через минуту.'],
};

export function sendDeploymentError(response: Response, error: unknown): void {
  if (!(error instanceof DeploymentError)) throw error;
  const [status, code, message] = DEPLOYMENT_ERRORS[error.code];
  response.status(status).json({
    error: { code, message, ...(error.field ? { details: { field: error.field } } : {}) },
  });
}

/**
 * Что видит сайт: без токенов и без id объектов n8n. `available: false` — раздел выключен
 * (переключатель, пилот, настройки), а Notion у владельца ещё подключён: карточка показывает только
 * отключение (docs/N8N_TEMPLATES.md, раздел 12).
 */
function publicStatus(connection: IntegrationConnection | undefined, available = true) {
  const active = Boolean(connection && connection.status !== 'disconnected');
  return {
    available,
    connected: active,
    status: connection?.status ?? null,
    workspace: active ? (connection?.accountLabel ?? null) : null,
    lastErrorCode: connection?.lastErrorCode ?? null,
    connectedAt: connection?.connectedAt ?? null,
  };
}

/**
 * Подключение Notion для шаблонов n8n (docs/N8N_TEMPLATES.md, 3; шаг 5a).
 *
 * Поток как у Google (routes/google-integration.ts): колбэк без сессии Ketner возвращает код сайту во
 * фрагменте адреса, обмен делает `POST /confirm` в той же сессии, что начала подключение; `state`
 * подписан и одноразов.
 *
 * Закрыто (503 `feature_unavailable`), пока не выполнено всё сразу: переключатель или аккаунт пилота
 * (n8n/switch.ts); миграция 0018 в migration-list.ts и таблицы подключены; заданы
 * `NOTION_CLIENT_ID` / `NOTION_CLIENT_SECRET`; заданы `N8N_BASE_URL` / `N8N_API_KEY`.
 */
export function createN8nIntegrationRouter({
  store,
  states,
  connections,
  settings: injected,
  n8nConfigured: injectedN8n,
  fetchImpl: injectedFetch,
  log: injectedLog,
  tiers,
  templates,
}: N8nIntegrationRouterDeps): Router {
  const settings = injected ?? (() => notionOAuthSettings());
  const n8nConfigured = injectedN8n ?? (() => n8nConfigFromEnv() !== null);
  const fetchImpl = injectedFetch ?? fetch;
  const log = injectedLog ?? ((message: string) => console.warn(message));
  const router = Router();
  const base = '/integrations/notion';

  const notionUsed = (userId: string) => (store.activeOf(userId, 'notion') ? 1 : 0);
  // Подключения Google для шаблонов считает otherServices (по аккаунту Google, вместе с Таблицей).
  const servicesUsed = (userId: string) =>
    notionUsed(userId) + (tiers?.otherServices?.(userId) ?? 0);
  const tierView = (userId: string) => {
    if (!tiers?.enforced()) return null;
    const tier = tiers.tierOf(userId);
    return {
      active: tier !== null,
      name: tier ? tierById(tier).name : null,
      servicesUsed: servicesUsed(userId),
      servicesLimit: tier ? tierById(tier).externalServices : 0,
    };
  };
  const refusedByTier = (userId: string, response: Response) => {
    if (!tiers?.enforced()) return false;
    const check = checkServiceConnect({
      tier: tiers.tierOf(userId),
      used: servicesUsed(userId),
      alreadyConnected: notionUsed(userId) > 0,
    });
    if (check.ok) return false;
    response.status(403).json({
      error: {
        code: check.code,
        message: check.message,
        details:
          check.code === 'service_limit'
            ? {
                used: check.used,
                limit: check.limit,
                tier: check.tier,
                nextTier: check.nextTier,
                pricingUrl: '/pricing',
              }
            : { pricingUrl: '/pricing' },
      },
    });
    return true;
  };
  const cardStatus = (
    userId: string,
    connection = store.activeOf(userId, 'notion'),
    available = true,
  ) => ({
    ...publicStatus(connection, available),
    tier: available ? tierView(userId) : null,
  });
  /** Раздел выключен, но пропущен ради карточки и «Отключить Notion» (см. проверку ниже). */
  const switchedOff = (response: Response) => response.locals.notionSwitchedOff === true;

  router.use(base, (request: Request, response: Response, next: NextFunction) => {
    const stateUser =
      request.path === '/callback' && typeof request.query.state === 'string'
        ? readNotionState(request.query.state)?.userId
        : undefined;
    const open =
      n8nTemplatesEnabledFor(request.user?.id ?? stateUser) &&
      n8nSchemaInMigrations() &&
      store.durable() &&
      settings() !== null &&
      n8nConfigured();
    // Раздел выключен (для всех, для аккаунта или срочно — без NOTION_CLIENT_SECRET), а Notion у
    // владельца ещё подключён: карточку можно открыть и Notion отключить — снять шаблоны, удалить
    // учётные данные в n8n, стереть токен (docs/N8N_TEMPLATES.md, раздел 12). Подключить, выбрать
    // базу, включить шаблон, дописать пропущенные — нельзя.
    const userId = request.user?.id;
    if (
      !open &&
      userId &&
      ((request.method === 'GET' && request.path === '/') ||
        (request.method === 'DELETE' && request.path === '/connection')) &&
      store.activeOf(userId, 'notion')
    ) {
      response.locals.notionSwitchedOff = true;
      next();
      return;
    }
    if (!open) {
      response.status(503).json({
        error: {
          code: 'feature_unavailable',
          message: UNAVAILABLE_MESSAGE,
          details: { feature: 'n8nTemplates' },
        },
      });
      return;
    }
    next();
  });

  router.get(base, requireAuth, (request: Request, response: Response) => {
    const userId = request.user!.id;
    response.json(cardStatus(userId, undefined, !switchedOff(response)));
  });

  router.post(`${base}/start`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    if (refusedByTier(userId, response)) return;
    const body = (request.body ?? {}) as { returnTo?: unknown };
    const returnTo = safeReturnTo(body.returnTo) ?? fallbackReturnTo();
    const { state, nonce, expiresAt } = createNotionState(userId, returnTo);
    await states.put({ id: nonce, userId, expiresAt });
    response.json({ url: notionAuthorizeUrl(settings()!, state) });
  });

  // Колбэк без входа: код и state уходят сайту во фрагменте (в логи сервера и Referer не попадают).
  router.get(`${base}/callback`, (request: Request, response: Response) => {
    const rawState = typeof request.query.state === 'string' ? request.query.state : '';
    const state = rawState ? readNotionState(rawState) : null;
    if (!state) {
      response.redirect(302, withFragment(fallbackReturnTo(), { notion_error: 'state' }));
      return;
    }
    const returnTo = safeReturnTo(state.returnTo) ?? fallbackReturnTo();
    const error = typeof request.query.error === 'string' ? request.query.error : '';
    const code = typeof request.query.code === 'string' ? request.query.code : '';
    if (error || !code || code.length > 512) {
      response.redirect(
        302,
        withFragment(returnTo, { notion_error: error === 'access_denied' ? 'denied' : 'failed' }),
      );
      return;
    }
    response.redirect(302, withFragment(returnTo, { notion_code: code, notion_state: rawState }));
  });

  router.post(`${base}/confirm`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const body = (request.body ?? {}) as { code?: unknown; state?: unknown };
    if (typeof body.code !== 'string' || typeof body.state !== 'string' || body.code.length > 512) {
      sendError(
        response,
        400,
        'invalid_request',
        'Не хватает данных от Notion. Подключите ещё раз.',
      );
      return;
    }
    const state = readNotionState(body.state);
    // Код обменивается только в той сессии, что начала подключение, и только один раз.
    if (!state || state.userId !== userId || !states.take(state.nonce, userId)) {
      sendError(
        response,
        400,
        'notion_state_invalid',
        'Ссылка подключения устарела, уже использована или открыта в другом аккаунте. Подключите Notion ещё раз.',
      );
      return;
    }
    // Тариф могли снять, а место — занять, пока человек был в Notion: проверка до обмена кода.
    if (refusedByTier(userId, response)) return;

    let grant;
    try {
      grant = await exchangeNotionCode(settings()!, body.code, fetchImpl);
    } catch (error) {
      if (error instanceof NotionOAuthError) {
        log(`[n8n] Notion: обмен кода для аккаунта ${userId} не удался: ${error.code}`);
        sendError(
          response,
          error.code === 'unavailable' ? 502 : 400,
          `notion_${error.code}`,
          error.code === 'unavailable'
            ? 'Notion не ответил. Попробуйте ещё раз через минуту.'
            : 'Notion не подтвердил подключение. Подключите ещё раз.',
        );
        return;
      }
      throw error;
    }

    try {
      const saved = await connections.connect(userId, grant);
      response.json(cardStatus(userId, saved));
    } catch (error) {
      const code = error instanceof NotionConnectionError ? error.code : 'storage_failed';
      log(`[n8n] Notion: подключение аккаунта ${userId} не сохранено: ${code}`);
      if (code === 'other_workspace') {
        const current = store.activeOf(userId, 'notion');
        sendError(
          response,
          409,
          'notion_other_workspace',
          `Уже подключено рабочее пространство Notion${current?.accountLabel ? ` «${current.accountLabel}»` : ''}. Чтобы подключить другое, сначала отключите его.`,
        );
        return;
      }
      // Несохранённый новый доступ сервис уже отозвал (n8n/notion-connections.ts).
      sendError(
        response,
        code === 'storage_failed' ? 500 : 502,
        code === 'storage_failed' ? 'notion_not_saved' : 'n8n_unavailable',
        'Подключение не сохранено. Попробуйте ещё раз через минуту.',
      );
    }
  });

  router.delete(`${base}/connection`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const connection = store.activeOf(userId, 'notion');
    const result = connection ? await connections.disconnect(userId, connection.id) : undefined;
    if (switchedOff(response) && result) {
      log(`[n8n] Notion: подключение ${result.id} отключено владельцем — раздел в Ketner выключен`);
    }
    response.json(cardStatus(userId, result, !switchedOff(response)));
  });

  // --- шаблоны у агентов и доставка заявок (шаг 5b) -------------------------------------------

  if (!templates) return router;
  const tierInactive = (userId: string, response: Response) => {
    if (!tiers?.enforced() || tiers.tierOf(userId) !== null) return false;
    response.status(403).json({
      error: {
        code: 'tier_inactive',
        message: 'Тариф не активен: шаблоны включаются при активном тарифе.',
        details: { pricingUrl: '/pricing' },
      },
    });
    return true;
  };

  router.get(`${base}/databases`, requireAuth, async (request: Request, response: Response) => {
    try {
      const databases = await templates.service.databases(request.user!.id);
      response.json({ databases });
    } catch (error) {
      sendDeploymentError(response, error);
    }
  });

  router.get(`${base}/templates`, requireAuth, (request: Request, response: Response) => {
    const solutionId =
      typeof request.query.solutionId === 'string' ? request.query.solutionId : null;
    const list = templates.store
      .listOf(request.user!.id)
      .filter((item) => providerOf(item) === 'notion')
      .filter((item) => item.status !== 'removed' && item.status !== 'pending')
      .filter((item) => !solutionId || item.solutionId === solutionId)
      .map(publicDeployment);
    response.json({ templates: list });
  });

  router.put(
    `${base}/templates/:solutionId/:templateId`,
    requireAuth,
    async (request: Request, response: Response) => {
      const userId = request.user!.id;
      if (tierInactive(userId, response)) return;
      const body = (request.body ?? {}) as { fields?: unknown };
      if (templateSpec(String(request.params.templateId))?.provider !== 'notion') {
        sendDeploymentError(response, new DeploymentError('template_unknown'));
        return;
      }
      try {
        const deployment = await templates.service.enable(
          userId,
          String(request.params.solutionId),
          String(request.params.templateId),
          body.fields,
        );
        response.json(publicDeployment(deployment));
      } catch (error) {
        sendDeploymentError(response, error);
      }
    },
  );

  router.delete(
    `${base}/templates/:deploymentId`,
    requireAuth,
    async (request: Request, response: Response) => {
      const removed = await templates.service.disable(
        request.user!.id,
        String(request.params.deploymentId),
      );
      if (!removed) {
        sendError(response, 404, 'not_found', 'Шаблон у агента не найден.');
        return;
      }
      response.json(publicDeployment(removed));
    },
  );

  router.get(`${base}/deliveries`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const raw = typeof request.query.leadIds === 'string' ? request.query.leadIds : '';
    const leadIds = [...new Set(raw.split(',').filter(Boolean))].slice(0, 200);
    response.json({
      deliveries: await templates.delivery.states(userId, leadIds, 'notion'),
      pending: await templates.delivery.pending(userId, 'notion'),
    });
  });

  router.post(
    `${base}/deliveries/retry`,
    requireAuth,
    async (request: Request, response: Response) => {
      const body = (request.body ?? {}) as { deploymentId?: unknown; leadId?: unknown };
      if (typeof body.deploymentId !== 'string' || typeof body.leadId !== 'string') {
        sendError(response, 400, 'invalid_request', 'Не указаны шаблон и заявка.');
        return;
      }
      const result = await templates.delivery.retryLead(
        request.user!.id,
        body.deploymentId,
        body.leadId,
      );
      response.status(result === 'not_found' ? 404 : 200).json({ result });
    },
  );

  router.post(`${base}/backfill`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    if (tierInactive(userId, response)) return;
    response.json({ retried: await templates.delivery.backfill(userId, 'notion') });
  });

  return router;
}
