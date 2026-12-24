/**
 * Сколько сценариев может работать одновременно (docs/CORE_V3.md, 9.3). Числа — предложение до ответа
 * владельца на вопросы 1 и 2 раздела 11; действия пока только считаются, не ограничиваются.
 */

import type { TierId } from '../services/tiers.js';

const ACTIVE_BY_TIER: Readonly<Record<TierId, number>> = {
  start: 3,
  growth: 10,
  business: 30,
  scale: 100,
};

/** «Один сценарий без тарифа» — отдельный переключатель, по умолчанию выключен. */
export function freeScenarioEnabled(value = process.env.SCENARIOS_FREE_ONE): boolean {
  return value?.trim().toLowerCase() === 'on';
}

export function activeScenarioLimit(
  tier: TierId | null,
  options: { enforced: boolean; free?: boolean },
): number {
  if (tier) return ACTIVE_BY_TIER[tier];
  if (!options.enforced) return ACTIVE_BY_TIER.start;
  return (options.free ?? freeScenarioEnabled()) ? 1 : 0;
}
