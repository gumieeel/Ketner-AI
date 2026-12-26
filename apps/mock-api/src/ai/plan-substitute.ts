/**
 * Замена моделей по тарифу: на Free запросы идут на бесплатные эндпоинты OpenRouter (`:free`),
 * платная модель остаётся запасной. Это снимает с Free-тира почти весь расход на модели.
 *
 * Лимиты `:free` у OpenRouter общие на весь аккаунт (20 запросов в минуту, 1000 в день при
 * купленных кредитах от $10), поэтому при отказе бесплатной модели запрос уходит по цепочке
 * `fallbackModelId` на платный Ketner Mini, и худший случай по расходу остаётся прежним.
 */

import type { ModelRegistryEntry } from './gateway-types.js';
import type { ModelRegistry } from './model-registry.js';

export type ModelSurface = 'chat' | 'code';

/** Что на тарифе подставляется вместо модели: `{ тариф: { поверхность: { запрошенная: бесплатная } } }`. */
export const PLAN_MODEL_SUBSTITUTES: Readonly<
  Record<string, Readonly<Record<ModelSurface, Readonly<Record<string, string>>>>>
> = {
  free: {
    // Чат: универсальная модель для рассуждений (хорошо отвечает по-русски).
    chat: { 'ketner-mini': 'nemotron-super' },
    // Агент Ketner Code: модель, обученная работать с инструментами и кодом.
    code: { 'ketner-mini': 'nemotron-lightning' },
  },
};

export interface SubstituteDecision {
  model: ModelRegistryEntry;
  /** Причина замены для `routingReason`; null, если замены не было. */
  reason: string | null;
}

export function applyPlanSubstitute(
  model: ModelRegistryEntry,
  plan: string,
  surface: ModelSurface,
  registry: ModelRegistry,
): SubstituteDecision {
  const substituteId = PLAN_MODEL_SUBSTITUTES[plan]?.[surface]?.[model.id];
  const substitute = substituteId ? registry.get(substituteId) : undefined;
  if (!substitute || !substitute.enabled) return { model, reason: null };
  return {
    model: substitute,
    reason: `Free plan: ${substitute.name} (free OpenRouter endpoint) answers instead of ${model.name}`,
  };
}
