import { getAuthToken } from '../auth/auth-store';
import { ApiError, checkSessionInvalid } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

export { ApiError };

/**
 * Подключение amoCRM и шаблон «Заявка → amoCRM» у агента (docs/N8N_AMOCRM.md, шаг C2). Токены, id
 * объектов n8n и адреса вебхуков — только на сервере; сайт видит название аккаунта amoCRM.
 */
export interface AmocrmStatus {
  /** `false` — шаблон amoCRM выключен в Ketner, а amoCRM ещё подключена: только отключение. */
  available?: boolean;
  connected: boolean;
  status: 'connected' | 'reconnect_required' | 'disconnected' | null;
  /** Название аккаунта amoCRM. */
  account: string | null;
  lastErrorCode: string | null;
  connectedAt: string | null;
  tier?: {
    active: boolean;
    name: string | null;
    servicesUsed: number;
    servicesLimit: number;
  } | null;
}

export const AMOCRM_TEMPLATE_ID = 'lead_to_amocrm';

export interface AmocrmStage {
  id: number;
  name: string;
}

export interface AmocrmPipeline {
  id: number;
  name: string;
  isMain: boolean;
  stages: AmocrmStage[];
}

export interface AmocrmFields {
  pipelineId: number;
  statusId: number;
}

export interface AmocrmTemplate {
  id: string;
  solutionId: string;
  templateId: string;
  /** Строки, как хранит сервер: `pipelineId`, `statusId`, `language`. */
  fields: Record<string, string>;
  status: 'active' | 'paused' | 'needs_attention' | 'pending' | 'removed';
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastOkAt: string | null;
  createdAt: string;
}

export interface AmocrmLeadDelivery {
  deploymentId: string;
  templateId: string;
  state: 'sent' | 'sending' | 'failed' | 'waiting' | 'skipped' | 'unknown';
  code: string | null;
  /** Ссылка на сделку в amoCRM. */
  url: string | null;
}

async function request<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/integrations/amocrm${path}`, {
      method: init.method ?? 'GET',
      headers,
      credentials: 'include',
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new ApiError('network_error', '', 0);
  }
  checkSessionInvalid(response);
  const body = (await response.json().catch(() => null)) as
    (T & { error?: { code?: string; message?: string } }) | null;
  if (!response.ok) {
    throw new ApiError(
      body?.error?.code ?? 'unknown_error',
      body?.error?.message ?? '',
      response.status,
    );
  }
  return body as T;
}

export const amocrmApi = {
  status: () => request<AmocrmStatus>(''),
  start: (returnTo: string) =>
    request<{ url: string }>('/start', { method: 'POST', body: { returnTo } }),
  /** `account` — адрес аккаунта из возврата (сервер проверяет его до обмена кода). */
  confirm: (code: string, state: string, account: string) =>
    request<AmocrmStatus>('/confirm', { method: 'POST', body: { code, state, account } }),
  /** Отключение снимает шаблон у всех агентов; доступ в самой amoCRM снимает владелец. */
  disconnect: () => request<AmocrmStatus>('/connection', { method: 'DELETE' }),
  pipelines: async () => (await request<{ pipelines: AmocrmPipeline[] }>('/pipelines')).pipelines,
  templates: async (solutionId: string) =>
    (
      await request<{ templates: AmocrmTemplate[] }>(
        `/templates?solutionId=${encodeURIComponent(solutionId)}`,
      )
    ).templates,
  /** Включить шаблон или сменить воронку и этап. */
  enable: (solutionId: string, fields: AmocrmFields, language: 'ru' | 'en') =>
    request<AmocrmTemplate>(`/templates/${encodeURIComponent(solutionId)}/${AMOCRM_TEMPLATE_ID}`, {
      method: 'PUT',
      body: { fields, language },
    }),
  disable: (deploymentId: string) =>
    request<AmocrmTemplate>(`/templates/${encodeURIComponent(deploymentId)}`, {
      method: 'DELETE',
    }),
  deliveries: (leadIds: string[]) =>
    request<{ deliveries: Record<string, AmocrmLeadDelivery[]>; pending: number }>(
      `/deliveries?leadIds=${encodeURIComponent(leadIds.slice(0, 200).join(','))}`,
    ),
  retry: (deploymentId: string, leadId: string) =>
    request<{ result: string }>('/deliveries/retry', {
      method: 'POST',
      body: { deploymentId, leadId },
    }),
  backfill: () => request<{ retried: number }>('/backfill', { method: 'POST', body: {} }),
};

/** Фрагмент адреса после amoCRM: код, state и адрес аккаунта или ошибка. */
export function readAmocrmReturn(
  hash: string,
): { code: string; state: string; account: string } | { error: string } | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const error = params.get('amocrm_error');
  if (error) return { error };
  const code = params.get('amocrm_code');
  const state = params.get('amocrm_state');
  const account = params.get('amocrm_account');
  return code && state && account ? { code, state, account } : null;
}

export function clearAmocrmReturn(): void {
  if (typeof window === 'undefined') return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', `${pathname}${search}`);
}
