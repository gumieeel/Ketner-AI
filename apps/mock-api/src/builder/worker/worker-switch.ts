/**
 * Агент-работник (docs/AGENT_WORKER_V1.md): пилот — только аккаунт владельца, на его собственном
 * решении (раздел 14, пункт 8). Открыть всем — отдельное решение после пилота, решения о тарифе и о
 * пути платформы для всех ботов (раздел 13, пункт 8).
 *
 * Работает только при всех условиях сразу: переключатель или пилот (здесь); таблица 0022 в списке
 * миграций; бот на пути платформы (`BOT_PLATFORM_RUNTIME` — инструменты есть только там); подключён
 * Google шаблонов с разрешением Календаря. Срочно выключить без выкладки кода — убрать id решения из
 * `BOT_PLATFORM_RUNTIME` в окружении: инструменты записи пропадут из разговора, записи останутся.
 */

import { MIGRATIONS } from '../../db/migration-list.js';

export const AGENT_WORKER_ENABLED = false;

/** Пилот: аккаунт владельца (тот же, что в пилотах Google, Telegram и Notion). */
export const AGENT_WORKER_PILOT_ACCOUNTS: readonly string[] = [
  'c4b78d88-6aee-4183-bd19-33a40e9ffece',
];

export const AGENT_WORKER_MIGRATION_ID = '0022_agent_worker';

let override: boolean | null = null;
let pilotOverride: readonly string[] | null = null;
let schemaOverride: boolean | null = null;

function guard(what: string): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${what} cannot be changed in production`);
  }
}

/** Только для тестов: всем или никому; `null` — значение из кода. */
export function setAgentWorkerForTests(enabled: boolean | null): void {
  guard('Agent worker switch');
  override = enabled;
}

/** Только для тестов: свой список пилота; `null` — список из кода. */
export function setAgentWorkerPilotForTests(accounts: readonly string[] | null): void {
  guard('Agent worker pilot');
  pilotOverride = accounts;
}

/** Только для тестов: считать 0022 применённой или нет; `null` — по списку миграций. */
export function setAgentWorkerSchemaForTests(ready: boolean | null): void {
  guard('Agent worker schema flag');
  schemaOverride = ready;
}

/** Таблица `agent_bookings` в списке миграций. */
export function agentWorkerSchemaReady(): boolean {
  return (
    schemaOverride ?? MIGRATIONS.some((migration) => migration.id === AGENT_WORKER_MIGRATION_ID)
  );
}

/** Агент-работник для аккаунта: схема и переключатель или пилот. Остальное проверяет вызывающий. */
export function agentWorkerEnabledFor(userId: string | null | undefined): boolean {
  if (!agentWorkerSchemaReady()) return false;
  if (override ?? AGENT_WORKER_ENABLED) return true;
  return Boolean(userId) && (pilotOverride ?? AGENT_WORKER_PILOT_ACCOUNTS).includes(userId!);
}

/** Открыто ли хоть кому-то (обход синхронизации). */
export function agentWorkerEnabledForAnyone(): boolean {
  return (
    agentWorkerSchemaReady() &&
    ((override ?? AGENT_WORKER_ENABLED) ||
      (pilotOverride ?? AGENT_WORKER_PILOT_ACCOUNTS).length > 0)
  );
}
