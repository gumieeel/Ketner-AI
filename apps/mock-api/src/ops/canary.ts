/**
 * Канарейка в продакшене (docs/OPS_CANARY.md, очередь B): скрытый бот Ketner, которому раз в 30
 * минут синтетический посетитель задаёт два одинаковых вопроса через настоящий публичный адрес
 * бота. Неверный, пустой или ошибочный ответ, служебные метки (`<think>`, `[[`) — сигнал монитора
 * оповещений (ops/monitor.ts).
 *
 * Знания бота-канарейки задаёт владелец (CANARY_KNOWLEDGE ниже — вымышленная компания, данных
 * клиентов нет). Ответы проверяются по числам, которых модель не угадает без знаний.
 */

import { VISITOR_ID } from '../builder/schemas.js';
import { config } from '../config.js';

/** Текст для раздела «Знания» бота-канарейки — владелец вставляет его один раз. */
export const CANARY_KNOWLEDGE = [
  'Служебный бот Ketner для проверки сервиса. Компания вымышленная.',
  'Услуга «Проверка канарейки» стоит 4 321 тенге.',
  'Работаем каждый день с 08:15 до 19:45.',
].join('\n');

export interface CanaryQuestion {
  question: string;
  /** Что должно быть в ответе (числа пишутся по-разному: «4 321», «4321», «4,321»). */
  expect: RegExp;
  label: string;
}

export const CANARY_QUESTIONS: readonly CanaryQuestion[] = [
  {
    question: 'Сколько стоит проверка канарейки?',
    expect: /4[\s\u00a0,.]?321/,
    label: 'цена',
  },
  {
    question: 'Во сколько вы открываетесь утром?',
    expect: /0?8[:.]15/,
    label: 'часы',
  },
];

export type CanaryProblem =
  | 'http' // ответ сервера не 200
  | 'error' // бот ответил «Не получилось ответить» (status: error)
  | 'empty' // пустой ответ
  | 'held' // ответа нет: разговор у владельца или черновик
  | 'markers' // служебные метки в тексте клиенту
  | 'wrong' // нет ожидаемого числа
  | 'unreachable'; // запрос не дошёл

export type CanaryResult =
  | { ok: true; ms: number; conversationId?: string }
  | { ok: false; problem: CanaryProblem; question: string; detail: string };

/** Служебные метки, которые клиент видеть не должен: рассуждения модели и метки ответа. */
const MARKERS = /<\/?think\b|\[\[/i;

interface BotReplyBody {
  conversationId?: string;
  message?: { content?: string; status?: string } | null;
  humanReplying?: boolean;
  awaitingReview?: boolean;
  error?: { code?: string };
}

export interface CanaryDeps {
  /** Адрес сервера: сам себе, `http://127.0.0.1:<порт>`. */
  baseUrl: string;
  slug: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Разговор прошлого удачного прогона этого дня: продолжить его, а не начинать новый. */
  conversationId?: string;
}

/**
 * Посетитель канарейки — один на сутки (UTC): `v_canary20261216`. Вместе с разговором прошлого
 * прогона это один разговор в «Диалогах» бота-канарейки за день, а не 48.
 */
export function canaryVisitorId(now: number): string {
  const id = `v_canary${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}`;
  return VISITOR_ID.test(id) ? id : `v_canary${'0'.repeat(12)}`;
}

/** Бот-канарейка (CANARY_BOT_SLUG): не попадает в недельную сводку и не проверяется сам. */
export function isCanaryBot(
  bot: { slug?: string | undefined } | null | undefined,
  slug: string | undefined = config.canaryBotSlug,
): boolean {
  const canary = slug?.trim().toLowerCase();
  return Boolean(canary) && bot?.slug === canary;
}

/** Один прогон: два вопроса в одном разговоре; первая же проблема — итог. */
export async function runCanary(deps: CanaryDeps): Promise<CanaryResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const started = now();
  const visitorId = canaryVisitorId(started);
  const url = `${deps.baseUrl.replace(/\/$/, '')}/api/b/${encodeURIComponent(deps.slug)}/messages`;
  let conversationId: string | undefined = deps.conversationId;
  for (const item of CANARY_QUESTIONS) {
    const fail = (problem: CanaryProblem, detail: string): CanaryResult => ({
      ok: false,
      problem,
      question: item.label,
      detail,
    });
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          visitorId,
          content: item.question,
          ...(conversationId ? { conversationId } : {}),
        }),
        signal: AbortSignal.timeout(deps.timeoutMs ?? 90_000),
      });
    } catch (error) {
      return fail('unreachable', error instanceof Error ? error.name : 'error');
    }
    const body = (await response.json().catch(() => null)) as BotReplyBody | null;
    if (!response.ok) {
      return fail(
        'http',
        `HTTP ${response.status}${body?.error?.code ? ` ${body.error.code}` : ''}`,
      );
    }
    conversationId = body?.conversationId ?? conversationId;
    if (!body?.message) {
      return fail('held', body?.awaitingReview ? 'черновик' : 'разговор у владельца');
    }
    const text = (body.message.content ?? '').trim();
    if (body.message.status === 'error') return fail('error', 'ответ с ошибкой');
    if (!text) return fail('empty', 'пустой ответ');
    if (MARKERS.test(text)) return fail('markers', 'служебные метки в ответе');
    if (!item.expect.test(text)) return fail('wrong', `нет ожидаемого (${item.label})`);
  }
  return { ok: true, ms: now() - started, ...(conversationId ? { conversationId } : {}) };
}

/**
 * Прогоны по расписанию: один разговор за сутки — тот же посетитель и разговор прошлого прогона.
 * После сбоя — новый разговор, чтобы неверный ответ в истории не тянулся в следующие прогоны.
 */
export function canaryRunner(
  deps: Omit<CanaryDeps, 'conversationId'>,
): () => Promise<CanaryResult> {
  const now = deps.now ?? Date.now;
  let kept: { visitorId: string; conversationId: string } | null = null;
  return async () => {
    const visitorId = canaryVisitorId(now());
    const conversationId = kept?.visitorId === visitorId ? kept.conversationId : undefined;
    kept = null;
    const result = await runCanary({ ...deps, ...(conversationId ? { conversationId } : {}) });
    if (result.ok && result.conversationId)
      kept = { visitorId, conversationId: result.conversationId };
    return result;
  };
}

export const CANARY_PROBLEM_TEXT: Record<CanaryProblem, string> = {
  http: 'сервер ответил ошибкой',
  error: 'бот ответил «Не получилось ответить»',
  empty: 'пустой ответ',
  held: 'ответа нет (разговор у владельца или черновик) — проверьте настройки бота-канарейки',
  markers: 'в ответе клиенту служебные метки (<think> или [[)',
  wrong: 'ответ без нужного числа из знаний',
  unreachable: 'запрос к боту не дошёл',
};
