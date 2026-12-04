import { getAuthToken } from '../auth/auth-store';
import { ApiError, checkSessionInvalid } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

export { ApiError };

/** Состояние канала Telegram агента (docs/TELEGRAM_CHANNEL.md, раздел 9). Токен сюда не приходит. */
export type TelegramChannelStatus = 'connected' | 'token_invalid' | 'disconnected';

export interface TelegramChannelCard {
  status: TelegramChannelStatus;
  /**
   * `false` — канал в Ketner выключен (docs/TELEGRAM_CHANNEL.md, раздел 13): бот не отвечает
   * клиентам, карточка даёт только отключить его. Старый сервер поля не присылает — считаем `true`.
   */
  available?: boolean;
  channel: null | {
    id: string;
    username: string;
    link: string;
    status: TelegramChannelStatus;
    /** `unauthorized` — токен больше не действует; `webhook_taken` / `webhook_removed` — вебхук. */
    lastErrorCode: string | null;
    lastOkAt: string | null;
    connectedAt: string;
  };
}

async function request<T>(
  solutionId: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE}/solutions/${encodeURIComponent(solutionId)}/channels/telegram${path}`,
      {
        method: init.method ?? 'GET',
        headers,
        credentials: 'include',
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      },
    );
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

export const telegramChannelApi = {
  status: (solutionId: string) => request<TelegramChannelCard>(solutionId, ''),
  /** Токен уходит один раз и только сюда; сервер хранит его зашифрованным. */
  connect: (solutionId: string, token: string) =>
    request<TelegramChannelCard>(solutionId, '', { method: 'POST', body: { token } }),
  disconnect: (solutionId: string) =>
    request<TelegramChannelCard>(solutionId, '', { method: 'DELETE' }),
  /** «Подключить снова»: вебхук заняли или сняли — вернуть его с тем же токеном. */
  reconnect: (solutionId: string) =>
    request<TelegramChannelCard>(solutionId, '/webhook', { method: 'POST', body: {} }),
};
