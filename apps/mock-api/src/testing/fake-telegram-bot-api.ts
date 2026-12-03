/**
 * Поддельный Bot API для ботов владельцев (канал Telegram): getMe, setWebhook, deleteWebhook,
 * sendMessage. Все запросы записываются; сбои задаются тестом.
 */

export interface FakeBot {
  id: number;
  username: string;
}

export function fakeTelegramBotApi(bots: Record<string, FakeBot>) {
  const calls: Array<{ token: string; method: string; body: Record<string, unknown> }> = [];
  const webhooks = new Map<string, { url: string; secret: string }>();
  const sent: Array<{ token: string; chatId: number; text: string; keyboard: string[] }> = [];
  const state = {
    down: false,
    rejectWebhook: false,
    revoked: new Set<string>(),
    /** Чаты, которые заблокировали бота (403 на sendMessage). */
    blockedChats: new Set<number>(),
    /** Сколько следующих sendMessage ответить 429. */
    rateLimited: 0,
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const match = /\/bot([^/]+)\/(\w+)$/.exec(String(input));
    const token = match?.[1] ?? '';
    const method = match?.[2] ?? '';
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    calls.push({ token, method, body });
    if (state.down) throw new TypeError(`fetch failed for ${String(input)}`);
    const bot = bots[token];
    if (!bot || state.revoked.has(token)) {
      return json(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    }
    switch (method) {
      case 'getMe':
        return json(200, {
          ok: true,
          result: { id: bot.id, is_bot: true, username: bot.username, first_name: 'Shop' },
        });
      case 'setWebhook':
        if (state.rejectWebhook) {
          return json(400, { ok: false, error_code: 400, description: 'bad webhook' });
        }
        webhooks.set(token, { url: String(body.url), secret: String(body.secret_token) });
        return json(200, { ok: true, result: true });
      case 'getWebhookInfo':
        return json(200, { ok: true, result: { url: webhooks.get(token)?.url ?? '' } });
      case 'deleteWebhook':
        webhooks.delete(token);
        return json(200, { ok: true, result: true });
      case 'sendMessage': {
        const chatId = Number(body.chat_id);
        if (state.rateLimited > 0) {
          state.rateLimited -= 1;
          return json(429, {
            ok: false,
            error_code: 429,
            description: 'Too Many Requests',
            parameters: { retry_after: 1 },
          });
        }
        if (state.blockedChats.has(chatId)) {
          return json(403, {
            ok: false,
            error_code: 403,
            description: 'Forbidden: bot was blocked by the user',
          });
        }
        const markup = body.reply_markup as
          { keyboard?: Array<Array<{ text: string }>> } | undefined;
        sent.push({
          token,
          chatId,
          text: String(body.text),
          keyboard: (markup?.keyboard ?? []).map((row) => row[0]!.text),
        });
        return json(200, { ok: true, result: { message_id: sent.length } });
      }
      default:
        return json(404, { ok: false, error_code: 404, description: 'Not Found' });
    }
  }) as typeof fetch;

  return { fetchImpl, calls, webhooks, sent, state };
}
