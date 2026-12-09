import { getAuthToken } from '../auth/auth-store';
import { ApiError, checkSessionInvalid } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

export { ApiError };

/** Состояние канала WhatsApp агента (docs/WHATSAPP_CHANNEL.md, разделы 2, 10). Пока — пилот. */
export type WhatsAppChannelStatus = 'connected' | 'token_invalid' | 'disconnected';

export interface WhatsAppChannelCard {
  status: WhatsAppChannelStatus;
  /** `false` — канал выключен: карточка даёт только отключить номер. */
  available?: boolean;
  channel: null | {
    id: string;
    displayPhone: string;
    verifiedName: string | null;
    /** `https://wa.me/<номер>` — открыть чат с номером. */
    link: string | null;
    status: WhatsAppChannelStatus;
    /** `unauthorized`, `number_unregistered`, `restricted` — канал сломан; `payment_required`. */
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
      `${API_BASE}/solutions/${encodeURIComponent(solutionId)}/channels/whatsapp${path}`,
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

export const whatsappChannelApi = {
  status: (solutionId: string) => request<WhatsAppChannelCard>(solutionId, ''),
  /** Пилот: подключить номер Ketner (токен — только на сервере). */
  connect: (solutionId: string) =>
    request<WhatsAppChannelCard>(solutionId, '', { method: 'POST', body: {} }),
  disconnect: (solutionId: string) =>
    request<WhatsAppChannelCard>(solutionId, '', { method: 'DELETE' }),
};
