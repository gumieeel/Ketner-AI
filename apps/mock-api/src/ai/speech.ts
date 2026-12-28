/**
 * Голосовое владельца → текст (docs/SKILLS_V4.md, 3.1 «Голос»). OpenRouter `/audio/transcriptions`:
 * только поставщики без хранения и без обучения на запросах. Запись никуда не сохраняем и в журнал не
 * пишем. Расход — в общий учёт, а сторож расходов решает, можно ли начинать, как у обычных вызовов.
 */

import { randomUUID } from 'node:crypto';
import { costGuard, type CostGuard } from '../billing/cost-guard.js';
import { config } from '../config.js';
import type { UsageStore } from '../store/usage-store.js';

/** Самая дешёвая из проверенных; числа слышит верно (docs/evals/SPEND.md, 28.12.2026). */
export const SPEECH_MODEL = 'openai/whisper-large-v3-turbo';
export const SPEECH_SECONDS = 60;
export const SPEECH_BYTES = 1024 * 1024;
/** Самый дорогой поставщик этой модели берёт $0.0000111 за секунду. */
export const SPEECH_CAP_USD = 0.001;
const TEXT_MAX = 1_000;
const TIMEOUT_MS = 30_000;

export type Heard =
  | { ok: true; text: string; costUsd: number }
  | { ok: false; reason: 'empty' | 'limit' | 'failed'; costUsd: number };

/** Отличить настоящий OGG от чего угодно под этим именем. */
export const isOgg = (audio: Buffer) => audio.subarray(0, 4).toString('latin1') === 'OggS';

const spaced = (value: number) =>
  String(value).replace(/\B(?=(?:\d{3})+$)/g, value >= 1_000 ? ' ' : '');
const T = '(?:тысяч[аиу]?|тыс\\.?)(?!\\p{L})';
const M = '(?:миллион(?:а|ов)?|млн\\.?)(?!\\p{L})';

/**
 * «1 миллион 200 тысяч», «12 с половиной тысяч», «2 тысячи 300» → цифрами: разбор денег сверяет сумму с
 * цифрами фразы. Слова «пятнадцать» не трогаем: бот попросит назвать сумму цифрами.
 */
export function tidySpeech(text: string): string {
  return text
    .replace(/[\u00a0\u202f\s]+/gu, ' ')
    .replace(new RegExp(`(?<![\\d.,])(\\d{1,3}) с половиной (${T}|${M})`, 'giu'), (_all, n, unit) =>
      spaced((Number(n) + 0.5) * (/^т/iu.test(String(unit)) ? 1_000 : 1_000_000)),
    )
    .replace(
      new RegExp(`(?<![\\d.,])(\\d{1,3}(?:[.,]\\d)?) ${M}(?: (\\d{1,3}) ${T})?`, 'giu'),
      (_all, n, thousands) =>
        spaced(
          Math.round(Number(String(n).replace(',', '.')) * 1_000_000) +
            Number(thousands ?? 0) * 1_000,
        ),
    )
    .replace(
      new RegExp(`(?<![\\d.,])(\\d{1,3}(?:[.,]\\d)?) ${T}(?: (\\d{3})(?![\\d]))?`, 'giu'),
      (_all, n, rest) =>
        spaced(Math.round(Number(String(n).replace(',', '.')) * 1_000) + Number(rest ?? 0)),
    )
    .trim();
}

export interface SpeechDeps {
  /** `null` — расход считает вызывающий (scripts/eval-voice.ts). */
  usage: Pick<
    UsageStore,
    'recordUsage' | 'spendSince' | 'serviceSpendSince' | 'spendByUserSince'
  > | null;
  guard?: Pick<CostGuard, 'check'> | null;
  apiKey?: () => string | undefined;
  baseUrl?: () => string;
  fetchImpl?: typeof fetch;
}

/** `available` — `false`, пока нет ключа. */
export function createSpeech(deps: SpeechDeps) {
  const apiKey = deps.apiKey ?? (() => config.openRouterApiKey);
  const baseUrl = deps.baseUrl ?? (() => config.openRouterBaseUrl);
  const guard = deps.guard === undefined ? costGuard : deps.guard;
  return {
    available: () => Boolean(apiKey()),
    async hear(userId: string, audio: Buffer): Promise<Heard> {
      if (deps.usage && guard?.check(deps.usage, userId))
        return { ok: false, reason: 'limit', costUsd: 0 };
      const startedAt = Date.now();
      let costUsd = 0;
      let failed = true;
      try {
        const response = await (deps.fetchImpl ?? fetch)(
          `${baseUrl().replace(/\/+$/, '')}/audio/transcriptions`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${apiKey()}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              model: SPEECH_MODEL,
              input_audio: { data: audio.toString('base64'), format: 'ogg' },
              language: 'ru',
              temperature: 0,
              provider: { zdr: true, data_collection: 'deny' },
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          },
        );
        if (!response.ok) {
          console.warn(`[speech] голос не распознан: ${response.status}`);
          return { ok: false, reason: 'failed', costUsd };
        }
        const body = (await response.json()) as { text?: unknown; usage?: { cost?: unknown } };
        costUsd = Number(body.usage?.cost ?? 0) || 0;
        if (typeof body.text !== 'string') return { ok: false, reason: 'failed', costUsd };
        failed = false;
        const text = tidySpeech(body.text).slice(0, TEXT_MAX);
        // Тишина и шум: ни одной буквы.
        return /\p{L}/u.test(text)
          ? { ok: true, text, costUsd }
          : { ok: false, reason: 'empty', costUsd };
      } catch (error) {
        console.warn(`[speech] голос не распознан: ${error instanceof Error ? error.name : ''}`);
        return { ok: false, reason: 'failed', costUsd };
      } finally {
        deps.usage?.recordUsage({
          userId,
          conversationId: `voice:${randomUUID()}`,
          modelId: SPEECH_MODEL,
          provider: 'openrouter',
          inputTokens: 0,
          outputTokens: 0,
          estimatedCost: costUsd,
          actualCost: costUsd,
          latencyMs: Date.now() - startedAt,
          status: failed ? 'error' : 'success',
          kind: 'tool',
          sponsored: true,
        });
      }
    },
  };
}
export type Speech = ReturnType<typeof createSpeech>;
