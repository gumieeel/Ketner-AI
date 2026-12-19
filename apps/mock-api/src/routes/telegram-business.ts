/**
 * Карточка «Мой Telegram» (docs/PRODUCT_V2.md, 1.3, шаг 1c-3): подключения Telegram Business
 * владельца, агент и режим каждого, исключённые чаты. Только при `TELEGRAM_BUSINESS_ENABLED`, только
 * вошедшему владельцу: подключения ищутся по `user_id`, агент — через `getSolution(userId, …)`.
 *
 * Id подключения Telegram (`business_connection_id`) наружу не отдаётся: в адресах и ответах —
 * короткий отпечаток `ref`, сервер находит подключение среди подключений этого владельца.
 *
 *   GET    /api/telegram-business                              — карточка
 *   PATCH  /api/telegram-business/:ref                         — агент (`solutionId`) и режим (`mode`)
 *   DELETE /api/telegram-business/:ref/ignored/:chatId         — «отвечать в этом чате»
 *   POST   /api/telegram-business/conversations/:id/ignore     — «не отвечать в этом чате»
 */

import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { BuilderStore } from '../builder/store.js';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import type { TelegramBusinessChatStore } from '../telegram/business-chat-store.js';
import type { BusinessReplies } from '../telegram/business-replies.js';
import type { BusinessConnection, BusinessConnectionStore } from '../telegram/business-store.js';

/** Сколько исключённых чатов показывает карточка на подключение. */
export const IGNORED_CHATS_SHOWN = 50;

export interface TelegramBusinessRouterDeps {
  enabled: () => boolean;
  connections: () => BusinessConnectionStore | null;
  chats: () => TelegramBusinessChatStore | null;
  solutions: () => Pick<BuilderStore, 'getSolution' | 'listSolutions'> | null;
  replies: () => BusinessReplies | null;
  botUsername: () => string | null;
}

/** Отпечаток подключения для адресов и ответов. */
export function connectionRef(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 12);
}

/** Что мешает агенту отвечать в этом подключении (карточка объясняет словами). */
function problemOf(connection: BusinessConnection): string | null {
  if (connection.status === 'pending_link') return 'not_linked';
  if (!connection.canReply) return 'no_rights';
  if (!connection.solutionId) return 'no_agent';
  if (connection.mode === 'off') return 'off';
  return null;
}

export function createTelegramBusinessRouter(deps: TelegramBusinessRouterDeps): Router {
  const router = Router();
  const base = '/telegram-business';

  router.use(base, requireAuth, (_request, response, next) => {
    if (deps.enabled()) {
      next();
      return;
    }
    response.status(503).json({
      error: {
        code: 'feature_unavailable',
        message: 'Подключение личного Telegram пока недоступно.',
        details: { feature: 'telegramBusiness' },
      },
    });
  });

  const storesOr503 = (response: Response) => {
    const connections = deps.connections();
    const chats = deps.chats();
    const solutions = deps.solutions();
    if (!connections || !chats || !solutions) {
      sendError(response, 503, 'storage_unavailable', 'Хранилище недоступно.');
      return null;
    }
    return { connections, chats, solutions };
  };

  /** Подключение владельца по отпечатку. */
  const ownConnection = async (
    request: Request,
    response: Response,
    connections: BusinessConnectionStore,
  ) => {
    const ref = String(request.params.ref ?? '');
    const found = (await connections.activeForUser(request.user!.id)).find(
      (item) => connectionRef(item.id) === ref,
    );
    if (!found) {
      sendError(response, 404, 'connection_not_found', 'Подключение не найдено.');
      return null;
    }
    return found;
  };

  router.get(base, async (request: Request, response: Response) => {
    const stores = storesOr503(response);
    if (!stores) return;
    const userId = request.user!.id;
    const agents = (await stores.solutions.listSolutions(userId))
      .filter((solution) => solution.type === 'customer_bot')
      .map((solution) => ({ id: solution.id, name: solution.name }));
    const names = new Map(agents.map((agent) => [agent.id, agent.name]));
    const connections = await stores.connections.activeForUser(userId);
    response.json({
      available: true,
      botUsername: deps.botUsername(),
      agents,
      connections: await Promise.all(
        connections.map(async (connection) => ({
          ref: connectionRef(connection.id),
          status: connection.status,
          canReply: connection.canReply,
          mode: connection.mode,
          agent:
            connection.solutionId && names.has(connection.solutionId)
              ? { id: connection.solutionId, name: names.get(connection.solutionId)! }
              : null,
          problem: problemOf(connection),
          connectedAt: connection.connectedAt,
          // Имён клиентов Ketner не хранит: чат открывается в Telegram по ссылке на собеседника.
          ignoredChats: (await stores.chats.listIgnored(connection.id, IGNORED_CHATS_SHOWN)).map(
            (chat) => ({
              chatId: chat.chatId,
              reason: chat.ignoreReason,
              ignoredAt: chat.ignoredAt,
              hasConversation: chat.conversationId !== null,
            }),
          ),
        })),
      ),
    });
  });

  router.patch(`${base}/:ref`, async (request: Request, response: Response) => {
    const stores = storesOr503(response);
    if (!stores) return;
    const userId = request.user!.id;
    const body = (request.body ?? {}) as { solutionId?: unknown; mode?: unknown };
    if (body.mode !== undefined && body.mode !== 'off' && body.mode !== 'draft') {
      // «Сам» (`auto`) — шаг 1d.
      sendError(response, 400, 'invalid_mode', 'Режим может быть «Черновик» или «Выкл.».');
      return;
    }
    if (
      body.solutionId !== undefined &&
      body.solutionId !== null &&
      typeof body.solutionId !== 'string'
    ) {
      sendError(response, 400, 'invalid_solution', 'Неверный агент.');
      return;
    }
    if (body.mode === undefined && body.solutionId === undefined) {
      sendError(response, 400, 'nothing_to_change', 'Нечего менять.');
      return;
    }
    const connection = await ownConnection(request, response, stores.connections);
    if (!connection) return;
    if (connection.status !== 'connected') {
      sendError(response, 409, 'not_linked', 'Сначала привяжите этот Telegram к аккаунту Ketner.');
      return;
    }
    if (typeof body.solutionId === 'string') {
      const solution = await stores.solutions.getSolution(userId, body.solutionId);
      if (!solution || solution.type !== 'customer_bot') {
        sendError(response, 404, 'solution_not_found', 'Агент не найден.');
        return;
      }
    }
    let next: BusinessConnection | null = connection;
    if (body.solutionId !== undefined) {
      next = await stores.connections.setSolution(
        userId,
        connection.id,
        body.solutionId as string | null,
      );
    }
    if (next && body.mode !== undefined) {
      next = await stores.connections.setMode(userId, connection.id, body.mode);
    }
    if (!next) {
      sendError(response, 409, 'not_linked', 'Подключение изменилось, обновите страницу.');
      return;
    }
    response.json({ ref: connectionRef(next.id), mode: next.mode, solutionId: next.solutionId });
  });

  router.delete(`${base}/:ref/ignored/:chatId`, async (request: Request, response: Response) => {
    const stores = storesOr503(response);
    if (!stores) return;
    const chatId = Number(request.params.chatId);
    if (!Number.isSafeInteger(chatId) || chatId <= 0) {
      sendError(response, 400, 'invalid_chat', 'Неверный чат.');
      return;
    }
    const connection = await ownConnection(request, response, stores.connections);
    if (!connection) return;
    const replies = deps.replies();
    if (!replies || !(await replies.allowChat(request.user!.id, connection.id, chatId))) {
      sendError(response, 404, 'chat_not_found', 'Чат не найден среди исключённых.');
      return;
    }
    response.json({ ok: true });
  });

  router.post(
    `${base}/conversations/:conversationId/ignore`,
    async (request: Request, response: Response) => {
      const replies = deps.replies();
      if (!replies) {
        sendError(response, 503, 'storage_unavailable', 'Хранилище недоступно.');
        return;
      }
      const conversationId = String(request.params.conversationId ?? '');
      if (!(await replies.ignoreConversation(request.user!.id, conversationId))) {
        sendError(response, 404, 'chat_not_found', 'Это не чат из вашего Telegram.');
        return;
      }
      response.json({ ok: true });
    },
  );

  return router;
}
