import { getAuthToken } from '../auth/auth-store';
import { ApiError, checkSessionInvalid } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

export { ApiError };

/**
 * Подключение Google для шаблонов, «Заявка → Google Календарь» и «Подтверждение клиенту из Gmail» у
 * агента (docs/N8N_GOOGLE_TEMPLATES.md, шаги 7b-2 и 7b-3). Токены, id объектов n8n и адреса вебхуков —
 * только на сервере.
 */
export interface GoogleTemplatesStatus {
  /** `false` — шаблоны Google выключены в Ketner, а Google ещё подключён: только отключение. */
  available?: boolean;
  connected: boolean;
  status: 'connected' | 'reconnect_required' | 'disconnected' | null;
  /** Адрес аккаунта Google. */
  email: string | null;
  /** Что разрешено в согласии (частичное согласие допускается). */
  grants: { calendar: boolean; gmail: boolean };
  lastErrorCode: string | null;
  connectedAt: string | null;
  /** Шаблон Gmail открыт аккаунту (пилот Gmail до проверки Google, миграция 0019). */
  gmailAvailable?: boolean;
  /** Ответ на «Разрешить Gmail»: `gmail` — разрешение выдано. */
  granted?: 'gmail';
  tier?: {
    active: boolean;
    name: string | null;
    servicesUsed: number;
    servicesLimit: number;
    /**
     * Аккаунт шаблонов уже занимает место тарифа (включён шаблон Google или это аккаунт Таблицы).
     * Иначе он «только для записей»: подключение места не требует, первый шаблон Google — требует.
     */
    templatesCounted?: boolean;
  } | null;
}

export const CALENDAR_TEMPLATE_ID = 'lead_to_google_calendar';
export const GMAIL_TEMPLATE_ID = 'lead_to_gmail_confirmation';
/** Не больше стольких писем у агента за сутки (сервер: GMAIL_DAILY_LIMIT_PER_AGENT). */
export const GMAIL_DAILY_LIMIT = 30;

export interface GmailFields {
  variant: 'short' | 'detailed';
  signature: string;
}

/** Письмо, которое уйдёт клиенту (имя клиента — пример). `text` одобряется при включении. */
export interface GmailPreview {
  subject: string;
  body: string;
  text: string;
}

/** Через сколько минут после заявки событие (как на сервере). */
export const CALENDAR_DELAYS = [0, 15, 30, 60, 120, 240, 1440, 2880] as const;
/** Длительность события, минуты. */
export const CALENDAR_DURATIONS = [15, 30, 45, 60] as const;

export interface CalendarFields {
  delayMinutes: number;
  durationMinutes: (typeof CALENDAR_DURATIONS)[number];
}

export interface CalendarTemplate {
  id: string;
  solutionId: string;
  templateId: string;
  /**
   * Строки, как хранит сервер: `delayMinutes` (у копий до списка в минутах — `delayHours`),
   * `durationMinutes`, `calendarId`, `language`.
   */
  fields: Record<string, string>;
  status: 'active' | 'paused' | 'needs_attention' | 'pending' | 'removed';
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastOkAt: string | null;
  createdAt: string;
}

export interface CalendarLeadDelivery {
  deploymentId: string;
  templateId: string;
  /** `skipped` — письмо не отправлялось по правилу; `unknown` — письмо могло уйти (Gmail). */
  state: 'sent' | 'sending' | 'failed' | 'waiting' | 'skipped' | 'unknown';
  code: string | null;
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
    response = await fetch(`${API_BASE}/integrations/google-templates${path}`, {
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

export const googleTemplatesApi = {
  status: () => request<GoogleTemplatesStatus>(''),
  /**
   * Подключение просит Календарь; `gmail` — шаг «Разрешить Gmail» (отдельное согласие Google на тот
   * же аккаунт, N8N_GOOGLE_TEMPLATES, 1.4).
   */
  start: (returnTo: string, options: { gmail?: boolean } = {}) =>
    request<{ url: string }>('/start', {
      method: 'POST',
      body: { returnTo, ...(options.gmail ? { gmail: true } : {}) },
    }),
  confirm: (code: string, state: string) =>
    request<GoogleTemplatesStatus>('/confirm', { method: 'POST', body: { code, state } }),
  /** Отключение снимает шаблоны Google у всех агентов и отзывает доступ. */
  disconnect: () => request<GoogleTemplatesStatus>('/connection', { method: 'DELETE' }),
  templates: async (solutionId: string) =>
    (
      await request<{ templates: CalendarTemplate[] }>(
        `/templates?solutionId=${encodeURIComponent(solutionId)}`,
      )
    ).templates,
  /** Включить шаблон, сменить время или создать календарь снова (если его удалили). */
  enableCalendar: (solutionId: string, fields: CalendarFields, language: 'ru' | 'en') =>
    request<CalendarTemplate>(
      `/templates/${encodeURIComponent(solutionId)}/${CALENDAR_TEMPLATE_ID}`,
      { method: 'PUT', body: { fields, language } },
    ),
  /** Точный текст письма перед одобрением. */
  previewGmail: (solutionId: string, fields: GmailFields, language: 'ru' | 'en') =>
    request<GmailPreview>(
      `/templates/${encodeURIComponent(solutionId)}/${GMAIL_TEMPLATE_ID}/preview`,
      { method: 'POST', body: { fields, language } },
    ),
  /** Включить письмо клиенту с тем текстом, что видел владелец (это и есть одобрение). */
  enableGmail: (
    solutionId: string,
    fields: GmailFields,
    language: 'ru' | 'en',
    approvedText: string,
  ) =>
    request<CalendarTemplate>(`/templates/${encodeURIComponent(solutionId)}/${GMAIL_TEMPLATE_ID}`, {
      method: 'PUT',
      body: { fields, language, approvedText },
    }),
  disable: (deploymentId: string) =>
    request<CalendarTemplate>(`/templates/${encodeURIComponent(deploymentId)}`, {
      method: 'DELETE',
    }),
  deliveries: (leadIds: string[]) =>
    request<{ deliveries: Record<string, CalendarLeadDelivery[]>; pending: number }>(
      `/deliveries?leadIds=${encodeURIComponent(leadIds.slice(0, 200).join(','))}`,
    ),
  retry: (deploymentId: string, leadId: string) =>
    request<{ result: string }>('/deliveries/retry', {
      method: 'POST',
      body: { deploymentId, leadId },
    }),
  backfill: () => request<{ retried: number }>('/backfill', { method: 'POST', body: {} }),
};

/** Фрагмент адреса после Google: код и state или ошибка. */
export function readGoogleTemplatesReturn(
  hash: string,
): { code: string; state: string } | { error: string } | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const error = params.get('gt_error');
  if (error) return { error };
  const code = params.get('gt_code');
  const state = params.get('gt_state');
  return code && state ? { code, state } : null;
}

export function clearGoogleTemplatesReturn(): void {
  if (typeof window === 'undefined') return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', `${pathname}${search}`);
}

export const GOOGLE_CALENDAR_URL = 'https://calendar.google.com/calendar/r';
