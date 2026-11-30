/**
 * Bot API Telegram для бота владельца (docs/TELEGRAM_CHANNEL.md). Токен — только в адресе запроса:
 * ни в ошибки, ни в логи он не попадает. Ошибка — только код (`unauthorized`, `network`,
 * `http_<статус>`), без текста ответа Telegram и без исходной ошибки fetch (в ней мог быть адрес).
 */

/** Форма токена из BotFather: `<id бота>:<секрет>`. Проверка до любого запроса. */
export const BOT_TOKEN_FORMAT = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;

export class TelegramBotApiError extends Error {
  constructor(
    /** `unauthorized` (401: токен неверный или отозван), `network`, `bad_response`, `http_<статус>`. */
    readonly code: string,
  ) {
    super(`Telegram Bot API: ${code}`);
    this.name = 'TelegramBotApiError';
  }
}

export interface TelegramBotIdentity {
  id: number;
  username: string;
  firstName: string;
}

const TIMEOUT_MS = 10_000;

async function call<T>(
  token: string,
  method: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new TelegramBotApiError('network');
  }
  if (response.status === 401 || response.status === 404) {
    // 404 — так Telegram отвечает на токен несуществующего бота.
    throw new TelegramBotApiError('unauthorized');
  }
  if (!response.ok) throw new TelegramBotApiError(`http_${response.status}`);
  let data: { ok?: boolean; result?: T };
  try {
    data = (await response.json()) as { ok?: boolean; result?: T };
  } catch {
    throw new TelegramBotApiError('bad_response');
  }
  if (!data.ok || data.result === undefined) throw new TelegramBotApiError('bad_response');
  return data.result;
}

/** `getMe`: какой это бот. Не бот или без адреса — `bad_response`. */
export async function getBotIdentity(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TelegramBotIdentity> {
  const result = await call<{
    id?: unknown;
    is_bot?: unknown;
    username?: unknown;
    first_name?: unknown;
  }>(token, 'getMe', {}, fetchImpl);
  if (
    result.is_bot !== true ||
    typeof result.id !== 'number' ||
    !Number.isSafeInteger(result.id) ||
    result.id <= 0 ||
    typeof result.username !== 'string' ||
    !/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(result.username)
  ) {
    throw new TelegramBotApiError('bad_response');
  }
  return {
    id: result.id,
    username: result.username,
    firstName: typeof result.first_name === 'string' ? result.first_name.slice(0, 64) : '',
  };
}
