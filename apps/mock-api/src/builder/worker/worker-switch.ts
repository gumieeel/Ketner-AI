/**
 * Агент-работник (docs/AGENT_WORKER_V1.md): запись клиентов.
 *
 * Доступ (решение владельца 16.12.2026, AGENT_WORKER_V1, раздел 13, пункт 8):
 * - аккаунт пилота — всегда;
 * - остальные — если тарифы включены (`tierEnforced()`), то с активным тарифом, в который входит
 *   запись (`bookingWorker` в services/tiers.ts: все тарифы от Start); тарифы выключены — всем.
 * - Тариф кончился: новых записей нет (инструментов записи у бота нет), а уже созданные работают —
 *   решения владельца, напоминания, копия в Календаре (`agentWorkerServiceOn`).
 *
 * Аварийный выключатель без выкладки кода: `AGENT_WORKER=off` в окружении — инструменты записи
 * пропадают из разговора, напоминания и обход копий в Календаре останавливаются, записи остаются в
 * базе; «Записи» в кабинете владельца видны. Путь платформы для ботов при этом не меняется
 * (`BOT_PLATFORM_RUNTIME`).
 *
 * Работает только при всех условиях сразу: доступ (здесь); таблица 0022 в списке миграций; бот на
 * пути платформы (`BOT_PLATFORM_RUNTIME` — инструменты есть только там); подключён Google шаблонов
 * с разрешением Календаря.
 */

import { tierEnforced } from '../../billing/tier-usage.js';
import { MIGRATIONS } from '../../db/migration-list.js';
import { tierById, type TierId } from '../../services/tiers.js';

/** Открыт не только пилоту: дальше решает тариф (`agentWorkerAccess`). */
export const AGENT_WORKER_ENABLED = true;

/** Пилот: аккаунт владельца (тот же, что в пилотах Google, Telegram и Notion). */
export const AGENT_WORKER_PILOT_ACCOUNTS: readonly string[] = [
  'c4b78d88-6aee-4183-bd19-33a40e9ffece',
];

export const AGENT_WORKER_MIGRATION_ID = '0022_agent_worker';

let override: boolean | null = null;
let pilotOverride: readonly string[] | null = null;
let schemaOverride: boolean | null = null;
let killOverride: boolean | null = null;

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

/** Только для тестов: `AGENT_WORKER=off` или нет; `null` — по окружению. */
export function setAgentWorkerKilledForTests(killed: boolean | null): void {
  guard('Agent worker kill switch');
  killOverride = killed;
}

/** `AGENT_WORKER=off` (без учёта регистра и пробелов). Любое другое значение — как без переменной. */
export function parseAgentWorkerKill(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'off';
}

/** Аварийный выключатель агента-работника. */
export function agentWorkerKilled(): boolean {
  return killOverride ?? parseAgentWorkerKill(process.env.AGENT_WORKER);
}

const pilot = () => pilotOverride ?? AGENT_WORKER_PILOT_ACCOUNTS;

/**
 * Доступ аккаунта к новым записям: `open` — можно; `tier_required` — нужен тариф, в который входит
 * запись (карточка показывает «входит в тарифы …» по каталогу); `off` — раздела нет.
 */
export type AgentWorkerAccess = 'open' | 'tier_required' | 'off';

export function agentWorkerAccess(
  userId: string | null | undefined,
  tierOf: (userId: string) => TierId | null,
): AgentWorkerAccess {
  if (!agentWorkerSchemaReady() || agentWorkerKilled()) return 'off';
  if (userId && pilot().includes(userId)) return 'open';
  if (!(override ?? AGENT_WORKER_ENABLED)) return 'off';
  if (!tierEnforced()) return 'open';
  const tier = userId ? tierOf(userId) : null;
  return tier && tierById(tier).bookingWorker ? 'open' : 'tier_required';
}

/** Новые записи для аккаунта. Без `tierOf` тариф неизвестен: открыто только пилоту (или без тарифов). */
export function agentWorkerEnabledFor(
  userId: string | null | undefined,
  tierOf: (userId: string) => TierId | null = () => null,
): boolean {
  return agentWorkerAccess(userId, tierOf) === 'open';
}

/**
 * Уже созданные записи работают (напоминания, копия в Календаре, обход): есть схема, нет
 * `AGENT_WORKER=off`, открыто хоть кому-то. Тариф здесь не проверяется: клиент на запись рассчитывает.
 */
export function agentWorkerServiceOn(): boolean {
  return (
    agentWorkerSchemaReady() &&
    !agentWorkerKilled() &&
    ((override ?? AGENT_WORKER_ENABLED) || pilot().length > 0)
  );
}

/** Открыто ли хоть кому-то (обход синхронизации). */
export const agentWorkerEnabledForAnyone = agentWorkerServiceOn;
