/**
 * Сборка исполнителя сценариев для сервера: хранилище, обработчики, сообщения владельцу и обход раз
 * в минуту. Хранилище появляется после миграций, поэтому исполнитель создаётся при первом обращении.
 */

import { sendOwnerNotice } from '../google/delivery-runtime.js';
import { escapeHtml } from '../builder/lead-notify.js';
import { clip } from '../mail/letter-text.js';
import {
  scenarioActions,
  undoAction,
  type ReplyDeps,
  type ScenarioActionDeps,
  type UndoResult,
} from './actions.js';
import type { StepReader } from './decide.js';
import { ScenarioRunner, type ActionHandlers } from './runner.js';
import type { BusinessEvents } from './business-events.js';
import type { ScenarioSchedule } from './schedule.js';
import type { AiAction, Scenario, ScenarioRun, ScenarioStore } from './store.js';
import type { VisitMessageDeps } from './visit-message.js';

export const SCENARIO_SWEEP_MS = 60_000;
/** Сроки хранения считаются днями: чистить чаще раза в час незачем. */
const PURGE_EVERY_MS = 60 * 60_000;

export interface ScenarioRuntimeDeps extends ScenarioActionDeps {
  store: () => ScenarioStore | null;
  /** Открыты ли сценарии хоть кому-то. Нет — запуски стоят, сроки хранения считаются всё равно. */
  enabled: () => boolean;
  siteUrl: () => string;
  /** Чат агента, куда приходит клиент заявки (`RunnerDeps.leadChat`). */
  leadChat?: (userId: string, agentId: string) => boolean;
  /** Готовый ответ на заявку; нет — шаг не поддерживается. */
  reply?: ReplyDeps;
  /** Сообщения о визите (scenarios/visit-message.ts). */
  visitMessages?: VisitMessageDeps;
  /** Чтение текста для шагов «разобрать» и «решить». */
  read?: StepReader;
  /** Сколько ждать итога, прежде чем ответить на нажатие. */
  decisionWaitMs?: number;
  /** Сценарии по времени (scenarios/schedule.ts). */
  schedule?: () => Pick<ScenarioSchedule, 'tick'>;
  /** Сценарии «скоро визит» (scenarios/business-events.ts). */
  visits?: () => Pick<BusinessEvents, 'tick'>;
  /** Вечерний вопрос «кто не пришёл» (owner-commands/visits.ts). */
  marks?: () => { tick(): Promise<number> };
  /** Вопрос с кнопками «Подтвердить» и «Отклонить» в боте Ketner. */
  askInTelegram?: (userId: string, html: string, actionId: string) => Promise<unknown>;
}

/** Почему заявка не обработана — словами для владельца. */
const STOPPED: Readonly<Record<string, string>> = {
  paused_too_long: 'сценарий слишком долго стоял на паузе',
  model_unavailable: 'модель ИИ не отвечала, и прочитать текст не получилось',
  unsupported_step: 'в нём есть шаг, который Ketner пока не умеет выполнять',
};

const DECIDED: Readonly<Record<string, string>> = {
  done: 'Готово',
  failed: 'Не получилось выполнить — подробности в кабинете',
  unknown: 'Не знаем, выполнилось ли, — проверьте сами',
  expired: 'Не выполнено: сценарий остановлен',
};

/** Что именно предлагается сделать — из данных действия, не из модели. Чужой текст не экранирован. */
export function actionQuestion(action: Pick<AiAction, 'action' | 'details'>): string {
  const { columns, cells } = action.details;
  if (action.action === 'sheet.append_row' && Array.isArray(columns) && Array.isArray(cells)) {
    const row = columns.map((column, at) => `${column}: ${clip(String(cells[at] ?? ''), 150)}`);
    return `Добавить строку в таблицу?\n${row.join('\n')}`;
  }
  if (action.action === 'record.create_external') {
    const { crm, title, amount, contact } = action.details;
    return [
      `Создать сделку в ${crm === 'bitrix24' ? 'Bitrix24' : 'amoCRM'}?`,
      clip(String(title ?? ''), 200),
      ...(typeof amount === 'number' ? [`Сумма: ${amount}`] : []),
      ...(typeof contact === 'string' ? [`Контакт: ${clip(contact, 150)}`] : []),
    ].join('\n');
  }
  if (action.action === 'message.send') {
    const { to, text } = action.details;
    const who = typeof to === 'string' ? `: ${clip(to, 100)}` : '';
    return `Отправить клиенту${who}?\n${clip(String(text ?? ''), 1_000)}`;
  }
  return 'Выполнить действие?';
}

export interface ScenarioRuntime {
  handlers: ActionHandlers;
  store(): ScenarioStore | null;
  runner(): ScenarioRunner | null;
  /** Сообщение владельцу обычным текстом. `false` — не дошло ни одним каналом. */
  tellOwner(userId: string, subject: string, text: string): Promise<boolean>;
  undo(userId: string, actionId: string): Promise<UndoResult>;
  /** Решение кнопкой в Telegram: итог словами. */
  decide(
    userId: string,
    actionId: string,
    approve: boolean,
  ): Promise<{ ok: boolean; message: string }>;
  sweep(): Promise<void>;
}

export function createScenarioRuntime(deps: ScenarioRuntimeDeps): ScenarioRuntime {
  const handlers = scenarioActions(deps, deps.store);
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

  /** Кнопки в Telegram, а если он не привязан или не принял — письмо со ссылкой. */
  const askOwner = async (scenario: Scenario, action: AiAction) => {
    const title = `«${scenario.name}» ждёт вашего решения`;
    const what = actionQuestion(action);
    if (deps.askInTelegram && deps.notice.telegram?.canNotify(action.userId)) {
      const html = [
        `<b>${escapeHtml(title)}</b>`,
        escapeHtml(what),
        'Без ответа за сутки действие не выполнится.',
      ].join('\n');
      const asked = await deps.askInTelegram(action.userId, html, action.id).then(
        () => true,
        () => false,
      );
      if (asked) return;
    }
    await tell(
      action.userId,
      title,
      `${what}\nБез ответа за сутки действие не выполнится: ${link()}`,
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
          askOwner,
          ...(deps.leadChat ? { leadChat: deps.leadChat } : {}),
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
    async decide(userId, actionId, approve) {
      const store = deps.store();
      if (!store || !deps.enabled()) return { ok: false, message: 'Сценарии сейчас недоступны' };
      const decided = runner()!.decide(userId, actionId, approve);
      // Нажатие в Telegram ждёт ответа секунды, а сервис может отвечать дольше: действие закончится
      // само, решение уже записано.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(resolve, deps.decisionWaitMs ?? 8_000, 'late');
      });
      const first = await Promise.race([decided, late]).finally(() => clearTimeout(timer));
      if (first === 'late') {
        decided.catch((error: unknown) => {
          console.error(`[scenarios] решение: ${error instanceof Error ? error.name : 'unknown'}`);
        });
      } else if (!first) {
        return { ok: false, message: 'Решать уже нечего: ответ дан или срок прошёл' };
      }
      if (!approve) return { ok: true, message: 'Отклонено — действие не выполнено' };
      const action = await store.action(userId, actionId);
      return { ok: true, message: DECIDED[action?.status ?? ''] ?? 'Принято, выполняем' };
    },
    async sweep() {
      const store = deps.store();
      if (!store) return;
      if (deps.enabled()) {
        const jobs = [
          () => deps.schedule?.().tick(),
          () => deps.visits?.().tick(),
          () => deps.marks?.().tick(),
          () => store.closeInterruptedMessages(),
        ];
        // Сбой одного не останавливает остальные и начатые запуски.
        for (const job of jobs) {
          await Promise.resolve(job()).catch((error: unknown) => {
            console.error(`[scenarios] обход: ${error instanceof Error ? error.name : 'unknown'}`);
          });
        }
        await runner()!.sweep();
      }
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
