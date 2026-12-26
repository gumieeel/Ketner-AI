/** Включение сценария: одни и те же проверки для кабинета и бота (docs/CORE_V3.md, 3.2 и 9.3). */

import type { ActionHandlers } from './runner.js';
import type { ConnectionId } from './catalog.js';
import { requiredConnections, type ScenarioSpec } from './format.js';
import { unsupportedSteps } from './runner.js';
import type { Scenario, ScenarioStore } from './store.js';

/** Подключение проверяется для аккаунта, а форма сайта — ещё и для агента. */
export type ConnectionCheck = (userId: string, agentId: string) => boolean | Promise<boolean>;

export interface EnableDeps {
  runtime: { handlers: ActionHandlers };
  /** Подключено ли. Подключения нет в списке — сценарии с ним работать ещё не умеют. */
  connected: Partial<Record<ConnectionId, ConnectionCheck>>;
  /** Подключение открыто не всем (amoCRM — пилот). Нет функции — открыто. */
  openTo?: (userId: string, connection: ConnectionId) => boolean;
  /** Сколько сценариев может работать у аккаунта. */
  limitOf: (userId: string) => number;
}

export type Blockers = {
  unsupportedSteps: string[];
  unsupportedConnections: ConnectionId[];
  connect: ConnectionId[];
};

/** Чего не хватает версии, чтобы работать. */
export async function scenarioBlockers(
  deps: Pick<EnableDeps, 'runtime' | 'connected' | 'openTo'>,
  { userId, agentId }: Pick<Scenario, 'userId' | 'agentId'>,
  spec: ScenarioSpec,
): Promise<Blockers> {
  const needed = requiredConnections(spec);
  const connect: ConnectionId[] = [];
  const open = (item: ConnectionId) =>
    deps.connected[item] !== undefined && (deps.openTo?.(userId, item) ?? true);
  for (const item of needed.filter(open)) {
    const check = deps.connected[item];
    if (check && !(await check(userId, agentId))) connect.push(item);
  }
  return {
    unsupportedSteps: unsupportedSteps(spec, deps.runtime.handlers),
    unsupportedConnections: needed.filter((item) => !open(item)),
    connect,
  };
}

export type EnableResult =
  | { ok: true; scenario: Scenario }
  | {
      ok: false;
      code:
        | 'not_found'
        | 'scenario_changed'
        | 'not_supported_yet'
        | 'connection_required'
        | 'trial_required'
        | 'scenario_limit';
      message: string;
      details?: Record<string, unknown>;
    };

/** Включить версию `number`, если сценарий с тех пор не изменился (`expected`). */
export async function enableScenario(
  deps: EnableDeps,
  store: Pick<ScenarioStore, 'get' | 'versionOf' | 'list' | 'enable'>,
  userId: string,
  id: string,
  { expected, number }: { expected: number; number: number },
): Promise<EnableResult> {
  const scenario = await store.get(userId, id);
  const version = scenario && (await store.versionOf(userId, scenario.id, number));
  if (!scenario || !version) {
    return { ok: false, code: 'not_found', message: 'Сценарий не найден.' };
  }
  const { connect, ...unsupported } = await scenarioBlockers(deps, scenario, version.spec);
  if (unsupported.unsupportedSteps.length > 0 || unsupported.unsupportedConnections.length > 0) {
    const message = 'Этот сценарий Ketner пока не умеет выполнять полностью.';
    return { ok: false, code: 'not_supported_yet', message, details: unsupported };
  }
  if (connect.length > 0) {
    const message = 'Сначала подключите сервисы.';
    return { ok: false, code: 'connection_required', message, details: { connect } };
  }
  if (version.trialPassedAt === null) {
    const message = 'Сначала проверьте сценарий на примере.';
    return { ok: false, code: 'trial_required', message };
  }
  const limit = deps.limitOf(userId);
  const others = (await store.list(userId)).filter(
    (item) => item.status === 'active' && item.id !== scenario.id,
  );
  if (others.length >= limit) {
    const message =
      limit === 0
        ? 'Чтобы включить сценарий, выберите тариф.'
        : `Одновременно может работать сценариев: ${limit}. Поставьте другой на паузу или смените тариф.`;
    return { ok: false, code: 'scenario_limit', message, details: { limit } };
  }
  const enabled = await store.enable(userId, scenario.id, expected, version.number);
  return enabled
    ? { ok: true, scenario: enabled }
    : {
        ok: false,
        code: 'scenario_changed',
        message: 'Сценарий уже изменили. Обновите страницу.',
      };
}
