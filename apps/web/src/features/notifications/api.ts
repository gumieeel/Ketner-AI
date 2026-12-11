import { getAuthToken } from '../auth/auth-store';
import { ApiError, checkSessionInvalid } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

/** Письма владельцу из настроек (сервер: routes/billing.ts, `/billing/notifications`). */
export interface EmailPrefs {
  /** Сводка заявок за неделю — по понедельникам, если были заявки или вопросы без ответа. */
  weeklyLeads: boolean;
}

async function request(init: { method?: string; body?: unknown } = {}): Promise<EmailPrefs> {
  const headers: Record<string, string> = {};
  const token = getAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/billing/notifications`, {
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
    (EmailPrefs & { error?: { code?: string; message?: string } }) | null;
  if (!response.ok || !body) {
    throw new ApiError(
      body?.error?.code ?? 'unknown_error',
      body?.error?.message ?? '',
      response.status,
    );
  }
  return { weeklyLeads: body.weeklyLeads !== false };
}

export const emailPrefsApi = {
  get: () => request(),
  set: (prefs: EmailPrefs) => request({ method: 'PUT', body: prefs }),
};
