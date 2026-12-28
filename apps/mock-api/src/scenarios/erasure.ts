/**
 * Сценарии при удалении аккаунта (docs/CORE_V3.md, раздел 6; таблицы 0029). Версии и запуски уходят
 * каскадом от сценариев. Журнал действий (`ai_actions`) не связан с аккаунтом внешним ключом: при
 * удалении агента его строки остаются для счёта тарифа, поэтому стирает их этот шаг.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { AccountErasure, ErasureItem } from '../platform/account-erasure.js';

export const SCENARIO_ERASURE_STEP = 'scenarios';

export interface ScenarioErasureDeps {
  /** SQL базы после миграций; `null` — базы нет: шаг падает, отчёт неполный. */
  sql: () => SqlRunner | null;
}

/** Сценарии первыми: идущий запуск уже не допишет действие со ссылкой на удалённый сценарий. */
const DELETED = ['scenarios', 'inbound_hooks', 'ai_actions'] as const;

/**
 * Письмо или запись стирают — запуск по этому событию удаляется, а подробности его действий в журнале
 * стираются (как при удалении разговора, builder/store.ts). `keys` — подзапрос с ключами событий.
 */
export const forgetEvents = (keys: string) => `
  forgotten AS (SELECT id FROM scenario_runs WHERE user_id = $1 AND event_key IN (${keys})),
  actions AS (
    UPDATE ai_actions
       SET details = '{}'::jsonb, target_url = NULL, target_ref = NULL, updated_at = now(),
           status = CASE WHEN status = 'waiting_owner' THEN 'expired' ELSE status END
     WHERE user_id = $1 AND run_id IN (SELECT id FROM forgotten)
  )
  DELETE FROM scenario_runs WHERE id IN (SELECT id FROM forgotten)`;

export function registerScenarioErasure(registry: AccountErasure, deps: ScenarioErasureDeps): void {
  const count = async (userId: string) => {
    const sql = deps.sql();
    if (!sql) throw new Error('база не подключена — сценарии не удалены');
    // Миграция 0029 ещё не применена — удалять нечего.
    const [table] = await sql.query<{ ok: boolean }>(
      `SELECT to_regclass('ai_actions') IS NOT NULL AS ok`,
    );
    const empty = { scenarios: 0, versions: 0, runs: 0, actions: 0, hooks: 0 };
    const [counts = empty] = table?.ok
      ? await sql.query<typeof empty>(
          `SELECT (SELECT count(*)::int FROM scenarios WHERE user_id = $1) AS scenarios,
                  (SELECT count(*)::int FROM scenario_versions v
                     JOIN scenarios s ON s.id = v.scenario_id WHERE s.user_id = $1) AS versions,
                  (SELECT count(*)::int FROM scenario_runs WHERE user_id = $1) AS runs,
                  (SELECT count(*)::int FROM ai_actions WHERE user_id = $1) AS actions,
                  (SELECT count(*)::int FROM inbound_hooks WHERE user_id = $1) AS hooks`,
          [userId],
        )
      : [];
    const items: ErasureItem[] = [
      { what: 'сценарии (scenarios)', count: counts.scenarios },
      { what: 'версии сценариев со словами владельца (scenario_versions)', count: counts.versions },
      { what: 'запуски с данными клиентов (scenario_runs)', count: counts.runs },
      { what: 'журнал действий ИИ (ai_actions)', count: counts.actions },
      { what: 'адреса для заявок с форм (inbound_hooks)', count: counts.hooks },
    ];
    return { sql, ready: Boolean(table?.ok), items };
  };

  registry.register({
    name: SCENARIO_ERASURE_STEP,
    preview: async (userId) => (await count(userId)).items,
    async erase(userId) {
      const { sql, ready, items } = await count(userId);
      if (ready) {
        for (const table of DELETED) {
          await sql.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
        }
      }
      return { items };
    },
  });
}
