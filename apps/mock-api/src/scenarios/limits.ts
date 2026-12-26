/**
 * Сколько сценариев может работать и сколько действий входит (docs/CORE_V3.md, 9.3). Без тарифа — один
 * сценарий и 100 действий в месяц (решение владельца 26.12.2026). На тарифах действия пока только
 * считаются: числа для них ждут ответа на вопрос 2 раздела 11.
 */

import type { CounterStore } from '../billing/cost-counters.js';
import type { TierId } from '../services/tiers.js';
import type { ScenarioStore } from './store.js';

const ACTIVE_BY_TIER: Readonly<Record<TierId, number>> = {
  start: 3,
  growth: 10,
  business: 30,
  scale: 100,
};
export const FREE_ACTIONS_PER_MONTH = 100;

/** Бесплатный сценарий есть у всех, кому открыты сценарии; `SCENARIOS_FREE_ONE=off` его закрывает. */
export function freeScenarioEnabled(value = process.env.SCENARIOS_FREE_ONE): boolean {
  return value?.trim().toLowerCase() !== 'off';
}

export function activeScenarioLimit(
  tier: TierId | null,
  options: { enforced: boolean; free?: boolean },
): number {
  if (tier) return ACTIVE_BY_TIER[tier];
  if (!options.enforced) return ACTIVE_BY_TIER.start;
  return (options.free ?? freeScenarioEnabled()) ? 1 : 0;
}

/** Действий в месяц; `null` — предела нет. */
export function monthlyActionLimit(
  tier: TierId | null,
  options: { enforced: boolean },
): number | null {
  return tier || !options.enforced ? null : FREE_ACTIONS_PER_MONTH;
}

/** Начало месяца по UTC — как у обращений тарифа (billing/tier-usage.ts). */
export const monthOf = (at: number) => new Date(at).toISOString().slice(0, 7);

export interface AllowanceDeps {
  store: () => Pick<ScenarioStore, 'actionsThisMonth'> | null;
  limitOf: (userId: string) => number | null;
  claims: () => Pick<CounterStore, 'claim' | 'release'> | null;
  tellOwner: (userId: string, subject: string, text: string) => Promise<boolean>;
  now?: () => number;
}

/**
 * Можно ли начать новый запуск. Начатые доделываются, поэтому предел может превыситься на несколько
 * действий. О том, что он кончился, владелец узнаёт один раз в месяц.
 */
export function actionAllowance(deps: AllowanceDeps): (userId: string) => Promise<boolean> {
  const tell = async (userId: string, limit: number) => {
    const claims = deps.claims();
    const key = `scenario-free:${userId}:${monthOf((deps.now ?? Date.now)())}`;
    if (!claims || !(await claims.claim(key))) return;
    const sent = await deps
      .tellOwner(
        userId,
        'Бесплатные действия сценариев закончились',
        `За месяц ИИ сделал ${limit} действий. Заявки с сайта по-прежнему приходят вам целиком, агент отвечает как раньше. Сценарии продолжат работу 1-го числа или на тарифе.`,
      )
      .catch(() => false);
    if (!sent) await claims.release(key);
  };
  return async (userId) => {
    const limit = deps.limitOf(userId);
    const store = deps.store();
    if (limit === null || !store) return true;
    if ((await store.actionsThisMonth(userId)) < limit) return true;
    // Заявка этого сообщения не ждёт.
    tell(userId, limit).catch((error: unknown) => {
      console.error(`[scenarios] предел: ${error instanceof Error ? error.name : 'unknown'}`);
    });
    return false;
  };
}
