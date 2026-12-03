/**
 * Bot API Telegram для бота владельца (docs/TELEGRAM_CHANNEL.md). Токен — только в адресе запроса:
 * ни в ошибки, ни в логи он не попадает. Ошибка — только код (`unauthorized`, `network`,
 * `http_<статус>`), без текста ответа Telegram и без исходной ошибки fetch (в ней мог быть адрес).
 */

/** Форма токена из BotFather: `<id бота>:<секрет>`. Проверка до любого запроса. */
export const BOT_TOKEN_FORMAT = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;

export class TelegramBotApiError extends Error {
  constructor(
    /**
     * `unauthorized` (401: токен неверный или отозван), `forbidden` (403: клиент заблокировал бота
     * или удалил аккаунт), `too_many_requests` (429), `network` (исход неизвестен), `bad_response`,
     * `http_<статус>`.
     */
    readonly code: string,
    /** 429: через сколько секунд Telegram разрешает повтор. */
    readonly retryAfter: number | null = null,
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
  if (response.status === 403) throw new TelegramBotApiError('forbidden');
  if (response.status === 429) {
    const body = (await response.json().catch(() => null)) as {
      parameters?: { retry_after?: unknown };
    } | null;
    const retryAfter = body?.parameters?.retry_after;
    throw new TelegramBotApiError(
      'too_many_requests',
      typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter : null,
    );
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

/**
 * Вебхук бота владельца (docs/TELEGRAM_CHANNEL.md, раздел 3): только личные сообщения, свой секрет,
 * до 10 одновременных запросов; накопившиеся обновления сбрасываются.
 */
export async function setBotWebhook(
  token: string,
  input: { url: string; secretToken: string },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await call<boolean>(
    token,
    'setWebhook',
    {
      url: input.url,
      secret_token: input.secretToken,
      allowed_updates: ['message'],
      max_connections: 10,
      drop_pending_updates: true,
    },
    fetchImpl,
  );
}

/** Снять вебхук бота владельца (отключение, удаление аккаунта). */
export async function deleteBotWebhook(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await call<boolean>(token, 'deleteWebhook', { drop_pending_updates: true }, fetchImpl);
}

/** Кнопка под полем ввода: текст или «поделиться номером» (`request_contact`). */
export type KeyboardButton = string | { text: string; requestContact: true };
/** Кнопки под полем ввода (частые вопросы, диалог заявки); `null` — без клавиатуры. */
export type ReplyKeyboard = KeyboardButton[] | null;

/**
 * Сообщение клиенту от имени бота владельца. Обычный текст: `parse_mode` не задаётся, экранировать
 * нечего (docs/TELEGRAM_CHANNEL.md, раздел 3).
 */
export async function sendBotMessage(
  token: string,
  input: { chatId: number; text: string; keyboard?: ReplyKeyboard },
  fetchImpl: typeof fetch = fetch,
): Promise<{ messageId: number | null }> {
  const keyboard = (input.keyboard ?? []).filter(Boolean).slice(0, 6);
  const result = await call<{ message_id?: unknown }>(
    token,
    'sendMessage',
    {
      chat_id: input.chatId,
      text: input.text.slice(0, 4096),
      ...(keyboard.length > 0
        ? {
            reply_markup: {
              keyboard: keyboard.map((button) =>
                typeof button === 'string'
                  ? [{ text: button.slice(0, 64) }]
                  : [{ text: button.text.slice(0, 64), request_contact: true }],
              ),
              resize_keyboard: true,
            },
          }
        : {}),
    },
    fetchImpl,
  );
  return { messageId: typeof result.message_id === 'number' ? result.message_id : null };
}

/** Куда сейчас смотрит вебхук бота (суточная проверка, раздел 8). Пустая строка — вебхука нет. */
export async function getBotWebhookInfo(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ url: string }> {
  const result = await call<{ url?: unknown }>(token, 'getWebhookInfo', {}, fetchImpl);
  return { url: typeof result.url === 'string' ? result.url : '' };
}
