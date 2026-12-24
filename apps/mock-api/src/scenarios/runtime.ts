/**
 * Сборка исполнителя сценариев для сервера: хранилище, обработчики, сообщения владельцу и обход раз
 * в минуту. Хранилище появляется после миграций, поэтому исполнитель создаётся при первом обращении.
 */

import { sendOwnerNotice } from '../google/delivery-runtime.js';
import { escapeHtml } from '../builder/lead-notify.js';
import {
  scenarioActions,
  undoAction,
  type ScenarioActionDeps,
  type UndoResult,
} from './actions.js';
import { ScenarioRunner, type ActionHandlers } from './runner.js';
import type { ScenarioRun, ScenarioStore } from './store.js';

export const SCENARIO_SWEEP_MS = 60_000;
/** Сроки хранения считаются днями: чистить чаще раза в час незачем. */
const PURGE_EVERY_MS = 60 * 60_000;

export interface ScenarioRuntimeDeps extends ScenarioActionDeps {
  store: () => ScenarioStore | null;
  /** Открыты ли сценарии хоть кому-то. Нет — запуски стоят, сроки хранения считаются всё равно. */
  enabled: () => boolean;
  siteUrl: () => string;
}

/** Почему заявка не обработана — словами для владельца. */
const STOPPED: Readonly<Record<string, string>> = {
  paused_too_long: 'сценарий слишком долго стоял на паузе',
  unsupported_step: 'в нём есть шаг, который Ketner пока не умеет выполнять',
};

export interface ScenarioRuntime {
  handlers: ActionHandlers;
  store(): ScenarioStore | null;
  runner(): ScenarioRunner | null;
  /** Сообщение владельцу обычным текстом. `false` — не дошло ни одним каналом. */
  tellOwner(userId: string, subject: string, text: string): Promise<boolean>;
  undo(userId: string, actionId: string): Promise<UndoResult>;
  sweep(): Promise<void>;
}

export function createScenarioRuntime(deps: ScenarioRuntimeDeps): ScenarioRuntime {
  const handlers = scenarioActions(deps);
  const now = deps.now ?? Date.now;
  let current: { store: ScenarioStore; runner: ScenarioRunner } | null = null;
  let purgedAt = 0;

  /** Telegram, а если он не привязан или не принял — письмо. */
  const tell = async (userId: string, subject: string, text: string): Promise<boolean> => {
    const { telegram, ...mail } = deps.notice;
    if (telegram?.canNotify(userId)) {
      const html = `<b>${escapeHtml(subject)}</b>\n${escapeHtml(text)}`;
      const sent = await telegram.notifyOwner(userId, html).then(
        () => true,
        () => false,
      );
      if (sent) return true;
    }
    const { email } = await sendOwnerNotice(mail, userId, '[scenarios]', { subject, text });
    return email === 'sent';
  };
  const link = () => `${deps.siteUrl()}/solutions`;

  const onFailed = async (store: ScenarioStore, run: ScenarioRun, code: string) => {
    // Проба на экране: там же и причина.
    if (run.mode === 'trial') return;
    const scenario = await store.get(run.userId, run.scenarioId);
    if (!scenario) return;
    const why = STOPPED[code] ?? 'произошёл сбой на нашей стороне';
    await tell(
      run.userId,
      `Сценарий «${scenario.name}» не довёл дело до конца`,
      `Причина: ${why}. Что успело выполниться, видно в журнале: ${link()}`,
    );
  };

  const runner = () => {
    const store = deps.store();
    if (!store) return null;
    if (current?.store !== store) {
      current = {
        store,
        runner: new ScenarioRunner({
          store,
          handlers,
          languageOf: () => 'ru',
          // Кнопки в Telegram появятся вместе с первым действием, которое спрашивает по умолчанию.
          askOwner: (scenario, action) =>
            tell(
              action.userId,
              `«${scenario.name}» ждёт вашего решения`,
              `Без ответа за сутки действие не выполнится: ${link()}`,
            ),
          onFailed: (run, code) => onFailed(store, run, code),
          now,
        }),
      };
    }
    return current.runner;
  };

  return {
    handlers,
    store: deps.store,
    runner,
    tellOwner: tell,
    async undo(userId, actionId) {
      const store = deps.store();
      if (!store) return { result: 'failed', code: 'unavailable' };
      return undoAction({ ...deps, store }, userId, actionId);
    },
    async sweep() {
      const store = deps.store();
      if (!store) return;
      if (deps.enabled()) await runner()!.sweep();
      if (now() - purgedAt < PURGE_EVERY_MS) return;
      purgedAt = now();
      await store.purge();
    },
  };
}

let timer: NodeJS.Timeout | null = null;

export function startScenarioSweep(
  runtime: Pick<ScenarioRuntime, 'sweep'>,
  intervalMs = SCENARIO_SWEEP_MS,
): void {
  if (timer) return;
  timer = setInterval(() => {
    runtime.sweep().catch((error: unknown) => {
      console.error(`[scenarios] обход упал: ${error instanceof Error ? error.name : 'unknown'}`);
    });
  }, intervalMs);
  timer.unref();
}
