/**
 * Демо-агенты на лендинге (очередь E, docs/DEMO_AGENTS.md). Без входа:
 *
 *   GET  /api/demo/agents?language=ru|en           каталог: ниша, вымышленное название, приветствие
 *   POST /api/demo/agents/:id/messages             ответ демо-агента `{ language, messages }`
 *
 * Ничего не хранится: история приходит от страницы (до 12 сообщений по 500 символов), ответ —
 * обычный текст. Ответ на первый вопрос разговора сутки лежит в памяти процесса под отпечатком
 * вопроса: тот же вопрос второй раз модель не вызывает. Модель — только бесплатная: запрос идёт в
 * шлюз как гостевой (`isAnonymous`), а гость всегда получает бесплатную модель без запасных платных и
 * без списаний (ai/gateway.ts, шаг 3).
 * Лимиты: с одного адреса — 15 сообщений за 10 минут и 60 за сутки; на весь сервис —
 * `DEMO_DAILY_LIMIT` в сутки (UTC). Выключатель — `DEMO_AGENTS_ENABLED=false`.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AIGateway } from '../ai/gateway.js';
import { parseBotReply } from '../builder/bot-prompt.js';
import { demoAgent, demoCatalog, demoInstructions, isDemoId } from '../builder/demo-agents.js';
import { config } from '../config.js';
import { sendError } from '../middleware/errors.js';
import { clientIp, RateLimiter } from '../middleware/rate-limit.js';
import type { Language } from '../types.js';

export const DEMO_LIMITS = {
  messages: 12,
  chars: 500,
  perAddress10Min: 15,
  perAddressDay: 60,
  replyTokens: 400,
  timeoutMs: 30_000,
  cachedReplies: 500,
} as const;

const TEN_MINUTES = 10 * 60_000;
const DAY = 24 * 60 * 60_000;

export const demoMessagesSchema = z.strictObject({
  language: z.enum(['ru', 'en']),
  messages: z
    .array(
      z.strictObject({
        role: z.enum(['user', 'assistant']),
        content: z.string().trim().min(1).max(DEMO_LIMITS.chars),
      }),
    )
    .min(1)
    .max(DEMO_LIMITS.messages)
    .refine((list) => list.at(-1)?.role === 'user', 'последнее сообщение — от посетителя'),
});

export interface DemoRouterDeps {
  gateway?: Pick<AIGateway, 'stream'>;
  enabled?: boolean;
  dailyLimit?: number;
  now?: () => number;
}

const BUSY: Record<Language, string> = {
  ru: 'Демо сейчас занято. Попробуйте через минуту.',
  en: 'The demo is busy right now. Please try again in a minute.',
};

function languageOf(value: unknown): Language {
  return value === 'en' ? 'en' : 'ru';
}

export function createDemoRouter(deps: DemoRouterDeps = {}): Router {
  const router = Router();
  const enabled = deps.enabled ?? config.demoAgentsEnabled;
  const now = deps.now ?? Date.now;
  const dailyLimit = deps.dailyLimit ?? config.demoDailyLimit;
  const perAddress = new RateLimiter(TEN_MINUTES, DEMO_LIMITS.perAddress10Min, now);
  const perAddressDay = new RateLimiter(DAY, DEMO_LIMITS.perAddressDay, now);
  // Счётчик сервиса за сутки UTC: в памяти процесса (после перезапуска — с нуля; это потолок
  // нагрузки на бесплатную модель, а не учёт денег).
  let day = '';
  let used = 0;
  // Гостевой id для шлюза — от адреса через HMAC с солью процесса: учёт и лимиты шлюза видят
  // одного «гостя» на адрес, но сам адрес нигде не записывается.
  const salt = randomBytes(16);
  const guestId = (ip: string) =>
    `guest_demo_${createHmac('sha256', salt).update(ip).digest('hex').slice(0, 24)}`;

  // Ответы на первый вопрос: ключ — отпечаток, сам вопрос не хранится.
  const replies = new Map<string, { at: number; reply: string; offerContact: boolean }>();
  const replyKey = (id: string, language: Language, content: string) =>
    createHash('sha256')
      .update(
        `${id}\n${language}\n${content
          .toLowerCase()
          .replace(/\s+/g, ' ')
          .replace(/[\s.?!…]+$/, '')}`,
      )
      .digest('hex');

  router.use((_request, response, next) => {
    if (!enabled || !deps.gateway) {
      sendError(response, 503, 'demo_unavailable', 'Демо сейчас выключено.');
      return;
    }
    response.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/agents', (request: Request, response: Response) => {
    response.json({ agents: demoCatalog(languageOf(request.query.language)) });
  });

  router.post('/agents/:id/messages', async (request: Request, response: Response) => {
    const id = request.params.id;
    if (!isDemoId(id)) {
      sendError(response, 404, 'not_found', 'Такого демо-агента нет.');
      return;
    }
    const parsed = demoMessagesSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(response, 400, 'invalid_request', 'Проверьте сообщение: до 500 символов.');
      return;
    }
    const { language, messages } = parsed.data;
    const ip = clientIp(request);
    if (perAddress.isLimited(ip) || perAddressDay.isLimited(ip)) {
      sendError(response, 429, 'rate_limited', 'Слишком много сообщений. Попробуйте позже.');
      return;
    }
    const key = messages.length === 1 ? replyKey(id, language, messages[0]!.content) : null;
    const known = key ? replies.get(key) : undefined;
    if (known && now() - known.at < DAY) {
      perAddress.record(ip);
      perAddressDay.record(ip);
      response.json({ reply: known.reply, offerContact: known.offerContact });
      return;
    }
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      used = 0;
    }
    if (used >= dailyLimit) {
      sendError(response, 429, 'demo_daily_limit', BUSY[language]);
      return;
    }
    perAddress.record(ip);
    perAddressDay.record(ip);
    used += 1;

    const agent = demoAgent(id, language);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEMO_LIMITS.timeoutMs);
    let text = '';
    let failed = false;
    try {
      await deps.gateway!.stream(
        {
          userId: guestId(ip),
          userPlan: 'free',
          isAnonymous: true,
          conversationId: `demo_${id}`,
          modelId: 'auto',
          messages,
          language,
          stream: true,
          signal: controller.signal,
          assistant: {
            id: `demo-${id}`,
            instructions: demoInstructions(agent),
            maxOutputTokens: DEMO_LIMITS.replyTokens,
            maxChargeUsd: 0,
            replaceSystemPrompt: true,
          },
        },
        {
          onDelta: (delta) => {
            text += delta;
          },
          onDone: () => {},
          onError: () => {
            failed = true;
          },
        },
        () => controller.signal.aborted,
      );
    } catch (error) {
      console.error('[demo] ответ не получен:', (error as Error).name);
      failed = true;
    } finally {
      clearTimeout(timer);
    }
    const reply = parseBotReply(text);
    if (failed || controller.signal.aborted || !reply.text) {
      sendError(response, 502, 'demo_busy', BUSY[language]);
      return;
    }
    const answer = { reply: reply.text, offerContact: reply.offerContact };
    if (key) {
      replies.delete(key);
      replies.set(key, { at: now(), ...answer });
      if (replies.size > DEMO_LIMITS.cachedReplies) replies.delete(replies.keys().next().value!);
    }
    response.json(answer);
  });

  return router;
}
