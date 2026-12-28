import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { fallbackReturnTo, safeReturnTo } from '../github/oauth.js';
import { withFragment } from '../google/oauth.js';
import { checkServiceConnect } from '../billing/external-services.js';
import { tierById, type TierId } from '../services/tiers.js';
import type { IntegrationConnection, IntegrationConnectionStore } from '../n8n/connection-store.js';
import { AmocrmConnectionError, type AmocrmConnections } from '../n8n/amocrm-connections.js';
import {
  AmocrmOAuthError,
  amocrmAuthorizeUrl,
  amocrmHost,
  amocrmOAuthSettings,
  createAmocrmState,
  exchangeAmocrmCode,
  readAmocrmState,
  type AmocrmOAuthSettings,
} from '../n8n/amocrm-oauth.js';
import { amocrmTemplateEnabledFor } from '../n8n/amocrm-switch.js';
import type { NotionStateStore } from '../n8n/notion-state-store.js';
import { n8nConfigFromEnv } from '../n8n/adapter.js';
import { n8nSchemaInMigrations, n8nTemplatesEnabledFor } from '../n8n/switch.js';
import type { AutomationDeploymentStore } from '../n8n/deployment-store.js';
import {
  DeploymentError,
  templateSpec,
  type DeploymentErrorCode,
  type Deployments,
} from '../n8n/deployments.js';
import { providerOf, type N8nDelivery } from '../n8n/delivery.js';
import { publicDeployment } from './n8n-integration.js';

export interface AmocrmRouterDeps {
  store: IntegrationConnectionStore;
  states: NotionStateStore;
  connections: AmocrmConnections;
  /** Подмена настроек OAuth в тестах; по умолчанию — `AMOCRM_CLIENT_ID` / `AMOCRM_CLIENT_SECRET`. */
  settings?: () => AmocrmOAuthSettings | null;
  n8nConfigured?: () => boolean;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  now?: () => number;
  /** Тариф: аккаунт amoCRM — одно место внешнего сервиса. `servicesUsed` — занятые места аккаунта. */
  tiers?: {
    enforced: () => boolean;
    tierOf: (userId: string) => TierId | null;
    servicesUsed: (userId: string) => number;
  };
  /** Подключена другая CRM: сценарий не знал бы, куда класть сделку (docs/BITRIX24.md, 2). */
  otherCrm?: (userId: string) => boolean;
  templates?: {
    store: AutomationDeploymentStore;
    service: Deployments;
    delivery: N8nDelivery;
  };
}

const ERRORS: Partial<Record<DeploymentErrorCode, [number, string, string]>> = {
  template_unknown: [404, 'template_unknown', 'Такого шаблона нет.'],
  solution_not_found: [404, 'not_found', 'Агент не найден.'],
  not_found: [404, 'not_found', 'Шаблон у агента не найден.'],
  not_connected: [409, 'amocrm_not_connected', 'Сначала подключите amoCRM.'],
  reconnect_required: [
    409,
    'amocrm_reconnect_required',
    'Доступ к amoCRM отключён или устарел. Подключите amoCRM снова.',
  ],
  fields_invalid: [
    400,
    'fields_invalid',
    'Выберите воронку и этап из списка: такой воронки или этапа в amoCRM нет.',
  ],
  amocrm_unavailable: [502, 'amocrm_unavailable', 'amoCRM не ответила. Попробуйте через минуту.'],
  n8n_unavailable: [
    502,
    'n8n_unavailable',
    'Сервис шаблонов временно недоступен. Попробуйте через минуту.',
  ],
  not_configured: [503, 'feature_unavailable', 'Шаблон amoCRM пока недоступен.'],
  storage_failed: [500, 'not_saved', 'Не сохранено. Попробуйте ещё раз через минуту.'],
};

function sendTemplateError(response: Response, error: unknown): void {
  if (!(error instanceof DeploymentError)) throw error;
  const [status, code, message] = ERRORS[error.code] ?? [
    500,
    'not_saved',
    'Не получилось. Попробуйте ещё раз.',
  ];
  response.status(status).json({
    error: { code, message, ...(error.field ? { details: { field: error.field } } : {}) },
  });
}

/** Что видит сайт: без токенов и id объектов n8n; адрес аккаунта — его же видит владелец. */
function publicStatus(connection: IntegrationConnection | undefined, available = true) {
  const active = Boolean(connection && connection.status !== 'disconnected');
  return {
    available,
    connected: active,
    status: connection?.status ?? null,
    account: active ? (connection?.accountLabel ?? null) : null,
    lastErrorCode: connection?.lastErrorCode ?? null,
    connectedAt: connection?.connectedAt ?? null,
  };
}

/** Хук отключения интеграции: проверка подключения не чаще раза в минуту на аккаунт. */
const UNINSTALL_CHECK_MS = 60_000;

/**
 * Подключение amoCRM и шаблон «Заявка → amoCRM» (docs/N8N_AMOCRM.md; шаг C2).
 *
 * Поток как у Notion: колбэк без сессии Ketner возвращает код, адрес аккаунта и `state` сайту во
 * фрагменте адреса, обмен делает `POST /confirm` в той же сессии, что начала подключение; `state`
 * подписан и одноразов. Адрес аккаунта проверяется до любого запроса (`amocrmHost`).
 *
 * Закрыто (503 `feature_unavailable`), пока не выполнено всё сразу: пилот или переключатель
 * (n8n/amocrm-switch.ts, с 0021 в списке миграций); раздел шаблонов n8n открыт и таблицы 0018
 * подключены; заданы `AMOCRM_CLIENT_ID` / `AMOCRM_CLIENT_SECRET` и n8n.
 */
export function createAmocrmIntegrationRouter({
  store,
  states,
  connections,
  settings: injected,
  n8nConfigured: injectedN8n,
  fetchImpl: injectedFetch,
  log: injectedLog,
  now: injectedNow,
  tiers,
  otherCrm,
  templates,
}: AmocrmRouterDeps): Router {
  const settings = injected ?? (() => amocrmOAuthSettings());
  const n8nConfigured = injectedN8n ?? (() => n8nConfigFromEnv() !== null);
  const fetchImpl = injectedFetch ?? fetch;
  const log = injectedLog ?? ((message: string) => console.warn(message));
  const now = injectedNow ?? Date.now;
  const router = Router();
  const base = '/integrations/amocrm';
  const current = (userId: string) => store.activeOf(userId, 'amocrm');
  const uninstallChecked = new Map<string, number>();

  const tierView = (userId: string) => {
    if (!tiers?.enforced()) return null;
    const tier = tiers.tierOf(userId);
    return {
      active: tier !== null,
      name: tier ? tierById(tier).name : null,
      servicesUsed: tiers.servicesUsed(userId),
      servicesLimit: tier ? tierById(tier).externalServices : 0,
    };
  };
  const refusedByTier = (userId: string, response: Response) => {
    if (!tiers?.enforced()) return false;
    const check = checkServiceConnect({
      tier: tiers.tierOf(userId),
      used: tiers.servicesUsed(userId),
      alreadyConnected: Boolean(current(userId)),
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
  const cardStatus = (userId: string, connection = current(userId), available = true) => ({
    ...publicStatus(connection, available),
    tier: available ? tierView(userId) : null,
  });
  const switchedOff = (response: Response) => response.locals.amocrmSwitchedOff === true;
  const openFor = (userId: string | undefined) =>
    amocrmTemplateEnabledFor(userId) &&
    n8nTemplatesEnabledFor(userId) &&
    n8nSchemaInMigrations() &&
    store.durable() &&
    settings() !== null &&
    n8nConfigured();

  // Хук отключения от amoCRM: без подписи, поэтому на слово не верим — только проверяем подключение
  // этого аккаунта запросом к amoCRM (docs/N8N_AMOCRM.md, 3). Ответ всегда 200 и без подробностей.
  router.get(`${base}/uninstalled`, (request: Request, response: Response) => {
    response.status(200).json({ ok: true });
    const accountId = typeof request.query.account_id === 'string' ? request.query.account_id : '';
    if (!/^[0-9]{1,20}$/.test(accountId)) return;
    const last = uninstallChecked.get(accountId) ?? 0;
    if (now() - last < UNINSTALL_CHECK_MS) return;
    uninstallChecked.set(accountId, now());
    for (const connection of store.allActive('amocrm')) {
      if (connection.accountRef !== accountId || !openFor(connection.userId)) continue;
      if (!templates) continue;
      void templates.service.amocrmPipelines(connection.userId).catch((error: unknown) => {
        if (error instanceof DeploymentError && error.code === 'reconnect_required') {
          log(`[n8n] amoCRM: интеграция отключена в аккаунте (подключение ${connection.id})`);
        }
      });
    }
  });

  router.use(base, (request: Request, response: Response, next: NextFunction) => {
    const stateUser =
      request.path === '/callback' && typeof request.query.state === 'string'
        ? readAmocrmState(request.query.state)?.userId
        : undefined;
    const open = openFor(request.user?.id ?? stateUser);
    const signedIn = request.user?.id;
    // Раздел выключен, а amoCRM у владельца ещё подключена: карточку можно открыть и amoCRM
    // отключить. Подключить, включить шаблон, дописать пропущенные — нельзя.
    if (
      !open &&
      signedIn &&
      ((request.method === 'GET' && request.path === '/') ||
        (request.method === 'DELETE' && request.path === '/connection')) &&
      current(signedIn)
    ) {
      response.locals.amocrmSwitchedOff = true;
      next();
      return;
    }
    if (!open) {
      response.status(503).json({
        error: {
          code: 'feature_unavailable',
          message: 'Подключение amoCRM пока недоступно.',
          details: { feature: 'amocrmTemplate' },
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
    if (otherCrm?.(userId)) {
      sendError(
        response,
        409,
        'other_crm_connected',
        'У вас уже подключён Bitrix24. Сценарии работают с одной CRM: сначала отключите Bitrix24.',
      );
      return;
    }
    if (refusedByTier(userId, response)) return;
    const body = (request.body ?? {}) as { returnTo?: unknown };
    const returnTo = safeReturnTo(body.returnTo) ?? fallbackReturnTo();
    const { state, nonce, expiresAt } = createAmocrmState(userId, returnTo);
    await states.put({ id: nonce, userId, expiresAt });
    response.json({ url: amocrmAuthorizeUrl(settings()!, state) });
  });

  // Колбэк без входа: код, адрес аккаунта и state уходят сайту во фрагменте (не в логи и Referer).
  router.get(`${base}/callback`, (request: Request, response: Response) => {
    const rawState = typeof request.query.state === 'string' ? request.query.state : '';
    const state = rawState ? readAmocrmState(rawState) : null;
    if (!state) {
      response.redirect(302, withFragment(fallbackReturnTo(), { amocrm_error: 'state' }));
      return;
    }
    const returnTo = safeReturnTo(state.returnTo) ?? fallbackReturnTo();
    const error = typeof request.query.error === 'string' ? request.query.error : '';
    const code = typeof request.query.code === 'string' ? request.query.code : '';
    const host = amocrmHost(request.query.referer, request.query.platform);
    if (error || !code || code.length > 2048 || !host) {
      response.redirect(
        302,
        withFragment(returnTo, {
          amocrm_error: error === 'access_denied' ? 'denied' : host ? 'failed' : 'account',
        }),
      );
      return;
    }
    response.redirect(
      302,
      withFragment(returnTo, {
        amocrm_code: code,
        amocrm_state: rawState,
        amocrm_account: host,
      }),
    );
  });

  router.post(`${base}/confirm`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const body = (request.body ?? {}) as { code?: unknown; state?: unknown; account?: unknown };
    if (
      typeof body.code !== 'string' ||
      typeof body.state !== 'string' ||
      body.code.length > 2048
    ) {
      sendError(
        response,
        400,
        'invalid_request',
        'Не хватает данных от amoCRM. Подключите ещё раз.',
      );
      return;
    }
    // Куда уйдут код и секрет интеграции: только поддомен amoCRM или Kommo — до любого запроса.
    const host =
      typeof body.account === 'string'
        ? amocrmHost(body.account, body.account.endsWith('.amocrm.ru') ? '1' : '2')
        : null;
    if (!host) {
      sendError(
        response,
        400,
        'amocrm_account_invalid',
        'Адрес аккаунта amoCRM не распознан. Подключите ещё раз.',
      );
      return;
    }
    const state = readAmocrmState(body.state);
    if (!state || state.userId !== userId || !states.take(state.nonce, userId)) {
      sendError(
        response,
        400,
        'amocrm_state_invalid',
        'Ссылка подключения устарела, уже использована или открыта в другом аккаунте. Подключите amoCRM ещё раз.',
      );
      return;
    }
    if (refusedByTier(userId, response)) return;

    let grant;
    try {
      grant = await exchangeAmocrmCode(settings()!, host, body.code, fetchImpl);
    } catch (error) {
      if (error instanceof AmocrmOAuthError) {
        log(`[n8n] amoCRM: обмен кода для аккаунта ${userId} не удался: ${error.code}`);
        sendError(
          response,
          error.code === 'unavailable' ? 502 : 400,
          `amocrm_${error.code}`,
          error.code === 'unavailable'
            ? 'amoCRM не ответила. Попробуйте ещё раз через минуту.'
            : 'amoCRM не подтвердила подключение. Подключите ещё раз.',
        );
        return;
      }
      throw error;
    }

    try {
      const saved = await connections.connect(userId, grant);
      response.json(cardStatus(userId, saved));
    } catch (error) {
      const code = error instanceof AmocrmConnectionError ? error.code : 'storage_failed';
      log(`[n8n] amoCRM: подключение аккаунта ${userId} не сохранено: ${code}`);
      if (code === 'other_account') {
        const existing = current(userId);
        sendError(
          response,
          409,
          'amocrm_other_account',
          `Уже подключён аккаунт amoCRM${existing?.accountLabel ? ` «${existing.accountLabel}»` : ''}. Чтобы подключить другой, сначала отключите его.`,
        );
        return;
      }
      sendError(
        response,
        code === 'storage_failed' ? 500 : 502,
        code === 'storage_failed' ? 'amocrm_not_saved' : 'n8n_unavailable',
        'Подключение не сохранено. Попробуйте ещё раз через минуту.',
      );
    }
  });

  router.delete(`${base}/connection`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const connection = current(userId);
    const result = connection ? await connections.disconnect(userId, connection.id) : undefined;
    if (switchedOff(response) && result) {
      log(`[n8n] amoCRM: подключение ${result.id} отключено владельцем — раздел в Ketner выключен`);
    }
    response.json(cardStatus(userId, result, !switchedOff(response)));
  });

  // --- шаблон у агента и доставка заявок -----------------------------------------------------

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

  router.get(`${base}/pipelines`, requireAuth, async (request: Request, response: Response) => {
    try {
      response.json({ pipelines: await templates.service.amocrmPipelines(request.user!.id) });
    } catch (error) {
      sendTemplateError(response, error);
    }
  });

  router.get(`${base}/templates`, requireAuth, (request: Request, response: Response) => {
    const solutionId =
      typeof request.query.solutionId === 'string' ? request.query.solutionId : null;
    const list = templates.store
      .listOf(request.user!.id)
      .filter((item) => providerOf(item) === 'amocrm')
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
      const body = (request.body ?? {}) as { fields?: unknown; language?: unknown };
      if (templateSpec(String(request.params.templateId))?.provider !== 'amocrm') {
        sendTemplateError(response, new DeploymentError('template_unknown'));
        return;
      }
      try {
        const deployment = await templates.service.enable(
          userId,
          String(request.params.solutionId),
          String(request.params.templateId),
          body.fields,
          body.language === 'en' || body.language === 'ru' ? { language: body.language } : {},
        );
        response.json(publicDeployment(deployment));
      } catch (error) {
        sendTemplateError(response, error);
      }
    },
  );

  router.delete(
    `${base}/templates/:deploymentId`,
    requireAuth,
    async (request: Request, response: Response) => {
      const deployment = templates.store.get(String(request.params.deploymentId));
      if (!deployment || providerOf(deployment) !== 'amocrm') {
        sendError(response, 404, 'not_found', 'Шаблон у агента не найден.');
        return;
      }
      const removed = await templates.service.disable(request.user!.id, deployment.id);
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
      deliveries: await templates.delivery.states(userId, leadIds, 'amocrm'),
      pending: await templates.delivery.pending(userId, 'amocrm'),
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
      const deployment = templates.store.get(body.deploymentId);
      if (!deployment || providerOf(deployment) !== 'amocrm') {
        response.status(404).json({ result: 'not_found' });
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
    response.json({ retried: await templates.delivery.backfill(userId, 'amocrm') });
  });

  return router;
}
