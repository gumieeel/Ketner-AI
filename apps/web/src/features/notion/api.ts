import { getAuthToken } from '../auth/auth-store';
import { ApiError, checkSessionInvalid } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

export { ApiError };

/**
 * Подключение Notion и шаблон «Заявка → Notion» у агента (docs/N8N_TEMPLATES.md, шаг 5).
 * Токены, id объектов n8n и адреса вебхуков живут только на сервере.
 */
export interface NotionStatus {
  /**
   * `false` — отправка в Notion выключена в Ketner, а Notion у владельца ещё подключён: карточка
   * показывает только отключение (docs/N8N_TEMPLATES.md, раздел 12). Нет поля — как `true`.
   */
  available?: boolean;
  connected: boolean;
  status: 'connected' | 'reconnect_required' | 'disconnected' | null;
  /** Название рабочего пространства Notion. */
  workspace: string | null;
  lastErrorCode: string | null;
  connectedAt: string | null;
  /** Тариф для внешних сервисов; `null` — тарифы не проверяются. */
  tier?: {
    active: boolean;
    name: string | null;
    servicesUsed: number;
    servicesLimit: number;
  } | null;
}

/** База Notion, к которой владелец дал Ketner доступ: свойства и их типы. */
export interface NotionDatabase {
  id: string;
  title: string;
  properties: Record<string, string>;
}

/** Поля шаблона: база и названия её свойств. */
export interface NotionLeadFields {
  databaseId: string;
  titleProperty: string;
  leadIdProperty: string;
  contactProperty?: string;
  questionProperty?: string;
  agentProperty?: string;
  linkProperty?: string;
}

export const NOTION_TEMPLATE_ID = 'lead_to_notion';

/** Шаблон у агента. */
export interface NotionTemplate {
  id: string;
  solutionId: string;
  templateId: string;
  fields: NotionLeadFields;
  status: 'active' | 'paused' | 'needs_attention' | 'pending' | 'removed';
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastOkAt: string | null;
  createdAt: string;
}

export type NotionLeadState = 'sent' | 'sending' | 'failed' | 'waiting';

/** Отметка у заявки: по строке на каждый шаблон, который брался за неё. */
export interface NotionLeadDelivery {
  deploymentId: string;
  templateId: string;
  state: NotionLeadState;
  code: string | null;
  /** Ссылка на запись в Notion, если сервис её дал. */
  url: string | null;
}

export type NotionRetryResult =
  | 'started'
  | 'retrying'
  | 'sent'
  | 'in_progress'
  | 'limit'
  | 'not_found'
  | 'not_connected'
  | 'needs_attention'
  | 'tier_inactive';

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
    response = await fetch(`${API_BASE}/integrations/notion${path}`, {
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

export const notionApi = {
  status: () => request<NotionStatus>(''),
  /** Адрес Notion для согласия; после него человек вернётся на `returnTo`. */
  start: (returnTo: string) =>
    request<{ url: string }>('/start', { method: 'POST', body: { returnTo } }),
  confirm: (code: string, state: string) =>
    request<NotionStatus>('/confirm', { method: 'POST', body: { code, state } }),
  /** Отключение снимает шаблоны у всех агентов аккаунта. */
  disconnect: () => request<NotionStatus>('/connection', { method: 'DELETE' }),
  databases: async () => (await request<{ databases: NotionDatabase[] }>('/databases')).databases,
  templates: async (solutionId: string) =>
    (
      await request<{ templates: NotionTemplate[] }>(
        `/templates?solutionId=${encodeURIComponent(solutionId)}`,
      )
    ).templates,
  /** Включить шаблон у агента или сменить базу и свойства включённого. */
  enable: (solutionId: string, fields: NotionLeadFields) =>
    request<NotionTemplate>(`/templates/${encodeURIComponent(solutionId)}/${NOTION_TEMPLATE_ID}`, {
      method: 'PUT',
      body: { fields },
    }),
  disable: (deploymentId: string) =>
    request<NotionTemplate>(`/templates/${encodeURIComponent(deploymentId)}`, {
      method: 'DELETE',
    }),
  /** Отметки у заявок и сколько заявок не отправлено (кнопка «Дописать пропущенные»). */
  deliveries: (leadIds: string[]) =>
    request<{ deliveries: Record<string, NotionLeadDelivery[]>; pending: number }>(
      `/deliveries?leadIds=${encodeURIComponent(leadIds.slice(0, 200).join(','))}`,
    ),
  retry: (deploymentId: string, leadId: string) =>
    request<{ result: NotionRetryResult }>('/deliveries/retry', {
      method: 'POST',
      body: { deploymentId, leadId },
    }),
  backfill: () => request<{ retried: number }>('/backfill', { method: 'POST', body: {} }),
};

/** Фрагмент адреса после Notion: код и state для подтверждения или ошибка. */
export function readNotionReturn(
  hash: string,
): { code: string; state: string } | { error: string } | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const error = params.get('notion_error');
  if (error) return { error };
  const code = params.get('notion_code');
  const state = params.get('notion_state');
  return code && state ? { code, state } : null;
}

/** Убирает фрагмент из адреса: код не остаётся в истории браузера. */
export function clearNotionReturn(): void {
  if (typeof window === 'undefined') return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', `${pathname}${search}`);
}

/** Ссылка на базу Notion по id (открывается у того, у кого есть доступ к базе). */
export function notionDatabaseUrl(databaseId: string): string {
  return `https://www.notion.so/${databaseId.replace(/-/g, '')}`;
}
