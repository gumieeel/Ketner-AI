import { getAuthToken } from '../auth/auth-store';
import { ApiError, checkSessionInvalid } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

export { ApiError };

export type MailProvider = 'gmail' | 'yandex' | 'mailru';

export interface MailAccountView {
  id: string;
  provider: MailProvider;
  address: string;
  /** `auth_failed` — пароль приложения больше не подходит, ящик не читается. */
  status: 'connected' | 'auth_failed';
  /** Почему последнее чтение не удалось; `daily_limit` — дневной предел писем. */
  lastErrorCode: string | null;
  lastOkAt: string | null;
  /** Чьими данными пишутся черновики; `null` — выбирает Ketner. */
  agent: { id: string; name: string } | null;
}

/** Утренняя сводка по почте в боте Ketner. */
export interface MailDigestSettings {
  /** `null` — не присылать. */
  hour: number | null;
  /** Чей это час: пояс владельца. */
  timeZone: string;
  /** Бот Ketner привязан: без него сводке некуда прийти. */
  telegram: boolean;
}

/** Как владелец пишет письма: по ним Ketner подбирает манеру черновиков. */
export interface MailStyle {
  note: string;
  samples: string[];
}

export interface MailCardState {
  available: boolean;
  /** Без тарифа письма приходят, но не разбираются. */
  hasTier: boolean;
  /** Сколько ящиков можно подключить. */
  max: number;
  agents: Array<{ id: string; name: string }>;
  accounts: MailAccountView[];
  /** Писем, оставшихся от отключённых ящиков. */
  leftover: number;
  digest: MailDigestSettings;
  style: MailStyle;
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
    response = await fetch(`${API_BASE}/mail-accounts${path}`, {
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

function browserTimeZone(): { timeZone?: string } {
  try {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return timeZone ? { timeZone } : {};
  } catch {
    return {};
  }
}

const one = (id: string) => `/${encodeURIComponent(id)}`;

export const mailApi = {
  card: () => request<MailCardState>(''),
  /** Подключить ящик или заменить пароль подключённого: сервер сначала входит в почту. */
  connect: (input: { provider: MailProvider; address: string; password: string }) =>
    request<MailAccountView>('', {
      method: 'POST',
      body: { ...input, ...browserTimeZone() },
    }),
  setAgent: (id: string, solutionId: string | null) =>
    request<MailAccountView>(one(id), { method: 'PATCH', body: { solutionId } }),
  /** Час сводки по поясу этого браузера. */
  setDigestHour: (hour: number | null) =>
    request<MailDigestSettings>('/digest', {
      method: 'PUT',
      body: { hour, ...browserTimeZone() },
    }),
  /** Пустые заметка и примеры — Ketner их стирает. */
  setStyle: (style: MailStyle) => request<MailStyle>('/style', { method: 'PUT', body: style }),
  /** Стереть письма отключённых ящиков, не дожидаясь срока хранения. */
  eraseLetters: () => request<{ erased: number }>('/letters', { method: 'DELETE' }),
  disconnect: (id: string) => request<{ ok: true }>(one(id), { method: 'DELETE' }),
};
