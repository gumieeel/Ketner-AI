/**
 * Проверка моделей у OpenRouter (docs/OPS_ALERTS.md). Модели исчезают без предупреждения: 26.12.2026
 * так замолчал чат для гостей, а заметили это случайно. Каталог показывает не всё: модель может в нём
 * оставаться и отвечать 404 на каждый запрос. Поэтому бесплатным моделям, запасных у которых мало, ещё
 * и задаётся короткий вопрос — это $0.
 */

import { isFreeEngine } from '../ai/engine-pricing.js';

/** За сколько до отключения предупреждать. */
export const EXPIRES_SOON_MS = 14 * 24 * 60 * 60_000;
const TIMEOUT_MS = 15_000;

export interface ModelHealth {
  /** Модели, которых нет в каталоге или которые отказывают на любой запрос. */
  gone: string[];
  /** Модели, у которых объявлена дата отключения: «id — ГГГГ-ММ-ДД». */
  expiring: string[];
  checked: number;
}

/** `null` — каталог не получен: ничего не известно. */
export async function checkModels(input: {
  baseUrl: string;
  apiKey: string | undefined;
  /** Идентификаторы моделей у OpenRouter. */
  models: readonly string[];
  now?: number;
  fetchImpl?: typeof fetch;
}): Promise<ModelHealth | null> {
  const { apiKey, fetchImpl = fetch, now = Date.now() } = input;
  if (!apiKey) return null;
  const base = input.baseUrl.replace(/\/$/, '');
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  const models = [...new Set(input.models)];

  const catalog = new Map<string, string | null>();
  try {
    const response = await fetchImpl(`${base}/models`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      data?: { id?: unknown; expiration_date?: unknown }[];
    };
    for (const { id, expiration_date: date } of body.data ?? []) {
      if (typeof id === 'string') catalog.set(id, typeof date === 'string' ? date : null);
    }
  } catch {
    return null;
  }
  // Пустой каталог — сбой OpenRouter, а не пропажа всех моделей разом.
  if (catalog.size === 0) return null;

  /** Только окончательный отказ: перегрузка (429) и сбои (5xx) проходят сами. */
  const refuses = async (model: string): Promise<boolean> => {
    try {
      const response = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          max_tokens: 16,
          messages: [{ role: 'user', content: 'Ответь одним словом: да' }],
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response.status === 404;
    } catch {
      return false;
    }
  };

  const missing = models.filter((model) => !catalog.has(model));
  const free = models.filter((model) => catalog.has(model) && isFreeEngine(model));
  const refused = await Promise.all(free.map(refuses));
  return {
    gone: [...missing, ...free.filter((_, index) => refused[index])],
    expiring: models.flatMap((model) => {
      const date = catalog.get(model);
      const at = date ? Date.parse(date) : Number.NaN;
      return at - now <= EXPIRES_SOON_MS ? [`${model} — ${date!.slice(0, 10)}`] : [];
    }),
    checked: models.length,
  };
}
