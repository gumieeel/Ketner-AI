import { getAuthToken } from '../auth/auth-store';
import { ApiError, checkSessionInvalid } from '../chat/api';
import { API_BASE } from '@/lib/api-config';

export { ApiError };

/** Режим агента в личном Telegram: «Выкл.», «Черновик», «Сам» (docs/PRODUCT_V2.md, 1d). */
export type TelegramBusinessMode = 'off' | 'draft' | 'auto';

/** Что мешает агенту отвечать в подключении; `null` — ничего. */
export type TelegramBusinessProblem = 'not_linked' | 'no_rights' | 'no_agent' | 'off';

/** Можно ли включить «Сам» в подключении. */
export interface TelegramBusinessAuto {
  /**
   * `switched_off` — выключен в Ketner; `no_agent` — нет агента; `owner_unseen` — Ketner ещё не видел
   * ваших сообщений клиентам; `null` — можно.
   */
  blocked: 'switched_off' | 'no_agent' | 'owner_unseen' | null;
  /** Черновиков в личных чатах, отправленных без правок, и сколько нужно, чтобы не спрашивать. */
  approvedDrafts: number;
  needed: number;
}

export interface TelegramBusinessIgnoredChat {
  /** Id собеседника в Telegram: имён Ketner не хранит, чат открывается ссылкой `tg://user?id=`. */
  chatId: number;
  /** `personal` — проверка решила, что чат личный; `owner` — исключили вы. */
  reason: 'owner' | 'personal' | null;
  ignoredAt: string | null;
  hasConversation: boolean;
}

export interface TelegramBusinessConnectionView {
  /** Отпечаток подключения для адресов; id подключения Telegram сайт не получает. */
  ref: string;
  status: 'pending_link' | 'connected';
  canReply: boolean;
  mode: TelegramBusinessMode;
  agent: { id: string; name: string } | null;
  problem: TelegramBusinessProblem | null;
  auto: TelegramBusinessAuto;
  /**
   * Напоминания замолчавшему клиенту — настройка агента; `available: false` — выключены в Ketner. У
   * старого сервера поля нет.
   */
  followups?: { available: boolean; enabled: boolean };
  connectedAt: string;
  ignoredChats: TelegramBusinessIgnoredChat[];
}

export interface TelegramBusinessCardState {
  available: boolean;
  botUsername: string | null;
  agents: Array<{ id: string; name: string }>;
  connections: TelegramBusinessConnectionView[];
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
    response = await fetch(`${API_BASE}/telegram-business${path}`, {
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

export const telegramBusinessApi = {
  card: () => request<TelegramBusinessCardState>(''),
  /** Агент (`null` — без агента) и режим подключения; `confirm` — предупреждение о «Сам» прочитано. */
  update: (
    ref: string,
    patch: { solutionId?: string | null; mode?: TelegramBusinessMode; confirm?: boolean },
  ) =>
    request<{ ref: string; mode: TelegramBusinessMode; solutionId: string | null }>(
      `/${encodeURIComponent(ref)}`,
      { method: 'PATCH', body: patch },
    ),
  /** «Отвечать в этом чате»: исключение снимается. */
  allowChat: (ref: string, chatId: number) =>
    request<{ ok: true }>(`/${encodeURIComponent(ref)}/ignored/${chatId}`, { method: 'DELETE' }),
  /** «Не отвечать в этом чате» из разговора в кабинете. */
  ignoreConversation: (conversationId: string) =>
    request<{ ok: true }>(`/conversations/${encodeURIComponent(conversationId)}/ignore`, {
      method: 'POST',
      body: {},
    }),
};

/** Ссылка, открывающая чат с собеседником в приложении Telegram. */
export function telegramUserLink(chatId: number): string {
  return `tg://user?id=${chatId}`;
}
