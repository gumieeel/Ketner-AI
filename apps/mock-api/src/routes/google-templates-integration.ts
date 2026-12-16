import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import { fallbackReturnTo, safeReturnTo } from '../github/oauth.js';
import {
  GoogleOAuthError,
  createCodeVerifier,
  exchangeGoogleCode,
  revokeGoogleToken,
  withFragment,
  type GoogleGrant,
  type GoogleOAuthSettings,
} from '../google/oauth.js';
import { checkServiceConnect, type ServiceConnectCheck } from '../billing/external-services.js';
import { tierById, type TierId } from '../services/tiers.js';
import type { IntegrationConnection, IntegrationConnectionStore } from '../n8n/connection-store.js';
import { GoogleConnectionError, type GoogleConnections } from '../n8n/google-connections.js';
import {
  checkTemplateScopes,
  createGoogleTemplatesState,
  googleTemplatesAuthorizeUrl,
  googleTemplatesOAuthSettings,
  grantsOf,
  readGoogleTemplatesState,
} from '../n8n/google-oauth.js';
import type { GoogleTemplatesStateStore } from '../n8n/google-state-store.js';
import {
  gmailTemplateEnabledFor,
  googleTemplatesEnabledFor,
  templateApprovalInMigrations,
} from '../n8n/google-switch.js';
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

export interface GoogleTemplatesRouterDeps {
  store: IntegrationConnectionStore;
  states: GoogleTemplatesStateStore;
  connections: GoogleConnections;
  /** Подмена настроек OAuth в тестах; по умолчанию — `GOOGLE_TEMPLATES_CLIENT_*`. */
  settings?: () => GoogleOAuthSettings | null;
  n8nConfigured?: () => boolean;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  /**
   * Тариф: один аккаунт Google — одно место (N8N_GOOGLE_TEMPLATES, 1.3). Аккаунт Google шаблонов
   * занимает место, только когда на нём включён шаблон Google или это аккаунт Google Таблицы;
   * иначе он «только для записей» агента-работника и места не занимает (решение владельца
   * 16.12.2026). Подключение поэтому требует только тарифа, а место проверяется при включении
   * первого шаблона Google. `servicesUsed` — занятые места аккаунта (Notion, amoCRM и аккаунты
   * Google по этому правилу), `templatesAccountCounted` — аккаунт шаблонов уже занимает место.
   */
  tiers?: {
    enforced: () => boolean;
    tierOf: (userId: string) => TierId | null;
    servicesUsed: (userId: string) => number;
    templatesAccountCounted: (userId: string) => boolean;
  };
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
  not_connected: [409, 'google_not_connected', 'Сначала подключите Google.'],
  reconnect_required: [
    409,
    'google_reconnect_required',
    'Доступ к Google отозван или устарел. Подключите Google снова.',
  ],
  scope_missing: [
    409,
    'google_scope_missing',
    'Нужное разрешение Google не выдано. Подключите Google снова и отметьте его.',
  ],
  fields_invalid: [400, 'fields_invalid', 'Проверьте поля шаблона.'],
  preview_changed: [
    409,
    'preview_changed',
    'Текст письма изменился (поменялись поля или название агента). Посмотрите письмо ещё раз.',
  ],
  approval_unavailable: [
    503,
    'gmail_unavailable',
    'Подтверждение клиенту из Gmail пока недоступно.',
  ],
  google_unavailable: [502, 'google_unavailable', 'Google не ответил. Попробуйте через минуту.'],
  n8n_unavailable: [
    502,
    'n8n_unavailable',
    'Сервис шаблонов временно недоступен. Попробуйте через минуту.',
  ],
  not_configured: [503, 'feature_unavailable', 'Шаблоны Google пока недоступны.'],
  storage_failed: [500, 'not_saved', 'Не сохранено. Попробуйте ещё раз через минуту.'],
};

function sendTemplateError(response: Response, error: unknown): void {
  if (!(error instanceof DeploymentError)) throw error;
  const [status, code, message] = ERRORS[error.code] ?? [
    502,
    'google_unavailable',
    'Не получилось. Попробуйте через минуту.',
  ];
  response.status(status).json({
    error: { code, message, ...(error.field ? { details: { field: error.field } } : {}) },
  });
}

/** Шаблон Gmail открыт аккаунту: пилот Gmail (до проверки Google) и миграция 0019. */
function gmailOpenFor(userId: string): boolean {
  return gmailTemplateEnabledFor(userId) && templateApprovalInMigrations();
}

/** Что видит сайт: без токенов и id объектов n8n. */
function publicStatus(
  connection: IntegrationConnection | undefined,
  available: boolean,
  gmailOpen: boolean,
) {
  const active = Boolean(connection && connection.status !== 'disconnected');
  return {
    available,
    connected: active,
    status: connection?.status ?? null,
    email: active ? (connection?.accountLabel ?? null) : null,
    grants: active && connection ? grantsOf(connection.scopes) : { calendar: false, gmail: false },
    lastErrorCode: connection?.lastErrorCode ?? null,
    connectedAt: connection?.connectedAt ?? null,
    /** Шаблон Gmail открыт аккаунту: пилот Gmail и миграция 0019. */
    gmailAvailable: available && gmailOpen,
  };
}

/**
 * Подключение Google для шаблонов n8n и шаблон «Заявка → Google Календарь»
 * (docs/N8N_GOOGLE_TEMPLATES.md, 1–3; шаг 7b-2). Поток как у Notion: колбэк без сессии отдаёт код
 * сайту во фрагменте адреса, обмен — `POST /confirm` в той же сессии; `state` подписан и одноразов,
 * PKCE verifier — только на сервере.
 *
 * Закрыто (503 `feature_unavailable`), пока не выполнено всё сразу: переключатель или пилот
 * (n8n/google-switch.ts); раздел шаблонов n8n открыт (n8n/switch.ts, таблицы 0018); заданы
 * `GOOGLE_TEMPLATES_CLIENT_ID` / `GOOGLE_TEMPLATES_CLIENT_SECRET`; настроен n8n. Закрыто, а Google
 * подключён — можно открыть карточку и отключить.
 */
export function createGoogleTemplatesRouter({
  store,
  states,
  connections,
  settings: injected,
  n8nConfigured: injectedN8n,
  fetchImpl: injectedFetch,
  log: injectedLog,
  tiers,
  templates,
}: GoogleTemplatesRouterDeps): Router {
  const settings = injected ?? (() => googleTemplatesOAuthSettings());
  const n8nConfigured = injectedN8n ?? (() => n8nConfigFromEnv() !== null);
  const fetchImpl = injectedFetch ?? fetch;
  const log = injectedLog ?? ((message: string) => console.warn(message));
  const router = Router();
  const base = '/integrations/google-templates';

  const current = (userId: string) => store.activeOf(userId, 'google');

  const tierView = (userId: string) => {
    if (!tiers?.enforced()) return null;
    const tier = tiers.tierOf(userId);
    return {
      active: tier !== null,
      name: tier ? tierById(tier).name : null,
      servicesUsed: tiers.servicesUsed(userId),
      servicesLimit: tier ? tierById(tier).externalServices : 0,
      /** Аккаунт шаблонов уже занимает место: включение шаблона Google нового места не требует. */
      templatesCounted: tiers.templatesAccountCounted(userId),
    };
  };

  const sendTierRefusal = (
    response: Response,
    check: Exclude<ServiceConnectCheck, { ok: true }>,
  ) => {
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
  };

  /**
   * Подключение Google шаблонов: нужен активный тариф, место — нет (аккаунт может быть «только для
   * записей»). Место проверяет включение первого шаблона Google (`refusedSlot`).
   */
  const refusedByTier = (userId: string, response: Response) => {
    if (!tiers?.enforced()) return false;
    const check = checkServiceConnect({
      tier: tiers.tierOf(userId),
      used: 0,
      alreadyConnected: true,
    });
    if (check.ok) return false;
    sendTierRefusal(response, check);
    return true;
  };

  /** Первый шаблон Google на аккаунте «только для записей» занимает место внешнего сервиса. */
  const refusedSlot = (userId: string, response: Response) => {
    if (!tiers?.enforced() || tiers.templatesAccountCounted(userId)) return false;
    const check = checkServiceConnect({
      tier: tiers.tierOf(userId),
      used: tiers.servicesUsed(userId),
      alreadyConnected: false,
    });
    if (check.ok) return false;
    sendTierRefusal(response, check);
    return true;
  };

  const cardStatus = (userId: string, connection = current(userId), available = true) => ({
    ...publicStatus(connection, available, gmailOpenFor(userId)),
    tier: available ? tierView(userId) : null,
  });
  const switchedOff = (response: Response) => response.locals.googleTemplatesOff === true;

  router.use(base, (request: Request, response: Response, next: NextFunction) => {
    const stateUser =
      request.path === '/callback' && typeof request.query.state === 'string'
        ? readGoogleTemplatesState(request.query.state)?.userId
        : undefined;
    const userId = request.user?.id ?? stateUser;
    const open =
      googleTemplatesEnabledFor(userId) &&
      n8nTemplatesEnabledFor(userId) &&
      n8nSchemaInMigrations() &&
      store.durable() &&
      settings() !== null &&
      n8nConfigured();
    const signedIn = request.user?.id;
    if (
      !open &&
      signedIn &&
      ((request.method === 'GET' && request.path === '/') ||
        (request.method === 'DELETE' && request.path === '/connection')) &&
      current(signedIn)
    ) {
      response.locals.googleTemplatesOff = true;
      next();
      return;
    }
    if (!open) {
      response.status(503).json({
        error: {
          code: 'feature_unavailable',
          message: 'Шаблоны Google пока недоступны.',
          details: { feature: 'googleTemplates' },
        },
      });
      return;
    }
    next();
  });

  router.get(base, requireAuth, (request: Request, response: Response) => {
    response.json(cardStatus(request.user!.id, undefined, !switchedOff(response)));
  });

  /** Шаг «Разрешить Gmail» возможен: пилот Gmail, 0019, подключение Google работает. */
  const refusedGmailStep = (userId: string, response: Response) => {
    if (!gmailOpenFor(userId)) {
      sendError(
        response,
        503,
        'gmail_unavailable',
        'Подтверждение клиенту из Gmail пока недоступно.',
      );
      return true;
    }
    if (current(userId)?.status !== 'connected') {
      sendError(response, 409, 'google_not_connected', 'Сначала подключите Google.');
      return true;
    }
    return false;
  };

  /**
   * Подключение просит Календарь (и Gmail, если он уже был выдан этому подключению — повторное
   * подключение); `gmail: true` — шаг «Разрешить Gmail» (N8N_GOOGLE_TEMPLATES, 1.4).
   */
  router.post(`${base}/start`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    if (refusedByTier(userId, response)) return;
    const body = (request.body ?? {}) as { returnTo?: unknown; gmail?: unknown };
    const purpose = body.gmail === true ? 'gmail' : 'connect';
    if (purpose === 'gmail' && refusedGmailStep(userId, response)) return;
    const existing = current(userId);
    const active = existing && existing.status !== 'disconnected' ? existing : undefined;
    const gmail =
      purpose === 'gmail' ||
      (Boolean(active && grantsOf(active.scopes).gmail) && gmailOpenFor(userId));
    const returnTo = safeReturnTo(body.returnTo) ?? fallbackReturnTo();
    const { state, nonce, expiresAt } = createGoogleTemplatesState(
      userId,
      returnTo,
      undefined,
      undefined,
      purpose,
    );
    const verifier = createCodeVerifier();
    await states.put({ id: nonce, userId, verifier, expiresAt });
    response.json({
      url: googleTemplatesAuthorizeUrl(settings()!, state, verifier, {
        gmail,
        ...(active ? { loginHint: active.accountRef } : {}),
      }),
    });
  });

  router.get(`${base}/callback`, (request: Request, response: Response) => {
    const rawState = typeof request.query.state === 'string' ? request.query.state : '';
    const state = rawState ? readGoogleTemplatesState(rawState) : null;
    if (!state) {
      response.redirect(302, withFragment(fallbackReturnTo(), { gt_error: 'state' }));
      return;
    }
    const returnTo = safeReturnTo(state.returnTo) ?? fallbackReturnTo();
    const error = typeof request.query.error === 'string' ? request.query.error : '';
    const code = typeof request.query.code === 'string' ? request.query.code : '';
    if (error || !code || code.length > 512) {
      response.redirect(
        302,
        withFragment(returnTo, { gt_error: error === 'access_denied' ? 'denied' : 'failed' }),
      );
      return;
    }
    response.redirect(302, withFragment(returnTo, { gt_code: code, gt_state: rawState }));
  });

  router.post(`${base}/confirm`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const body = (request.body ?? {}) as { code?: unknown; state?: unknown };
    if (typeof body.code !== 'string' || typeof body.state !== 'string' || body.code.length > 512) {
      sendError(
        response,
        400,
        'invalid_request',
        'Не хватает данных от Google. Подключите ещё раз.',
      );
      return;
    }
    const state = readGoogleTemplatesState(body.state);
    const verifier = state && state.userId === userId ? states.take(state.nonce, userId) : null;
    if (!state || !verifier) {
      sendError(
        response,
        400,
        'google_state_invalid',
        'Ссылка подключения устарела, уже использована или открыта в другом аккаунте. Подключите Google ещё раз.',
      );
      return;
    }
    if (refusedByTier(userId, response)) return;
    const gmailStep = state.purpose === 'gmail';
    if (gmailStep && refusedGmailStep(userId, response)) return;

    let grant: GoogleGrant;
    try {
      grant = await exchangeGoogleCode(
        settings()!,
        body.code,
        verifier,
        fetchImpl,
        Date.now(),
        (raw) => checkTemplateScopes(raw, state.purpose),
        // Шаг Gmail — согласие на тот же аккаунт: отзыв снял бы и работающий Календарь.
        !gmailStep,
      );
    } catch (error) {
      if (!(error instanceof GoogleOAuthError)) throw error;
      log(`[n8n] Google: обмен кода для аккаунта ${userId} не удался: ${error.code}`);
      const messages: Record<string, string> = gmailStep
        ? {
            excess_scope:
              'Google выдал больше разрешений, чем нужно. Gmail не подключён, подключение Google осталось как было.',
            missing_scope:
              'Нужно разрешить и Календарь, и Gmail. Gmail не подключён, подключение Google осталось как было — попробуйте ещё раз и отметьте оба.',
            no_refresh_token:
              'Google не выдал постоянный доступ. Gmail не подключён — попробуйте ещё раз.',
            unavailable: 'Google не ответил. Попробуйте ещё раз через минуту.',
          }
        : {
            excess_scope:
              'Google выдал больше разрешений, чем нужно. Подключение отменено, доступ отозван. Попробуйте ещё раз.',
            missing_scope: 'Вы не разрешили Календарь. Подключите снова и отметьте его.',
            no_refresh_token: 'Google не выдал постоянный доступ. Попробуйте подключить ещё раз.',
            unavailable: 'Google не ответил. Попробуйте ещё раз через минуту.',
          };
      sendError(
        response,
        error.code === 'unavailable' ? 502 : 400,
        `google_${error.code}`,
        messages[error.code] ?? 'Google не подтвердил подключение. Подключите ещё раз.',
      );
      return;
    }
    // Тариф мог кончиться, пока владелец был в Google. Место здесь не нужно (см. refusedByTier).
    if (!gmailStep && refusedByTier(userId, response)) {
      await revokeGoogleToken(grant.refreshToken, fetchImpl);
      return;
    }

    try {
      const saved = await connections.connect(userId, grant);
      response.json({ ...cardStatus(userId, saved), ...(gmailStep ? { granted: 'gmail' } : {}) });
    } catch (error) {
      const code = error instanceof GoogleConnectionError ? error.code : 'storage_failed';
      log(`[n8n] Google: подключение аккаунта ${userId} не сохранено: ${code}`);
      if (code === 'other_account') {
        const existing = current(userId);
        sendError(
          response,
          409,
          'google_other_account',
          `Уже подключён аккаунт Google${existing?.accountLabel ? ` ${existing.accountLabel}` : ''}. Чтобы подключить другой, сначала отключите его.`,
        );
        return;
      }
      sendError(
        response,
        code === 'storage_failed' ? 500 : 502,
        code === 'storage_failed' ? 'google_not_saved' : 'n8n_unavailable',
        'Подключение не сохранено. Попробуйте ещё раз через минуту.',
      );
    }
  });

  router.delete(`${base}/connection`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    const connection = current(userId);
    const result = connection ? await connections.disconnect(userId, connection.id) : undefined;
    if (switchedOff(response) && result) {
      log(`[n8n] Google: подключение ${result.id} отключено владельцем — раздел в Ketner выключен`);
    }
    response.json(cardStatus(userId, result, !switchedOff(response)));
  });

  // --- шаблоны у агентов ------------------------------------------------------------------------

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
  const ownGoogle = (userId: string, deploymentId: string) => {
    const deployment = templates.store.get(deploymentId);
    return deployment && deployment.userId === userId && providerOf(deployment) === 'google'
      ? deployment
      : undefined;
  };

  router.get(`${base}/templates`, requireAuth, (request: Request, response: Response) => {
    const solutionId =
      typeof request.query.solutionId === 'string' ? request.query.solutionId : null;
    const list = templates.store
      .listOf(request.user!.id)
      .filter((item) => providerOf(item) === 'google')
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
      const templateId = String(request.params.templateId);
      if (templateSpec(templateId)?.provider !== 'google') {
        sendTemplateError(response, new DeploymentError('template_unknown'));
        return;
      }
      if (refusedSlot(userId, response)) return;
      const body = (request.body ?? {}) as {
        fields?: unknown;
        language?: unknown;
        approvedText?: unknown;
      };
      try {
        const deployment = await templates.service.enable(
          userId,
          String(request.params.solutionId),
          templateId,
          body.fields,
          {
            ...(body.language === 'en' || body.language === 'ru'
              ? { language: body.language }
              : {}),
            ...(typeof body.approvedText === 'string' && body.approvedText.length <= 5000
              ? { approvedText: body.approvedText }
              : {}),
          },
        );
        response.json(publicDeployment(deployment));
      } catch (error) {
        sendTemplateError(response, error);
      }
    },
  );

  /** Точный текст письма Gmail перед одобрением (имя клиента — пример). */
  router.post(
    `${base}/templates/:solutionId/:templateId/preview`,
    requireAuth,
    async (request: Request, response: Response) => {
      const templateId = String(request.params.templateId);
      if (templateSpec(templateId)?.action !== 'message.send') {
        sendTemplateError(response, new DeploymentError('template_unknown'));
        return;
      }
      const body = (request.body ?? {}) as { fields?: unknown; language?: unknown };
      try {
        response.json(
          await templates.service.gmailPreview(
            request.user!.id,
            String(request.params.solutionId),
            body.fields,
            body.language === 'en' ? 'en' : 'ru',
          ),
        );
      } catch (error) {
        sendTemplateError(response, error);
      }
    },
  );

  router.delete(
    `${base}/templates/:deploymentId`,
    requireAuth,
    async (request: Request, response: Response) => {
      const userId = request.user!.id;
      const deploymentId = String(request.params.deploymentId);
      const removed = ownGoogle(userId, deploymentId)
        ? await templates.service.disable(userId, deploymentId)
        : undefined;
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
      deliveries: await templates.delivery.states(userId, leadIds, 'google'),
      pending: await templates.delivery.pending(userId, 'google'),
    });
  });

  router.post(
    `${base}/deliveries/retry`,
    requireAuth,
    async (request: Request, response: Response) => {
      const userId = request.user!.id;
      const body = (request.body ?? {}) as { deploymentId?: unknown; leadId?: unknown };
      if (typeof body.deploymentId !== 'string' || typeof body.leadId !== 'string') {
        sendError(response, 400, 'invalid_request', 'Не указаны шаблон и заявка.');
        return;
      }
      if (!ownGoogle(userId, body.deploymentId)) {
        response.status(404).json({ result: 'not_found' });
        return;
      }
      const result = await templates.delivery.retryLead(userId, body.deploymentId, body.leadId);
      response.status(result === 'not_found' ? 404 : 200).json({ result });
    },
  );

  router.post(`${base}/backfill`, requireAuth, async (request: Request, response: Response) => {
    const userId = request.user!.id;
    if (tierInactive(userId, response)) return;
    response.json({ retried: await templates.delivery.backfill(userId, 'google') });
  });

  return router;
}
