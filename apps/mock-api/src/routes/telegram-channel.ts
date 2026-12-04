/**
 * Бот Telegram владельца как канал агента для клиентов (docs/TELEGRAM_CHANNEL.md, разделы 1–3, 8).
 * Открыто для аккаунтов пилота (`telegram-channel/switch.ts`) или всем по переключателю; для остальных
 * адреса кабинета отвечают 503, вебхук их ботов — 404.
 *
 * Подключение: `getMe`, хранение, `setWebhook` со своим секретом (не принял — подключение отменяется).
 * Отключение: `deleteWebhook` — только у подключённого канала (у сломанного вебхук может быть чужим).
 * Вебхук: `POST /api/telegram/channel/<channelId>` — приём в telegram-channel/runtime.ts.
 *
 * Токен не попадает ни в ответ, ни в лог: в логе — только id бота, канала и код ошибки.
 */

import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import type { BuilderStore } from '../builder/store.js';
import {
  BOT_TOKEN_FORMAT,
  TelegramBotApiError,
  deleteBotWebhook,
  getBotIdentity,
  setBotWebhook,
} from '../telegram-channel/bot-api.js';
import type { TelegramChannelRuntime } from '../telegram-channel/runtime.js';
import { siteUrl } from '../seo/pages.js';
import type { TelegramChannel, TelegramChannelStore } from '../telegram-channel/channel-store.js';
import {
  telegramChannelEnabledFor,
  telegramChannelEnabledForAnyone,
} from '../telegram-channel/switch.js';

export interface TelegramChannelRouterDeps {
  store: TelegramChannelStore;
  /** Решения владельца (нет базы — `null`: подключать не к чему). */
  solutions: () => Pick<BuilderStore, 'getSolution'> | null;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  /** Приём сообщений (нет — вебхук отвечает 503, Telegram повторит). */
  runtime?: () => TelegramChannelRuntime | null;
  /** Адрес сайта для вебхука; по умолчанию — siteUrl(). */
  webhookBase?: () => string;
}

/** Адрес вебхука канала: тот же сервер, что и сайт (`/api/...`). */
export function channelWebhookUrl(base: string, channelId: string): string {
  return `${base.replace(/\/+$/, '')}/api/telegram/channel/${channelId}`;
}

/** Карточка канала: без токена и секрета. */
/**
 * Карточка канала. `available: false` — канал в Ketner выключен: карточка показывает только
 * отключение (раздел 13), бот клиентам не отвечает.
 */
function publicChannel(channel: TelegramChannel | undefined, available = true) {
  if (!channel) return { status: 'disconnected' as const, available, channel: null };
  return {
    status: channel.status,
    available,
    channel: {
      id: channel.id,
      username: channel.username,
      link: `https://t.me/${channel.username}`,
      status: channel.status,
      lastErrorCode: channel.lastErrorCode,
      lastOkAt: channel.lastOkAt,
      connectedAt: channel.connectedAt,
    },
  };
}

export function createTelegramChannelRouter(deps: TelegramChannelRouterDeps): Router {
  const router = Router();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const log = deps.log ?? ((message: string) => console.warn(message));
  const base = '/solutions/:solutionId/channels/telegram';
  const webhookBase = deps.webhookBase ?? siteUrl;

  // Вебхук Telegram: без входа, доступ — по секрету канала (заголовок secret_token).
  router.post('/telegram/channel/:channelId', async (request: Request, response: Response) => {
    // Канал открыт владельцу бота (пилот или для всех); иначе — как будто адреса нет.
    const channel = deps.store.get(String(request.params.channelId ?? ''));
    if (
      !telegramChannelEnabledForAnyone() ||
      (channel && !telegramChannelEnabledFor(channel.userId))
    ) {
      sendError(response, 404, 'not_found', 'Not found');
      return;
    }
    const runtime = deps.runtime?.() ?? null;
    if (!runtime) {
      sendError(response, 503, 'unavailable', 'Unavailable');
      return;
    }
    const result = await runtime.receive(
      String(request.params.channelId ?? ''),
      request.headers['x-telegram-bot-api-secret-token'],
      request.body,
    );
    if (result.status === 401) {
      sendError(response, 401, 'invalid_webhook_secret', 'Invalid webhook secret');
      return;
    }
    if (result.status === 500) {
      sendError(response, 500, 'not_accepted', 'Not accepted, retry');
      return;
    }
    response.json({ ok: true });
  });

  router.use(base, requireAuth, (request, response, next) => {
    if (telegramChannelEnabledFor(request.user?.id)) {
      next();
      return;
    }
    // Канал выключен (для всех или для этого аккаунта), а бот владельца ещё подключён: карточку можно
    // открыть и бота отключить — снять вебхук и стереть токен (docs/TELEGRAM_CHANNEL.md, раздел 13).
    // Подключить, вернуть вебхук и проверить — нельзя. Владелец решения проверяется в обработчике.
    if ((request.method === 'GET' || request.method === 'DELETE') && request.path === '/') {
      const channel = deps.store.forSolution(String(request.params.solutionId ?? ''));
      if (channel && channel.status !== 'disconnected' && channel.userId === request.user?.id) {
        next();
        return;
      }
    }
    response.status(503).json({
      error: {
        code: 'feature_unavailable',
        message: 'Подключение Telegram-бота пока недоступно.',
        details: { feature: 'telegramChannel' },
      },
    });
  });

  /** Решение владельца, к которому подключается канал: только агент для клиентов. */
  const ownBot = async (request: Request, response: Response) => {
    const builder = deps.solutions();
    if (!builder) {
      sendError(response, 503, 'storage_unavailable', 'Хранилище решений недоступно.');
      return null;
    }
    const solutionId = String(request.params.solutionId ?? '');
    const solution = await builder.getSolution(request.user!.id, solutionId);
    if (!solution) {
      sendError(response, 404, 'solution_not_found', 'Решение не найдено.');
      return null;
    }
    if (solution.type !== 'customer_bot') {
      sendError(
        response,
        409,
        'channel_not_supported',
        'Telegram подключается только к агенту для клиентов.',
      );
      return null;
    }
    return { builder, solution };
  };

  router.get(base, requireAuth, async (request: Request, response: Response) => {
    const own = await ownBot(request, response);
    if (!own) return;
    response.json(
      publicChannel(
        deps.store.forSolution(own.solution.id),
        telegramChannelEnabledFor(request.user!.id),
      ),
    );
  });

  router.post(base, requireAuth, async (request: Request, response: Response) => {
    const own = await ownBot(request, response);
    if (!own) return;
    const userId = request.user!.id;
    const body = (request.body ?? {}) as { token?: unknown };
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!BOT_TOKEN_FORMAT.test(token)) {
      sendError(
        response,
        400,
        'invalid_token',
        'Это не похоже на токен бота. Скопируйте его из @BotFather целиком: 123456789:AA…',
      );
      return;
    }

    let identity;
    try {
      identity = await getBotIdentity(token, fetchImpl);
    } catch (error) {
      const code = error instanceof TelegramBotApiError ? error.code : 'unknown';
      if (code === 'unauthorized') {
        sendError(
          response,
          400,
          'token_rejected',
          'Telegram не принял токен: он неверный или его сменили в @BotFather.',
        );
        return;
      }
      log(`[telegram-channel] getMe не удался при подключении: ${code}`);
      sendError(response, 502, 'telegram_unavailable', 'Telegram не ответил. Попробуйте ещё раз.');
      return;
    }

    // Один бот — одно решение: бота держит другой подключённый или сломанный канал — отказ.
    const holder = deps.store.holderOf(identity.id);
    if (holder && holder.solutionId !== own.solution.id) {
      const holderSolution = await own.builder.getSolution(holder.userId, holder.solutionId);
      if (holderSolution) {
        sendError(
          response,
          409,
          'bot_taken',
          `Бот @${identity.username} уже подключён к другому агенту. Отключите его там или создайте нового бота в @BotFather.`,
        );
        return;
      }
      // Решение удалено (в базе канал ушёл каскадом), а в памяти остался след — убираем его.
      await deps.store.remove(holder.id);
    }
    // У этого решения уже работает другой бот — сначала отключить его.
    const current = deps.store.forSolution(own.solution.id);
    if (current && current.status !== 'disconnected' && current.telegramBotId !== identity.id) {
      sendError(
        response,
        409,
        'channel_exists',
        `К агенту уже подключён бот @${current.username}. Сначала отключите его.`,
      );
      return;
    }

    const { channel, webhookSecret } = await deps.store.connect({
      userId,
      solutionId: own.solution.id,
      telegramBotId: identity.id,
      username: identity.username,
      token,
    });
    // Вебхук со своим секретом; Telegram не принял — подключение отменяется (токен стирается).
    try {
      await setBotWebhook(
        token,
        { url: channelWebhookUrl(webhookBase(), channel.id), secretToken: webhookSecret },
        fetchImpl,
      );
    } catch (error) {
      const code = error instanceof TelegramBotApiError ? error.code : 'unknown';
      await deps.store.disconnect(channel.id);
      log(`[telegram-channel] setWebhook не удался для бота ${identity.id}: ${code}`);
      sendError(
        response,
        502,
        'webhook_failed',
        'Telegram не принял подключение бота. Попробуйте ещё раз.',
      );
      return;
    }
    log(`[telegram-channel] подключён бот ${identity.id} (канал ${channel.id})`);
    response.status(current ? 200 : 201).json(publicChannel(channel));
  });

  // «Подключить снова» сломанного канала (раздел 9): тот же токен, новый секрет, вебхук на Ketner.
  // Нужен, когда вебхук заняли или сняли; токен, который Telegram не принимает, — 400.
  router.post(`${base}/webhook`, requireAuth, async (request: Request, response: Response) => {
    const own = await ownBot(request, response);
    if (!own) return;
    const current = deps.store.forSolution(own.solution.id);
    if (!current || current.status !== 'token_invalid') {
      sendError(response, 409, 'nothing_to_reconnect', 'Бот подключён и работает.');
      return;
    }
    const token = deps.store.tokenOf(current.id);
    if (!token) {
      sendError(response, 409, 'token_missing', 'Введите токен бота заново.');
      return;
    }
    const { channel, webhookSecret } = await deps.store.connect({
      userId: request.user!.id,
      solutionId: own.solution.id,
      telegramBotId: current.telegramBotId,
      username: current.username,
      token,
    });
    try {
      await setBotWebhook(
        token,
        { url: channelWebhookUrl(webhookBase(), channel.id), secretToken: webhookSecret },
        fetchImpl,
      );
    } catch (error) {
      const code = error instanceof TelegramBotApiError ? error.code : 'unknown';
      await deps.store.markTokenInvalid(
        channel.id,
        code === 'unauthorized' ? 'unauthorized' : (current.lastErrorCode ?? 'webhook_failed'),
      );
      log(
        `[telegram-channel] повторный setWebhook не удался для бота ${current.telegramBotId}: ${code}`,
      );
      if (code === 'unauthorized') {
        sendError(
          response,
          400,
          'token_rejected',
          'Telegram не принял токен: он неверный или его сменили в @BotFather. Введите новый токен.',
        );
        return;
      }
      sendError(
        response,
        502,
        'webhook_failed',
        'Telegram не принял подключение. Попробуйте ещё раз.',
      );
      return;
    }
    log(`[telegram-channel] вебхук возвращён: бот ${current.telegramBotId} (канал ${channel.id})`);
    response.json(publicChannel(channel));
  });

  router.delete(base, requireAuth, async (request: Request, response: Response) => {
    const own = await ownBot(request, response);
    if (!own) return;
    const available = telegramChannelEnabledFor(request.user!.id);
    const current = deps.store.forSolution(own.solution.id);
    if (!current || current.status === 'disconnected') {
      response.json(publicChannel(current, available));
      return;
    }
    // Вебхук снимается только у подключённого канала: у сломанного (`webhook_taken`) он чужой.
    const token = current.status === 'connected' ? deps.store.tokenOf(current.id) : undefined;
    if (token) {
      await deleteBotWebhook(token, fetchImpl).catch((error: unknown) => {
        const code = error instanceof TelegramBotApiError ? error.code : 'unknown';
        log(
          `[telegram-channel] deleteWebhook не удался для бота ${current.telegramBotId}: ${code}`,
        );
      });
    }
    const channel = await deps.store.disconnect(current.id);
    log(
      `[telegram-channel] отключён бот ${current.telegramBotId} (канал ${current.id})${available ? '' : ' — канал в Ketner выключен'}`,
    );
    response.json(publicChannel(channel, available));
  });

  return router;
}
