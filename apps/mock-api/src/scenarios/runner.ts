/**
 * Исполнитель сценариев (docs/CORE_V3.md, раздел 2.4): берёт запуск в аренду, выполняет шаги по
 * порядку и сохраняет место после каждого. Что делать дальше, решает `plan.ts`; как сделать —
 * обработчик действия; здесь — порядок, согласие владельца и поведение при обрывах.
 *
 * Чтобы не сделать дважды:
 * - строка журнала появляется до вызова сервиса, одна на шаг;
 * - обработка оборвалась во время вызова — сначала `check`: сделано ли уже. Проверить нельзя —
 *   итог «не знаем», а не повтор;
 * - обработчик, потерявший аренду, останавливается.
 *
 * Неудача одного действия не отменяет остальные: таблица недоступна — уведомление владельцу всё
 * равно уйдёт.
 */

import type { ActionId } from '../platform/risk.js';
import type { Language } from '../types.js';
import { askDeadline, openFields, withDeadline, type AskStep } from './ask.js';
import { phonesIn } from './chat-links.js';
import {
  isReadyReply,
  isVisitMessage,
  stepApproval,
  type ScenarioSpec,
  type ScenarioStep,
} from './format.js';
import type { StepReader } from './decide.js';
import { collectFields, nextStep, type PlannedStep } from './plan.js';
import {
  isPermitted,
  type ActionOutcome,
  type AiAction,
  type LeasedRun,
  type RunFinal,
  type Scenario,
  type ScenarioRun,
  type ScenarioStore,
} from './store.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Дольше любого одного вызова сервиса: каждый завершённый шаг аренду продлевает. */
export const RUN_LEASE_MS = 3 * MINUTE;
/** Сколько ждать решения владельца. */
export const DECISION_MS = DAY;
/** Сколько повторять действие, которое сервис временно не принимает. */
export const RETRY_FOR_MS = DAY;
/** Сколько событие ждёт, пока сценарий на паузе не по воле владельца (9.4). */
export const PAUSE_WAIT_MS = 7 * DAY;
/** Сколько пробовать прочитать текст, если модель не отвечает. */
const READ_RETRY_MS = HOUR;
const RUNS_PER_SWEEP = 20;

export interface ActionContext {
  run: ScenarioRun;
  scenario: Scenario;
  /** Строка журнала: её id — метка, по которой сделанное можно найти у сервиса. */
  action: AiAction;
  language: Language;
  /** Проба (3.2): клиенту не пишем, запись помечаем. */
  trial: boolean;
}

export type HandlerResult =
  | (ActionOutcome & { counted?: boolean })
  /** Сервис точно ничего не сделал, позже может получиться. */
  | { status: 'later'; errorCode: string };

type ActionStep = Extract<
  PlannedStep,
  {
    do:
      | 'sheet.append_row'
      | 'record.create_external'
      | 'owner.notify'
      | 'lead.reply'
      | 'visit.message';
  }
>;
export type ActionKind = ActionStep['do'];

export interface ActionHandler<K extends ActionKind = ActionKind> {
  /** Данные фразы журнала: только то, что увидит владелец. */
  details(step: Extract<ActionStep, { do: K }>, userId: string): Record<string, unknown>;
  /**
   * До строки журнала и вопроса владельцу: подробности с готовым текстом. `owner_sends` — написать
   * самим нельзя, владелец получит готовый ответ (`lead.reply`).
   */
  prepare?(
    step: Extract<ActionStep, { do: K }>,
    context: Omit<ActionContext, 'action'>,
  ): Promise<Record<string, unknown> | 'owner_sends'>;
  perform(step: Extract<ActionStep, { do: K }>, context: ActionContext): Promise<HandlerResult>;
  /**
   * Обработка оборвалась во время вызова: `ActionOutcome` — сделано, `not_done` — точно нет (тогда
   * вызов повторится), `null` — узнать нельзя.
   */
  check(
    step: Extract<ActionStep, { do: K }>,
    context: ActionContext,
  ): Promise<ActionOutcome | 'not_done' | null>;
}

/**
 * Действие, для которого нет обработчика, включить нельзя (`unsupportedSteps`). `ask` — не
 * действие: спрашивает агент в разговоре (conversations.ts), исполнитель только ждёт.
 */
export type ActionHandlers = { [K in ActionKind]?: ActionHandler<K> } & {
  ask?: true;
  /** Разбор текста моделью (decide.ts): не действие, в журнал не попадает. */
  extract?: StepReader;
  decide?: StepReader;
};

export interface RunnerDeps {
  store: ScenarioStore;
  handlers: ActionHandlers;
  languageOf: (userId: string) => Language;
  /** Спросить владельца о действии. Сбой не страшен: вопрос виден и в журнале. */
  askOwner: (scenario: Scenario, action: AiAction) => Promise<unknown>;
  /** Есть ли чат, куда клиент заявки придёт сам (бот агента). Нет — ждать его незачем. */
  leadChat?: (userId: string, agentId: string) => boolean;
  /** Запуск остановлен, а не завершён: сказать владельцу. */
  onFailed: (run: ScenarioRun, code: string) => Promise<unknown>;
  now?: () => number;
}

/** Шаги, которые исполнитель пока не умеет: с ними сценарий не включается. */
export function unsupportedSteps(spec: ScenarioSpec, handlers: ActionHandlers): string[] {
  const kind = (step: ScenarioStep) => {
    if (isReadyReply(step, spec.event.type)) return 'lead.reply';
    return isVisitMessage(step, spec.event.type) ? 'visit.message' : step.do;
  };
  return spec.steps.filter((step) => !Object.hasOwn(handlers, kind(step))).map((step) => step.key);
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

/** Пауза растёт с возрастом действия: сначала минута, потом десять, потом час. */
function retryPause(ageMs: number): number {
  if (ageMs < 5 * MINUTE) return MINUTE;
  return ageMs < HOUR ? 10 * MINUTE : HOUR;
}

/** Готовый ответ в журнале — черновик: клиенту мы ничего не отправили. */
const JOURNAL = {
  'sheet.append_row': 'sheet.append_row',
  'record.create_external': 'record.create_external',
  'owner.notify': 'owner.notify',
  'lead.reply': 'reply.draft',
  'visit.message': 'message.send',
} as const satisfies Record<ActionKind, ActionId>;

/** Чем кончился шаг: идти дальше, ждать или бросить (аренда уже у другого). */
type StepEnd = 'next' | { wait: 'waiting_owner' | 'waiting_time'; until: number; action: string };

export class ScenarioRunner {
  private sweeping = false;

  constructor(private readonly deps: RunnerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Выполнить только что записанный запуск, не дожидаясь обхода. */
  async kick(runId: string): Promise<void> {
    for (const run of await this.deps.store.lease(1, RUN_LEASE_MS, runId)) await this.safely(run);
  }

  /** Владелец решил: сохранить решение и продолжить запуск. `null` — решать уже нечего. */
  async decide(userId: string, actionId: string, approved: boolean): Promise<AiAction | null> {
    const action = await this.deps.store.decide(userId, actionId, approved);
    if (action?.runId && (await this.deps.store.wake(action.runId, 'waiting_owner'))) {
      await this.kick(action.runId);
    }
    return action;
  }

  /** Обход раз в минуту: брошенные и дождавшиеся запуски, просроченные решения. */
  async sweep(): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    try {
      for (const run of await this.deps.store.closeStuck(RUNS_PER_SWEEP)) {
        await this.failed(run, 'stuck');
      }
      for (const action of await this.deps.store.expireActions(RUNS_PER_SWEEP)) {
        if (action.runId) await this.deps.store.wake(action.runId, 'waiting_owner');
      }
      // По одному: аренда не должна истечь, пока запуск ждёт очереди в этом же обходе.
      let count = 0;
      for (; count < RUNS_PER_SWEEP; count += 1) {
        const [run] = await this.deps.store.lease(1, RUN_LEASE_MS);
        if (!run) break;
        await this.safely(run);
      }
      return count;
    } finally {
      this.sweeping = false;
    }
  }

  /** Сбой базы: аренда истечёт, и запуск продолжит следующий обход. */
  private async safely(run: LeasedRun): Promise<void> {
    try {
      await this.execute(run);
    } catch (error) {
      console.error(`[scenarios] запуск ${run.id} прерван: ${errorName(error)}`);
    }
  }

  private async failed(run: ScenarioRun, code: string): Promise<void> {
    console.warn(`[scenarios] запуск ${run.id} остановлен: ${code}`);
    await this.deps.onFailed(run, code).catch((error: unknown) => {
      console.warn(`[scenarios] запуск ${run.id}: владельцу не сообщили (${errorName(error)})`);
    });
  }

  private async finish(run: LeasedRun, status: RunFinal, code: string | null = null) {
    const finished = await this.deps.store.finish(run, status, code);
    if (finished && status === 'failed') await this.failed(run, code ?? 'failed');
  }

  private async execute(leased: LeasedRun): Promise<void> {
    const { store } = this.deps;
    let run = leased;
    const scenario = await store.get(run.userId, run.scenarioId);
    const version = await store.versionOf(run.userId, run.scenarioId, run.scenarioVersion);
    if (!scenario || !version) return this.finish(run, 'failed', 'spec_unavailable');

    if (run.mode === 'live' && scenario.status !== 'active') {
      if (scenario.status !== 'paused' || scenario.pausedReason === 'owner') {
        return this.finish(run, 'cancelled', 'paused');
      }
      if (this.now() - Date.parse(run.createdAt) > PAUSE_WAIT_MS) {
        return this.finish(run, 'failed', 'paused_too_long');
      }
      await store.wait(run, 'waiting_time', this.iso(this.now() + 10 * MINUTE));
      return;
    }

    const language = this.deps.languageOf(run.userId);
    const { spec } = version;
    for (;;) {
      const next = nextStep(spec, run.stepKey, run.data, language);
      if (next.kind === 'done') {
        if (run.mode === 'trial') await this.finishTrial(run);
        await this.finish(run, 'done');
        return;
      }
      const planned = next.step;
      if (planned.do === 'ask' && this.deps.handlers.ask) {
        const waits = await this.ask(planned.step, run, scenario, spec.event.type);
        if (waits) return;
        const moved = await store.stepDone(run, planned.key, run.data, RUN_LEASE_MS);
        if (!moved) return;
        run = moved;
        continue;
      }
      if (planned.do === 'extract' || planned.do === 'decide') {
        const read = this.deps.handlers[planned.do];
        if (!read) return this.finish(run, 'failed', 'unsupported_step');
        const { userId, id: taskId } = run;
        const found = await read(planned, { userId, taskId, language }).catch(() => null);
        if (!found) return this.readLater(planned.key, run);
        const data = { ...run.data, ...collectFields(spec, planned.key, found) };
        const moved = await store.stepDone(run, planned.key, data, RUN_LEASE_MS);
        if (!moved) return;
        run = moved;
        continue;
      }
      if (!this.supported(planned)) return this.finish(run, 'failed', 'unsupported_step');
      const step = spec.steps.find((item) => item.key === planned.key)!;
      const { chosen, details } = await this.prepared(planned, run, scenario, language);
      // Готовый ответ отправляет сам владелец, а отправлять нечего — и спрашивать не о чем.
      const asks =
        chosen.do !== 'lead.reply' &&
        details?.blocked === undefined &&
        stepApproval(step, { standing: true, event: spec.event.type }) !== 'none';
      const end = await this.act(chosen, asks, run, scenario, language, details);
      if (end !== 'next') {
        if (!(await store.wait(run, end.wait, this.iso(end.until)))) return;
        // Владелец мог ответить между вопросом и ожиданием: тогда будить было ещё некого.
        if (end.wait === 'waiting_owner') {
          const fresh = await store.action(run.userId, end.action);
          if (fresh && (fresh.status !== 'waiting_owner' || isPermitted(fresh))) {
            if (await store.wake(run.id, 'waiting_owner')) await this.kick(run.id);
          }
        }
        return;
      }
      const moved = await store.stepDone(run, planned.key, run.data, RUN_LEASE_MS);
      if (!moved) return;
      run = moved;
    }
  }

  /**
   * `true` — ждём клиента. Дальше идём, когда узнали всё, вышел срок или спросить негде. Клиент
   * заявки с формы придёт в чат сам (`ScenarioConversations.link`), а в пробе клиента нет.
   */
  private async ask(
    step: AskStep,
    run: LeasedRun,
    scenario: Scenario,
    event: string,
  ): Promise<boolean> {
    if (run.mode === 'trial') return false;
    const comes =
      event === 'form.submitted' &&
      phonesIn(String(run.data['event.contact'] ?? '')).size > 0 &&
      this.deps.leadChat?.(run.userId, scenario.agentId) === true;
    if (!run.conversationId && !comes) return false;
    if (openFields(step, run.data).length === 0) return false;
    const until = askDeadline(step, run.data) ?? this.now() + step.giveUpAfterHours * HOUR;
    if (until <= this.now()) return false;
    const data = withDeadline(step, run.data, until);
    await this.deps.store.wait(run, 'waiting_customer', this.iso(until), data);
    return true;
  }

  /**
   * Модель не ответила. Повторить чтение безопасно, поэтому пробуем ещё час, а потом говорим
   * владельцу: решить за него «наверное, нет» нельзя. В пробе человек смотрит на экран — не ждём.
   */
  private async readLater(stepKey: string, run: LeasedRun): Promise<void> {
    const key = `_unread.${stepKey}`;
    const since = Number(run.data[key] ?? this.now());
    const age = this.now() - since;
    if (run.mode === 'trial' || age >= READ_RETRY_MS) {
      return this.finish(run, 'failed', 'model_unavailable');
    }
    const until = this.iso(this.now() + retryPause(age));
    await this.deps.store.wait(run, 'waiting_time', until, { ...run.data, [key]: since });
  }

  private iso(at: number): string {
    return new Date(at).toISOString();
  }

  private supported(step: PlannedStep): step is ActionStep {
    return Object.hasOwn(this.deps.handlers, step.do);
  }

  /**
   * Кто отправит сообщение о визите: Ketner или владелец. Решается один раз: продолжение идёт по
   * строке журнала, иначе после «Да» шаг мог бы выполниться по-другому.
   */
  private async prepared(
    planned: ActionStep,
    run: LeasedRun,
    scenario: Scenario,
    language: Language,
  ): Promise<{ chosen: ActionStep; details?: Record<string, unknown> }> {
    if (planned.do !== 'visit.message') return { chosen: planned };
    const ready: ActionStep = { ...planned, do: 'lead.reply' };
    const actions = await this.deps.store.actionsOf(run.id);
    const before = actions.find((action) => action.stepKey === planned.key);
    if (before) return { chosen: before.action === 'reply.draft' ? ready : planned };
    const trial = run.mode === 'trial';
    const details = await this.deps.handlers['visit.message']!.prepare!(planned, {
      run,
      scenario,
      language,
      trial,
    });
    return details === 'owner_sends' ? { chosen: ready } : { chosen: planned, details };
  }

  private async act(
    planned: ActionStep,
    needsOwner: boolean,
    run: LeasedRun,
    scenario: Scenario,
    language: Language,
    details?: Record<string, unknown>,
  ): Promise<StepEnd> {
    const { store } = this.deps;
    const handler = this.deps.handlers[planned.do] as ActionHandler;
    const trial = run.mode === 'trial';
    // Проба не спрашивает: клиенту она не пишет, а владелец сам её запустил.
    const asks = !trial && needsOwner;
    const { action, created } = await store.beginAction({
      run,
      agentId: scenario.agentId,
      stepKey: planned.key,
      action: JOURNAL[planned.do],
      details: details ?? handler.details(planned, run.userId),
      ...(asks ? { decisionUntil: this.iso(this.now() + DECISION_MS) } : {}),
    });
    const context: ActionContext = { run, scenario, action, language, trial };

    if (action.status === 'waiting_owner' && !isPermitted(action)) {
      if (created) {
        await this.deps.askOwner(scenario, action).catch((error: unknown) => {
          console.warn(`[scenarios] ${action.id}: владельца не спросили (${errorName(error)})`);
        });
      }
      return {
        wait: 'waiting_owner',
        until: Date.parse(action.decisionUntil!) + MINUTE,
        action: action.id,
      };
    }
    if (isPermitted(action)) {
      if (!(await store.startAction(action.id))) throw new Error('action is taken');
    } else if (action.status !== 'running') {
      // Уже сделано, отклонено или просрочено.
      return 'next';
    } else if (!created) {
      const found = await handler.check(planned, context).catch(() => null);
      if (found !== 'not_done') {
        await store.settleAction(
          action.id,
          found ?? { status: 'unknown', errorCode: 'interrupted' },
          found !== null,
        );
        return 'next';
      }
    }

    const result = await handler
      .perform(planned, context)
      .catch((error: unknown): HandlerResult => {
        // Обработчик не сказал, успел ли он: повторять нельзя.
        console.error(`[scenarios] ${action.id}: обработчик упал (${errorName(error)})`);
        return { status: 'unknown', errorCode: 'handler_error' };
      });
    if (result.status === 'later') {
      const age = this.now() - Date.parse(action.decidedAt ?? action.createdAt);
      // Проба ответа ждать не будет: человек смотрит на экран.
      if (!trial && age < RETRY_FOR_MS && (await store.postponeAction(action.id))) {
        return { wait: 'waiting_time', until: this.now() + retryPause(age), action: action.id };
      }
      await store.settleAction(action.id, { status: 'failed', errorCode: result.errorCode });
      return 'next';
    }
    const { counted = false, ...outcome } = result;
    await store.settleAction(action.id, outcome, counted);
    return 'next';
  }

  /** Проба прошла, если каждое её действие удалось. */
  private async finishTrial(run: LeasedRun): Promise<void> {
    const actions = await this.deps.store.actionsOf(run.id);
    if (actions.length > 0 && actions.every((action) => action.status === 'done')) {
      await this.deps.store.trialPassed(run.userId, run.scenarioId, run.scenarioVersion);
    }
  }
}
