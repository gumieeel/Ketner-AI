/**
 * Канал WhatsApp агента для клиентов (docs/WHATSAPP_CHANNEL.md, разделы 2, 3, 10, 12). Пока — пилот:
 * номер в аккаунте WhatsApp Ketner (тестовый номер приложения Meta), токен — в окружении.
 *
 * Вебхук Meta — один адрес на приложение, `/api/whatsapp/webhook`, без входа:
 * - `GET` — подтверждение адреса (`hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`);
 * - `POST` — сообщения и статусы; подпись `X-Hub-Signature-256` по сырому телу проверяет
 *   whatsapp-channel/runtime.ts.
 * Кабинет — `/api/solutions/:id/channels/whatsapp`: только аккаунтам пилота (whatsapp-channel/switch.ts),
 * остальным 503; отключить уже подключённый канал можно и при выключенном канале.
 *
 * Токен и секреты не попадают ни в ответ, ни в лог.
 */

import { timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { sendError } from '../middleware/errors.js';
import type { BuilderStore } from '../builder/store.js';
import type { WhatsAppChannel, WhatsAppChannelStore } from '../whatsapp-channel/channel-store.js';
import { WhatsAppApiError, getPhoneNumber, subscribeApp } from '../whatsapp-channel/graph-api.js';
import type { WhatsAppChannelRuntime } from '../whatsapp-channel/runtime.js';
import {
  whatsappChannelEnabledFor,
  whatsappChannelEnabledForAnyone,
  whatsappPilotConfig,
  whatsappVerifyToken,
} from '../whatsapp-channel/switch.js';

export interface WhatsAppChannelRouterDeps {
  store: WhatsAppChannelStore;
  solutions: () => Pick<BuilderStore, 'getSolution'> | null;
  runtime: () => WhatsAppChannelRuntime | null;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

/** Карточка канала. `available: false` — канал выключен: карточка даёт только отключить. */
function publicChannel(channel: WhatsAppChannel | undefined, available = true) {
  if (!channel) return { status: 'disconnected' as const, available, channel: null };
  const digits = channel.displayPhone.replace(/\D/g, '');
  return {
    status: channel.status,
    available,
    channel: {
      id: channel.id,
      displayPhone: channel.displayPhone,
      verifiedName: channel.verifiedName,
      link: digits ? `https://wa.me/${digits}` : null,
      status: channel.status,
      lastErrorCode: channel.lastErrorCode,
      lastOkAt: channel.lastOkAt,
      connectedAt: channel.connectedAt,
    },
  };
}

const sameSecret = (given: unknown, expected: string): boolean => {
  if (typeof given !== 'string' || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function createWhatsAppChannelRouter(deps: WhatsAppChannelRouterDeps): Router {
  const router = Router();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const log = deps.log ?? ((message: string) => console.warn(message));
  const base = '/solutions/:solutionId/channels/whatsapp';

  // Подтверждение адреса вебхука в настройках приложения Meta.
  router.get('/whatsapp/webhook', (request: Request, response: Response) => {
    const query = request.query as Record<string, unknown>;
    const challenge = query['hub.challenge'];
    if (
      query['hub.mode'] === 'subscribe' &&
      sameSecret(query['hub.verify_token'], whatsappVerifyToken()) &&
      typeof challenge === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(challenge)
    ) {
      response.type('text/plain').send(challenge);
      return;
    }
    sendError(response, 403, 'forbidden', 'Forbidden');
  });

  router.post('/whatsapp/webhook', async (request: Request, response: Response) => {
    // Канал никому не открыт (нет пилота или переменных окружения) — `200` без действий: иначе Meta
    // повторяла бы неделю.
    const runtime = deps.runtime();
    if (!whatsappChannelEnabledForAnyone() || !runtime) {
      response.json({ ok: true });
      return;
    }
    const result = await runtime.receive(
      (request as Request & { rawBody?: Buffer }).rawBody,
      request.headers['x-hub-signature-256'],
      request.body,
    );
    if (result.status === 401) {
      sendError(response, 401, 'invalid_signature', 'Invalid signature');
      return;
    }
    if (result.status === 500) {
      sendError(response, 500, 'not_accepted', 'Not accepted, retry');
      return;
    }
    response.json({ ok: true });
  });

  router.use(base, requireAuth, (request, response, next) => {
    if (whatsappChannelEnabledFor(request.user?.id)) {
      next();
      return;
    }
    // Канал выключен, а номер ещё подключён: карточку можно открыть и канал отключить.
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
        message: 'Подключение WhatsApp пока недоступно.',
        details: { feature: 'whatsappChannel' },
      },
    });
  });

  const ownBot = async (request: Request, response: Response) => {
    const builder = deps.solutions();
    if (!builder) {
      sendError(response, 503, 'storage_unavailable', 'Хранилище решений недоступно.');
      return null;
    }
    const solution = await builder.getSolution(
      request.user!.id,
      String(request.params.solutionId ?? ''),
    );
    if (!solution) {
      sendError(response, 404, 'solution_not_found', 'Решение не найдено.');
      return null;
    }
    if (solution.type !== 'customer_bot') {
      sendError(
        response,
        409,
        'channel_not_supported',
        'WhatsApp подключается только к агенту для клиентов.',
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
        whatsappChannelEnabledFor(request.user!.id),
      ),
    );
  });

  // Подключение номера пилота: номер у Meta, подписка приложения на аккаунт, запись канала.
  router.post(base, requireAuth, async (request: Request, response: Response) => {
    const own = await ownBot(request, response);
    if (!own) return;
    const config = whatsappPilotConfig();
    if (!config) {
      sendError(response, 503, 'feature_unavailable', 'Подключение WhatsApp пока недоступно.');
      return;
    }
    // Номер пилота — у одного агента: занят другим действующим каналом — отказ.
    const holder = deps.store.holderOf(config.phoneNumberId);
    if (holder && holder.solutionId !== own.solution.id) {
      const holderSolution = await own.builder.getSolution(holder.userId, holder.solutionId);
      if (holderSolution) {
        sendError(
          response,
          409,
          'number_taken',
          'Этот номер WhatsApp уже подключён к другому агенту. Отключите его там.',
        );
        return;
      }
      await deps.store.remove(holder.id);
    }
    let number;
    try {
      number = await getPhoneNumber(config.accessToken, config.phoneNumberId, fetchImpl);
      await subscribeApp(config.accessToken, config.wabaId, fetchImpl);
    } catch (error) {
      const code = error instanceof WhatsAppApiError ? error.code : 'unknown';
      log(`[whatsapp-channel] подключение номера не удалось: ${code}`);
      if (code === 'unauthorized') {
        sendError(
          response,
          502,
          'token_rejected',
          'Meta не приняла ключ доступа WhatsApp. Нужен новый токен в настройках сервера.',
        );
        return;
      }
      sendError(response, 502, 'meta_unavailable', 'Meta не ответила. Попробуйте ещё раз.');
      return;
    }
    const current = deps.store.forSolution(own.solution.id);
    const channel = await deps.store.connectPlatform({
      userId: request.user!.id,
      solutionId: own.solution.id,
      phoneNumberId: config.phoneNumberId,
      wabaId: config.wabaId,
      displayPhone: number.displayPhone,
      verifiedName: number.verifiedName,
    });
    log(`[whatsapp-channel] подключён номер пилота (канал ${channel.id})`);
    response.status(current ? 200 : 201).json(publicChannel(channel));
  });

  // Отключение: вебхуки этого номера дальше игнорируются. Подписка приложения на аккаунт Ketner
  // остаётся (на нём могут быть другие номера); номер и аккаунт Meta Ketner не удаляет.
  router.delete(base, requireAuth, async (request: Request, response: Response) => {
    const own = await ownBot(request, response);
    if (!own) return;
    const available = whatsappChannelEnabledFor(request.user!.id);
    const current = deps.store.forSolution(own.solution.id);
    if (!current || current.status === 'disconnected') {
      response.json(publicChannel(current, available));
      return;
    }
    const channel = await deps.store.disconnect(current.id);
    log(`[whatsapp-channel] отключён канал ${current.id}`);
    response.json(publicChannel(channel, available));
  });

  return router;
}
