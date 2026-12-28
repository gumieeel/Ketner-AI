/**
 * Сценарии, их запуски и журнал действий в Postgres (таблицы 0029; docs/CORE_V3.md, разделы 2.4 и 6).
 *
 * Только Postgres: вторая реализация «в памяти» неизбежно разошлась бы с ограничениями базы, на
 * которых держится «не сделать дважды». Нет базы — сценариев нет, маршруты отвечают 503.
 *
 * - Запрос владельца всегда с `user_id`; агента и разговор проверяют внешние ключи и вызывающий.
 * - Место остановки (`stepKey`) — последний завершённый шаг. Какой шаг следующий, решает `plan.ts`.
 * - Запуск выполняет тот, у кого аренда: `leaseUntil` — её ключ. Обработчик, чья аренда истекла и
 *   досталась другому, ничего не запишет.
 * - Один шаг запуска — одна строка журнала: повтор обработки получает прежнюю.
 * - `running` в журнале значит «вызов сервиса начат». Разрешённое, но не начатое действие — это
 *   `waiting_owner` с `decided_at` (`isPermitted`): после обрыва видно, могло ли оно выполниться.
 */

import { clip } from '../mail/letter-text.js';
import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import type { ActionId } from '../platform/risk.js';
import type { AskStep } from './ask.js';
import { parseScenario, type ScenarioSpec } from './format.js';
import { nextStep } from './plan.js';

const newId = (prefix: 'sc' | 'sr' | 'ac' | 'ab') => `${prefix}${newDraftId().slice(2)}`;

/** Запуск, который столько раз подряд обрывался на одном месте, останавливается. */
export const MAX_RUN_ATTEMPTS = 5;
/** Сроки хранения (раздел 6): данные запуска и подробности действия. */
export const RUN_DATA_DAYS = 30;
export const ACTION_DETAILS_DAYS = 180;

export type ScenarioStatus = 'draft' | 'active' | 'paused';
export type PausedReason = 'owner' | 'tier' | 'connection' | 'failures';
export type ScenarioSource = 'described' | 'analysis' | 'starter';
export type RunMode = 'live' | 'trial';
export type RunWaiting = 'waiting_customer' | 'waiting_owner' | 'waiting_time';
export type RunFinal = 'done' | 'failed' | 'cancelled';
export type ActionStatus =
  'waiting_owner' | 'running' | 'done' | 'failed' | 'unknown' | 'declined' | 'expired' | 'undone';

/** Известные поля запуска: `event.name`, `ask.budget` (значения уже приведены к типу). */
export type RunData = Record<string, string | number>;

export interface Scenario {
  id: string;
  userId: string;
  agentId: string;
  name: string;
  status: ScenarioStatus;
  pausedReason: PausedReason | null;
  source: ScenarioSource;
  currentVersion: number;
  activeVersion: number | null;
  /** Версия строки: правка по устаревшей не проходит. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ScenarioVersion {
  number: number;
  spec: ScenarioSpec;
  request: string | null;
  createdBy: 'ai' | 'owner' | 'starter';
  trialPassedAt: string | null;
}

export interface NewVersion {
  spec: ScenarioSpec;
  request?: string | null;
  createdBy: ScenarioVersion['createdBy'];
}

export interface ScenarioRun {
  id: string;
  userId: string;
  scenarioId: string;
  scenarioVersion: number;
  mode: RunMode;
  eventKey: string;
  conversationId: string | null;
  /** Последний завершённый шаг; `null` — ещё ни одного. */
  stepKey: string | null;
  data: RunData;
  createdAt: string;
}

/** Запуск ждёт ответа клиента на этот шаг. */
export interface AskingRun extends ScenarioRun {
  step: AskStep;
}

export interface LeasedRun extends ScenarioRun {
  /** Ключ аренды: с ним записывается всё, что делает обработчик. */
  leaseUntil: string;
}

export interface AiAction {
  id: string;
  userId: string;
  agentId: string | null;
  scenarioId: string | null;
  runId: string | null;
  conversationId: string | null;
  stepKey: string | null;
  action: string;
  trial: boolean;
  status: ActionStatus;
  details: Record<string, unknown>;
  targetUrl: string | null;
  targetRef: string | null;
  decisionUntil: string | null;
  decidedAt: string | null;
  undo: 'none' | 'full' | 'partial';
  undoUntil: string | null;
  errorCode: string | null;
  createdAt: string;
}

/** Разрешено, но ещё не начато: владелец согласился или действие отложено до повтора. */
export const isPermitted = (action: Pick<AiAction, 'status' | 'decidedAt'>): boolean =>
  action.status === 'waiting_owner' && action.decidedAt !== null;

/** Больше `ai_actions` не примет (8192 байта текстом jsonb, а он с пробелами). */
const DETAILS_BYTES = 7_500;

/**
 * Подробности для журнала. Длинная заявка кириллицей в предел не помещается — длинные тексты
 * сокращаются, пока не поместится всё; `clipped` — запись не дословная.
 */
export function detailsJson(details: Record<string, unknown>): string {
  const whole = JSON.stringify(details);
  if (Buffer.byteLength(whole) <= DETAILS_BYTES) return whole;
  let short = whole;
  for (const max of [600, 300, 150, 70, 30]) {
    short = JSON.stringify({ ...details, clipped: true }, (_key, value: unknown) =>
      typeof value === 'string' ? clip(value, max) : value,
    );
    if (Buffer.byteLength(short) <= DETAILS_BYTES) break;
  }
  return short;
}

export interface WeekStats {
  /** Сколько раз сработал. */
  runs: number;
  done: number;
  /** Не получилось или неизвестно, получилось ли. */
  failed: number;
}

/** Чем закончилось действие. */
export interface ActionOutcome {
  status: 'done' | 'failed' | 'unknown';
  details?: Record<string, unknown>;
  targetUrl?: string;
  targetRef?: string;
  undo?: { kind: 'full' | 'partial'; until: string };
  errorCode?: string;
}

const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string).toISOString();

const SCENARIO = `id, user_id, agent_id, name, status, paused_reason, source, current_version,
  active_version, version, created_at, updated_at`;
type Row = Record<string, unknown>;
const toScenario = (row: Row): Scenario => ({
  id: String(row.id),
  userId: String(row.user_id),
  agentId: String(row.agent_id),
  name: String(row.name),
  status: row.status as ScenarioStatus,
  pausedReason: (row.paused_reason as PausedReason | null) ?? null,
  source: row.source as ScenarioSource,
  currentVersion: Number(row.current_version),
  activeVersion: row.active_version === null ? null : Number(row.active_version),
  version: Number(row.version),
  createdAt: iso(row.created_at)!,
  updatedAt: iso(row.updated_at)!,
});

/** Сценарий из базы проверяется заново: словарь мог измениться после сохранения. */
function specOf(value: unknown): ScenarioSpec | null {
  const parsed = parseScenario(value);
  return parsed.ok ? parsed.spec : null;
}

const RUN = `id, user_id, scenario_id, scenario_version, mode, event_key, conversation_id, step_key,
  data, lease_until, created_at`;
const toRun = (row: Row): ScenarioRun => ({
  id: String(row.id),
  userId: String(row.user_id),
  scenarioId: String(row.scenario_id),
  scenarioVersion: Number(row.scenario_version),
  mode: row.mode as RunMode,
  eventKey: String(row.event_key),
  conversationId: (row.conversation_id as string | null) ?? null,
  stepKey: (row.step_key as string | null) ?? null,
  data: row.data as RunData,
  createdAt: iso(row.created_at)!,
});

const ACTION = `id, user_id, agent_id, scenario_id, run_id, conversation_id, step_key, action, trial,
  status, details, target_url, target_ref, decision_until, decided_at, undo, undo_until, error_code,
  created_at`;
const toAction = (row: Row): AiAction => ({
  id: String(row.id),
  userId: String(row.user_id),
  agentId: (row.agent_id as string | null) ?? null,
  scenarioId: (row.scenario_id as string | null) ?? null,
  runId: (row.run_id as string | null) ?? null,
  conversationId: (row.conversation_id as string | null) ?? null,
  stepKey: (row.step_key as string | null) ?? null,
  action: String(row.action),
  trial: row.trial === true,
  status: row.status as ActionStatus,
  details: row.details as Record<string, unknown>,
  targetUrl: (row.target_url as string | null) ?? null,
  targetRef: (row.target_ref as string | null) ?? null,
  decisionUntil: iso(row.decision_until),
  decidedAt: iso(row.decided_at),
  undo: row.undo as AiAction['undo'],
  undoUntil: iso(row.undo_until),
  errorCode: (row.error_code as string | null) ?? null,
  createdAt: iso(row.created_at)!,
});

/** Дольше самой долгой отмены: пять обращений к Google по 20 секунд. */
const UNDO_LEASE_MS = 3 * 60_000;

const WRITE_EVERY_MS = 7 * 24 * 60 * 60_000;
/** $1 — владелец, $2 — агент, $3 — клиент (id посетителя), $4 — с какого момента. */
const WRITTEN_RECENTLY = `FROM ai_actions a JOIN bot_conversations c ON c.id = a.conversation_id
  WHERE a.user_id = $1 AND a.action = 'message.send' AND a.id <> $5
    AND (a.origin IN ('command', 'skill') OR a.details->>'event' = 'booking.missed')
    AND a.status IN ('running', 'done', 'unknown') AND a.created_at > $4::timestamptz
    AND c.solution_id = $2 AND c.visitor_id = $3`;

/** Визит для события «скоро визит». */
export interface UpcomingVisit {
  id: string;
  userId: string;
  solutionId: string;
  conversationId: string | null;
  customerName: string;
  customerContact: string | null;
  serviceName: string;
  startsAt: string;
}

export class ScenarioStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly clock: () => number = Date.now,
  ) {}

  private at(offsetMs = 0): string {
    return new Date(this.clock() + offsetMs).toISOString();
  }

  // ─── Сценарии и версии ─────────────────────────────────────────────────────────────────────

  /** Агент принадлежит владельцу — проверяет внешний ключ. */
  async create(
    input: NewVersion & { userId: string; agentId: string; source: ScenarioSource },
  ): Promise<Scenario> {
    const rows = await this.sql.query<Row>(
      `WITH created AS (
         INSERT INTO scenarios
           (id, user_id, agent_id, name, status, source, current_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'draft', $5, 1, $6::timestamptz, $6::timestamptz)
         RETURNING ${SCENARIO}
       ), first AS (
         INSERT INTO scenario_versions (scenario_id, number, spec, request, created_by, created_at)
         SELECT id, 1, $7::text::jsonb, $8, $9, $6::timestamptz FROM created
       )
       SELECT * FROM created`,
      [
        newId('sc'),
        input.userId,
        input.agentId,
        input.spec.name,
        input.source,
        this.at(),
        JSON.stringify(input.spec),
        input.request ?? null,
        input.createdBy,
      ],
    );
    return toScenario(rows[0]!);
  }

  async get(userId: string, id: string): Promise<Scenario | null> {
    const rows = await this.sql.query<Row>(
      `SELECT ${SCENARIO} FROM scenarios WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return rows[0] ? toScenario(rows[0]) : null;
  }

  async list(userId: string): Promise<Scenario[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${SCENARIO} FROM scenarios WHERE user_id = $1 ORDER BY created_at DESC, id LIMIT 200`,
      [userId],
    );
    return rows.map(toScenario);
  }

  /**
   * Что сделали сценарии за неделю: посчитанные строки, пробы не в счёт. Сценария нет в ответе —
   * ничего не было.
   */
  async week(userId: string): Promise<Map<string, WeekStats>> {
    const since = this.at(-7 * 24 * 60 * 60_000);
    const stats = new Map<string, WeekStats>();
    const of = (id: unknown) => {
      const found = stats.get(String(id)) ?? { runs: 0, done: 0, failed: 0 };
      stats.set(String(id), found);
      return found;
    };
    const runs = await this.sql.query<Row>(
      `SELECT scenario_id, count(*)::int AS runs FROM scenario_runs
        WHERE user_id = $1 AND mode = 'live' AND created_at >= $2::timestamptz
        GROUP BY scenario_id`,
      [userId, since],
    );
    for (const row of runs) of(row.scenario_id).runs = Number(row.runs);
    const actions = await this.sql.query<Row>(
      `SELECT scenario_id,
              (count(*) FILTER (WHERE status = 'done'))::int AS done,
              (count(*) FILTER (WHERE status IN ('failed', 'unknown')))::int AS failed
         FROM ai_actions
        WHERE user_id = $1 AND NOT trial AND scenario_id IS NOT NULL
          AND created_at >= $2::timestamptz
        GROUP BY scenario_id`,
      [userId, since],
    );
    for (const row of actions) {
      Object.assign(of(row.scenario_id), { done: Number(row.done), failed: Number(row.failed) });
    }
    return stats;
  }

  /** `null` — нет такой версии у владельца или её словаря больше нет. */
  async versionOf(userId: string, id: string, number: number): Promise<ScenarioVersion | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT v.number, v.spec, v.request, v.created_by, v.trial_passed_at
         FROM scenario_versions v JOIN scenarios s ON s.id = v.scenario_id
        WHERE v.scenario_id = $1 AND s.user_id = $2 AND v.number = $3::int`,
      [id, userId, number],
    );
    const spec = row && specOf(row.spec);
    if (!row || !spec) return null;
    return {
      number: Number(row.number),
      spec,
      request: (row.request as string | null) ?? null,
      createdBy: row.created_by as ScenarioVersion['createdBy'],
      trialPassedAt: iso(row.trial_passed_at),
    };
  }

  /** Новая версия. Включённая версия продолжает работать. `null` — сценарий уже изменили. */
  async addVersion(
    userId: string,
    id: string,
    expected: number,
    next: NewVersion,
  ): Promise<Scenario | null> {
    const rows = await this.sql.query<Row>(
      `WITH changed AS (
         UPDATE scenarios
            SET current_version = current_version + 1, name = $4, version = version + 1,
                updated_at = $5::timestamptz
          WHERE id = $1 AND user_id = $2 AND version = $3::int
          RETURNING ${SCENARIO}
       ), added AS (
         INSERT INTO scenario_versions (scenario_id, number, spec, request, created_by, created_at)
         SELECT id, current_version, $6::text::jsonb, $7, $8, $5::timestamptz FROM changed
       )
       SELECT * FROM changed`,
      [
        id,
        userId,
        expected,
        next.spec.name,
        this.at(),
        JSON.stringify(next.spec),
        next.request ?? null,
        next.createdBy,
      ],
    );
    return rows[0] ? toScenario(rows[0]) : null;
  }

  /** Проба этой версии прошла до конца. */
  async trialPassed(userId: string, id: string, number: number): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE scenario_versions v SET trial_passed_at = coalesce(trial_passed_at, $4::timestamptz)
         FROM scenarios s
        WHERE s.id = v.scenario_id AND s.user_id = $2 AND v.scenario_id = $1 AND v.number = $3::int
        RETURNING v.number`,
      [id, userId, number, this.at()],
    );
    return rows.length > 0;
  }

  /**
   * Включить версию, у которой прошла проба (3.2). `null` — пробы не было, версии нет или сценарий
   * уже изменили. Тариф и подключения проверяет вызывающий.
   */
  async enable(
    userId: string,
    id: string,
    expected: number,
    number: number,
  ): Promise<Scenario | null> {
    const rows = await this.sql.query<Row>(
      `UPDATE scenarios s
          SET status = 'active', paused_reason = NULL, active_version = v.number,
              active_event = v.spec #>> '{event,type}', next_fire_at = NULL,
              version = s.version + 1, updated_at = $5::timestamptz
         FROM scenario_versions v
        WHERE s.id = $1 AND s.user_id = $2 AND s.version = $3::int
          AND v.scenario_id = s.id AND v.number = $4::int AND v.trial_passed_at IS NOT NULL
        RETURNING ${SCENARIO.replace(/\w+/g, 's.$&')}`,
      [id, userId, expected, number, this.at()],
    );
    return rows[0] ? toScenario(rows[0]) : null;
  }

  /** Пауза работающего сценария. `false` — он уже не работает: второго уведомления не нужно. */
  async pause(userId: string, id: string, reason: PausedReason): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE scenarios
          SET status = 'paused', paused_reason = $3, next_fire_at = NULL, version = version + 1,
              updated_at = $4::timestamptz
        WHERE id = $1 AND user_id = $2 AND status = 'active' RETURNING id`,
      [id, userId, reason, this.at()],
    );
    return rows.length > 0;
  }

  /**
   * Удалить сценарий с версиями и запусками. Строки журнала остаются для счёта тарифа, но без
   * подробностей: в них имя и контакт клиента.
   */
  async remove(userId: string, id: string): Promise<boolean> {
    if (!(await this.get(userId, id))) return false;
    await this.forget(userId, { scenarioId: id });
    await this.sql.query(`DELETE FROM scenarios WHERE id = $1 AND user_id = $2`, [id, userId]);
    return true;
  }

  /**
   * Стереть подробности действий перед удалением сценария: после удаления связь обнуляется, и
   * найти эти строки уже нельзя. Ждавшее решения больше не выполнится. Удаление агента и разговора
   * делает то же самое само (builder/store.ts).
   */
  async forget(
    userId: string,
    of: { scenarioId: string } | { agentId: string } | { conversationId: string },
  ): Promise<number> {
    const [column, id] =
      'scenarioId' in of
        ? ['scenario_id', of.scenarioId]
        : 'agentId' in of
          ? ['agent_id', of.agentId]
          : ['conversation_id', of.conversationId];
    const rows = await this.sql.query(
      `UPDATE ai_actions
          SET details = '{}'::jsonb, target_url = NULL, target_ref = NULL,
              status = CASE WHEN status = 'waiting_owner' THEN 'expired' ELSE status END,
              updated_at = $3::timestamptz
        WHERE ${column} = $1 AND user_id = $2 RETURNING id`,
      [id, userId, this.at()],
    );
    return rows.length;
  }

  /** Работающие сценарии агента на это событие: самый ранний первым — он и ведёт разговор (2.4). */
  async matching(
    userId: string,
    agentId: string | null,
    event: string,
  ): Promise<Array<{ scenario: Scenario; spec: ScenarioSpec }>> {
    const rows = await this.sql.query<Row>(
      `SELECT ${SCENARIO.replace(/\w+/g, 's.$&')}, v.spec
         FROM scenarios s JOIN scenario_versions v
           ON v.scenario_id = s.id AND v.number = s.active_version
        WHERE s.user_id = $3 AND s.active_event = $2 AND s.status = 'active'
          AND ($1::text IS NULL OR s.agent_id = $1::text)
        ORDER BY s.created_at, s.id LIMIT 50`,
      [agentId, event, userId],
    );
    return rows.flatMap((row) => {
      const spec = specOf(row.spec);
      return spec ? [{ scenario: toScenario(row), spec }] : [];
    });
  }

  /**
   * Работающие сценарии по времени: срок наступил или ещё не назначен (`fireAt: null`) — после
   * включения и снятия с паузы.
   */
  async dueByTime(
    limit: number,
  ): Promise<Array<{ scenario: Scenario; spec: ScenarioSpec; fireAt: number | null }>> {
    const rows = await this.sql.query<Row>(
      `SELECT ${SCENARIO.replace(/\w+/g, 's.$&')}, s.next_fire_at, v.spec
         FROM scenarios s JOIN scenario_versions v
           ON v.scenario_id = s.id AND v.number = s.active_version
        WHERE s.status = 'active' AND s.active_event = 'time.scheduled'
          AND (s.next_fire_at IS NULL OR s.next_fire_at <= $1::timestamptz)
        ORDER BY s.next_fire_at NULLS FIRST, s.id LIMIT $2::int`,
      [this.at(), limit],
    );
    return rows.flatMap((row) => {
      const spec = specOf(row.spec);
      const fireAt = row.next_fire_at ? new Date(row.next_fire_at as string).getTime() : null;
      return spec ? [{ scenario: toScenario(row), spec, fireAt }] : [];
    });
  }

  /**
   * Записи, до которых осталось столько часов, сколько в сценарии «скоро визит», и запуска ещё нет.
   * Записались позже этого срока — не напоминаем: человек только что записался. Перенос — новая
   * строка, значит, и новый запуск. Ждёт решения об отмене или переносе — ждём и мы.
   */
  async upcomingVisits(
    limit: number,
  ): Promise<Array<{ scenario: Scenario; spec: ScenarioSpec; booking: UpcomingVisit }>> {
    const at = `b.starts_at - make_interval(hours => (v.spec->'event'->>'hoursBefore')::int)`;
    const rows = await this.sql.query<Row>(
      `SELECT ${SCENARIO.replace(/\w+/g, 's.$&')}, v.spec, b.id AS booking_id, b.conversation_id,
              b.customer_name, b.customer_contact, b.service_name, b.starts_at
         FROM scenarios s
         JOIN scenario_versions v ON v.scenario_id = s.id AND v.number = s.active_version
         JOIN agent_bookings b ON b.solution_id = s.agent_id AND b.user_id = s.user_id
        WHERE s.status = 'active' AND s.active_event = 'booking.upcoming'
          AND b.status = 'confirmed' AND b.pending_change IS NULL
          AND b.starts_at > $1::timestamptz AND b.starts_at < $1::timestamptz + interval '73 hours'
          AND ${at} <= $1::timestamptz AND ${at} > $1::timestamptz - interval '3 hours'
          AND b.created_at <= ${at}
          AND NOT EXISTS (SELECT 1 FROM scenario_runs r
                           WHERE r.scenario_id = s.id AND r.mode = 'live'
                             AND r.event_key = 'visit:' || b.id)
        ORDER BY b.starts_at, b.id, s.id LIMIT $2::int`,
      [this.at(), limit],
    );
    return rows.flatMap((row) => {
      const spec = specOf(row.spec);
      const scenario = toScenario(row);
      const booking = {
        id: row.booking_id as string,
        userId: scenario.userId,
        solutionId: scenario.agentId,
        conversationId: (row.conversation_id as string | null) ?? null,
        customerName: row.customer_name as string,
        customerContact: (row.customer_contact as string | null) ?? null,
        serviceName: row.service_name as string,
        startsAt: new Date(row.starts_at as string).toISOString(),
      };
      return spec ? [{ scenario, spec, booking }] : [];
    });
  }

  /** Следующий срок. Сценарий остановили или срок уже передвинули — ничего. */
  async scheduleNext(id: string, previous: number | null, next: number): Promise<void> {
    await this.sql.query(
      `UPDATE scenarios SET next_fire_at = $3::timestamptz
        WHERE id = $1 AND status = 'active' AND active_event = 'time.scheduled'
          AND next_fire_at IS NOT DISTINCT FROM $2::timestamptz`,
      [
        id,
        previous === null ? null : new Date(previous).toISOString(),
        new Date(next).toISOString(),
      ],
    );
  }

  // ─── Запуски ───────────────────────────────────────────────────────────────────────────────

  /** Записать событие. `null` — это событие сценарий уже получил. */
  async startRun(input: {
    userId: string;
    scenarioId: string;
    scenarioVersion: number;
    mode: RunMode;
    eventKey: string;
    conversationId?: string | null;
    data: RunData;
  }): Promise<ScenarioRun | null> {
    const rows = await this.sql.query<Row>(
      `INSERT INTO scenario_runs (id, user_id, scenario_id, scenario_version, mode, event_key,
         conversation_id, status, data, created_at, updated_at)
       VALUES ($1, $2, $3, $4::int, $5, $6, $7, 'queued', $8::text::jsonb, $9::timestamptz,
         $9::timestamptz)
       ON CONFLICT (scenario_id, mode, event_key) DO NOTHING RETURNING ${RUN}`,
      [
        newId('sr'),
        input.userId,
        input.scenarioId,
        input.scenarioVersion,
        input.mode,
        input.eventKey,
        input.conversationId ?? null,
        JSON.stringify(input.data),
        this.at(),
      ],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  /**
   * Взять запуски в работу: новые, дождавшиеся срока и брошенные (аренда истекла). Каждый достаётся
   * одному обработчику. `id` — взять именно этот, сразу после события.
   */
  async lease(limit: number, leaseMs: number, id: string | null = null): Promise<LeasedRun[]> {
    const rows = await this.sql.query<Row>(
      `UPDATE scenario_runs r
          SET attempts = CASE WHEN r.status = 'running' THEN r.attempts + 1 ELSE r.attempts END,
              status = 'running', lease_until = $2::timestamptz, wake_at = NULL,
              updated_at = $1::timestamptz
        WHERE r.id IN (
          SELECT id FROM scenario_runs
           WHERE ($4::text IS NULL OR id = $4::text)
             AND (status = 'queued'
               OR (status = 'running' AND lease_until < $1::timestamptz AND attempts < $5::int)
               OR (status LIKE 'waiting_%' AND wake_at <= $1::timestamptz))
           ORDER BY created_at LIMIT $3::int FOR UPDATE SKIP LOCKED)
        RETURNING ${RUN}`,
      [this.at(), this.at(leaseMs), limit, id, MAX_RUN_ATTEMPTS],
    );
    return rows
      .map((row) => ({ ...toRun(row), leaseUntil: iso(row.lease_until)! }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Запуски, которые раз за разом обрываются: закрыть и вернуть, чтобы сказать владельцу. */
  async closeStuck(limit: number): Promise<ScenarioRun[]> {
    const rows = await this.sql.query<Row>(
      `UPDATE scenario_runs
          SET status = 'failed', error_code = 'stuck', lease_until = NULL,
              finished_at = $1::timestamptz, updated_at = $1::timestamptz
        WHERE id IN (
          SELECT id FROM scenario_runs
           WHERE status = 'running' AND lease_until < $1::timestamptz AND attempts >= $2::int
           ORDER BY lease_until LIMIT $3::int FOR UPDATE SKIP LOCKED)
        RETURNING ${RUN}`,
      [this.at(), MAX_RUN_ATTEMPTS, limit],
    );
    for (const row of rows) await this.closeWaiting(String(row.id));
    return rows.map(toRun);
  }

  private async ifLeased(run: LeasedRun, set: string, params: unknown[]): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE scenario_runs SET ${set}, updated_at = $3::timestamptz
        WHERE id = $1 AND status = 'running' AND lease_until = $2::timestamptz RETURNING id`,
      [run.id, run.leaseUntil, this.at(), ...params],
    );
    return rows.length > 0;
  }

  /** Шаг завершён: сохранить место и поля, продлить аренду. `null` — аренда уже у другого. */
  async stepDone(
    run: LeasedRun,
    stepKey: string,
    data: RunData,
    leaseMs: number,
  ): Promise<LeasedRun | null> {
    const leaseUntil = this.at(leaseMs);
    const kept = await this.ifLeased(
      run,
      `step_key = $4, data = $5::text::jsonb, lease_until = $6::timestamptz, attempts = 0`,
      [stepKey, JSON.stringify(data), leaseUntil],
    );
    return kept ? { ...run, stepKey, data, leaseUntil } : null;
  }

  /** Ждать клиента, владельца или времени. `wakeAt` — когда проверить самому. */
  async wait(
    run: LeasedRun,
    status: RunWaiting,
    wakeAt: string,
    data: RunData = run.data,
  ): Promise<boolean> {
    return this.ifLeased(
      run,
      `status = $4, wake_at = $5::timestamptz, data = $6::text::jsonb, lease_until = NULL,
       attempts = 0`,
      [status, wakeAt, JSON.stringify(data)],
    );
  }

  /** Запуск, который сейчас спрашивает клиента этого разговора; сценарий на паузе не спрашивает. */
  async asking(userId: string, agentId: string, conversationId: string): Promise<AskingRun | null> {
    const rows = await this.sql.query<Row>(
      `SELECT ${RUN.replace(/\w+/g, 'r.$&')}, v.spec
         FROM scenario_runs r
         JOIN scenarios s ON s.id = r.scenario_id AND s.status = 'active' AND s.agent_id = $3
         JOIN scenario_versions v
           ON v.scenario_id = r.scenario_id AND v.number = r.scenario_version
        WHERE r.conversation_id = $1 AND r.user_id = $2 AND r.status = 'waiting_customer'
          AND r.wake_at > $4::timestamptz
        ORDER BY r.created_at, s.created_at, s.id LIMIT 1`,
      [conversationId, userId, agentId, this.at()],
    );
    const spec = rows[0] && specOf(rows[0].spec);
    if (!spec) return null;
    const run = toRun(rows[0]!);
    const next = nextStep(spec, run.stepKey, run.data);
    if (next.kind === 'done' || next.step.do !== 'ask') return null;
    return { ...run, step: next.step.step };
  }

  /** Заявки с формы, которые ждут клиента в чате этого агента: новые первыми. */
  async waitingLeads(
    userId: string,
    agentId: string,
  ): Promise<Array<{ eventKey: string; data: RunData }>> {
    const rows = await this.sql.query<{ eventKey: string; data: RunData }>(
      `SELECT r.event_key AS "eventKey", r.data
         FROM scenario_runs r
         JOIN scenarios s ON s.id = r.scenario_id AND s.status = 'active' AND s.agent_id = $2
        WHERE r.user_id = $1 AND r.status = 'waiting_customer' AND r.conversation_id IS NULL
          AND r.wake_at > $3::timestamptz
        ORDER BY r.created_at DESC LIMIT 500`,
      [userId, agentId, this.at()],
    );
    return rows;
  }

  /**
   * Клиент заявки пришёл в этот разговор. Одну заявку могут ждать несколько сценариев — связываем
   * их все. `false` — заявка уже в другом разговоре или этот занят другой заявкой.
   */
  async joinChat(
    {
      userId,
      agentId,
      conversationId,
    }: { userId: string; agentId: string; conversationId: string },
    eventKey: string,
  ): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE scenario_runs r SET conversation_id = $4, updated_at = $5::timestamptz
         FROM scenarios s
        WHERE s.id = r.scenario_id AND s.agent_id = $2
          AND r.user_id = $1 AND r.event_key = $3 AND r.status = 'waiting_customer'
          AND r.conversation_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM scenario_runs other
             WHERE other.conversation_id = $4 AND other.status = 'waiting_customer'
               AND other.event_key LIKE 'form:%' AND other.event_key <> $3)
        RETURNING r.id`,
      [userId, agentId, eventKey, conversationId, this.at()],
    );
    return rows.length > 0;
  }

  /**
   * Клиент ответил: сохранить поля; узнали всё — продолжить. `false` — уже не ждём или поля тем
   * временем изменились (`before` — какими их прочитали): чужой ответ не затираем.
   */
  async answered(
    runId: string,
    before: RunData,
    data: RunData,
    complete: boolean,
  ): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE scenario_runs
          SET data = $2::text::jsonb, status = CASE WHEN $3::boolean THEN 'queued' ELSE status END,
              wake_at = CASE WHEN $3::boolean THEN NULL ELSE wake_at END,
              updated_at = $4::timestamptz
        WHERE id = $1 AND status = 'waiting_customer' AND data = $5::text::jsonb
        RETURNING id`,
      [runId, JSON.stringify(data), complete, this.at(), JSON.stringify(before)],
    );
    return rows.length > 0;
  }

  /** Завершить запуск. Действия, которые в нём так и не начали, больше не ждут. */
  async finish(
    run: LeasedRun,
    status: RunFinal,
    errorCode: string | null = null,
  ): Promise<boolean> {
    const finished = await this.ifLeased(
      run,
      `status = $4, error_code = $5, lease_until = NULL, finished_at = $3::timestamptz`,
      [status, errorCode],
    );
    if (finished) await this.closeWaiting(run.id);
    return finished;
  }

  private async closeWaiting(runId: string): Promise<void> {
    await this.sql.query(
      `UPDATE ai_actions SET status = 'expired', updated_at = $2::timestamptz
        WHERE run_id = $1 AND status = 'waiting_owner'`,
      [runId, this.at()],
    );
  }

  async run(
    userId: string,
    id: string,
  ): Promise<{ status: string; errorCode: string | null } | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT status, error_code FROM scenario_runs WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return row
      ? { status: String(row.status), errorCode: (row.error_code as string | null) ?? null }
      : null;
  }

  /** Приходило ли сценарию событие с этим ключом. */
  async eventSeen(scenarioId: string, eventKey: string): Promise<boolean> {
    const rows = await this.sql.query(
      `SELECT 1 FROM scenario_runs WHERE scenario_id = $1 AND mode = 'live' AND event_key = $2`,
      [scenarioId, eventKey],
    );
    return rows.length > 0;
  }

  /** Заявок с форм сайта за `[from, to)`: одна заявка в нескольких сценариях — одна. */
  async formLeads(
    userId: string,
    from: string,
    to: string,
    agentId: string | null = null,
  ): Promise<number> {
    const [row] = await this.sql.query<Row>(
      `SELECT count(DISTINCT r.event_key) AS count
         FROM scenario_runs r JOIN scenarios s ON s.id = r.scenario_id
        WHERE r.user_id = $1 AND r.mode = 'live' AND r.event_key LIKE 'form:%'
          AND r.created_at >= $2::timestamptz AND r.created_at < $3::timestamptz
          AND ($4::text IS NULL OR s.agent_id = $4::text)`,
      [userId, from, to, agentId],
    );
    return Number(row?.count ?? 0);
  }

  /** Действий, которые считаются в предел (9.3), с начала месяца по UTC. */
  async actionsThisMonth(userId: string): Promise<number> {
    const [row] = await this.sql.query<Row>(
      `SELECT count(*) AS count FROM ai_actions
        WHERE user_id = $1 AND counted AND created_at >= $2::timestamptz`,
      [userId, `${this.at().slice(0, 7)}-01T00:00:00.000Z`],
    );
    return Number(row?.count ?? 0);
  }

  /** Готовых ответов и сообщений аккаунта за сутки, вместе с пробами. */
  async repliesToday(userId: string): Promise<number> {
    const [row] = await this.sql.query<Row>(
      `SELECT count(*) AS count FROM ai_actions
        WHERE user_id = $1 AND action IN ('reply.draft', 'message.send') AND created_at > $2::timestamptz`,
      [userId, this.at(-24 * 60 * 60_000)],
    );
    return Number(row?.count ?? 0);
  }

  /** Проб аккаунта за сутки. */
  async trialsToday(userId: string): Promise<number> {
    const [row] = await this.sql.query<Row>(
      `SELECT count(*) AS count FROM scenario_runs
        WHERE user_id = $1 AND mode = 'trial' AND created_at > $2::timestamptz`,
      [userId, this.at(-24 * 60 * 60_000)],
    );
    return Number(row?.count ?? 0);
  }

  /** Дождались: клиент ответил или владелец решил. `false` — запуск ничего такого не ждёт. */
  async wake(runId: string, from: RunWaiting): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE scenario_runs SET status = 'queued', wake_at = NULL, updated_at = $3::timestamptz
        WHERE id = $1 AND status = $2 RETURNING id`,
      [runId, from, this.at()],
    );
    return rows.length > 0;
  }

  // ─── Журнал действий ───────────────────────────────────────────────────────────────────────

  /**
   * Строка журнала перед действием. Этот шаг уже начинали — прежняя строка и `created: false`: по её
   * состоянию видно, сделано ли действие. `decisionUntil` — сначала спросить владельца.
   */
  async beginAction(input: {
    run: ScenarioRun;
    agentId: string;
    stepKey: string;
    action: ActionId;
    details: Record<string, unknown>;
    decisionUntil?: string;
  }): Promise<{ action: AiAction; created: boolean }> {
    const { run } = input;
    const rows = await this.sql.query<Row>(
      `INSERT INTO ai_actions (id, user_id, agent_id, scenario_id, run_id, conversation_id, origin,
         step_key, action, trial, status, details, decision_until, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'scenario', $7, $8, $9::boolean, $10, $11::text::jsonb,
         $12::timestamptz, $13::timestamptz, $13::timestamptz)
       ON CONFLICT (run_id, step_key) WHERE run_id IS NOT NULL AND step_key IS NOT NULL
       DO NOTHING RETURNING ${ACTION}`,
      [
        newId('ac'),
        run.userId,
        input.agentId,
        run.scenarioId,
        run.id,
        run.conversationId,
        input.stepKey,
        input.action,
        run.mode === 'trial',
        input.decisionUntil ? 'waiting_owner' : 'running',
        detailsJson(input.details),
        input.decisionUntil ?? null,
        this.at(),
      ],
    );
    if (rows[0]) return { action: toAction(rows[0]), created: true };
    const [before] = await this.sql.query<Row>(
      `SELECT ${ACTION} FROM ai_actions WHERE run_id = $1 AND step_key = $2`,
      [run.id, input.stepKey],
    );
    if (!before) throw new Error('scenario run is gone');
    return { action: toAction(before), created: false };
  }

  /** Номер одной команды «напиши всем»: по нему видно, что ушло вместе. */
  newBatch(): string {
    return newId('ab');
  }

  /** Писали ли человеку по команде владельца за последние 7 дней (docs/CORE_V3.md, 5.2). */
  async writtenRecently(
    userId: string,
    agentId: string,
    visitorId: string,
    except: string | null = null,
  ): Promise<boolean> {
    const rows = await this.sql.query(`SELECT 1 ${WRITTEN_RECENTLY} LIMIT 1`, [
      userId,
      agentId,
      visitorId,
      this.at(-WRITE_EVERY_MS),
      except ?? '',
    ]);
    return rows.length > 0;
  }

  /**
   * Строка журнала до отправки сообщения клиенту по команде владельца. `null` — этому человеку за
   * неделю уже писали: второй раз не отправляем.
   */
  async startMessage(input: {
    userId: string;
    agentId: string;
    conversationId: string;
    visitorId: string;
    batchId: string;
    details: Record<string, unknown>;
  }): Promise<string | null> {
    const id = newId('ac');
    const rows = await this.sql.query(
      `INSERT INTO ai_actions (id, user_id, agent_id, conversation_id, origin, batch_id, action,
         status, details, created_at, updated_at)
       SELECT $5, $1, $2, $6, 'command', $7, 'message.send', 'running', $8::text::jsonb,
              $9::timestamptz, $9::timestamptz
        WHERE NOT EXISTS (SELECT 1 ${WRITTEN_RECENTLY})
       RETURNING id`,
      [
        input.userId,
        input.agentId,
        input.visitorId,
        this.at(-WRITE_EVERY_MS),
        id,
        input.conversationId,
        input.batchId,
        detailsJson(input.details),
        this.at(),
      ],
    );
    return rows.length > 0 ? id : null;
  }

  /**
   * Сервер остановился во время отправки по команде: дошло ли, неизвестно. Сделку в CRM доводит
   * skills/crm-sync.ts: её можно найти по метке и создать ещё раз.
   */
  async closeInterruptedMessages(): Promise<void> {
    await this.sql.query(
      `UPDATE ai_actions SET status = 'unknown', updated_at = $1::timestamptz
        WHERE origin IN ('command', 'skill') AND status = 'running' AND updated_at < $2::timestamptz
          AND action <> 'record.create_external'`,
      [this.at(), this.at(-15 * 60_000)],
    );
  }

  /**
   * Итог действия. Засчитывается в тариф только удавшееся и не проба. `false` — итог уже записан.
   * `unknown` потом можно уточнить: сделано или нет. Сценарий тем временем удалили — подробности
   * обратно не записываются.
   */
  async settleAction(id: string, outcome: ActionOutcome, counted = false): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE ai_actions
          SET status = $2,
              details = CASE WHEN scenario_id IS NULL THEN details
                             ELSE coalesce($3::text::jsonb, details) END,
              target_url = CASE WHEN scenario_id IS NULL THEN NULL ELSE coalesce($4, target_url) END,
              target_ref = CASE WHEN scenario_id IS NULL THEN NULL ELSE coalesce($5, target_ref) END,
              undo = $6, undo_until = $7::timestamptz, error_code = $8,
              counted = $9::boolean AND NOT trial AND $2 = 'done', updated_at = $10::timestamptz
        WHERE id = $1 AND status IN ('running', 'unknown') RETURNING id`,
      [
        id,
        outcome.status,
        outcome.details ? detailsJson(outcome.details) : null,
        outcome.targetUrl ?? null,
        outcome.targetRef ?? null,
        outcome.undo?.kind ?? 'none',
        outcome.undo?.until ?? null,
        outcome.errorCode ?? null,
        counted,
        this.at(),
      ],
    );
    return rows.length > 0;
  }

  /**
   * Решение владельца. `null` — решать нечего: чужое, уже решено или срок прошёл. Согласие только
   * разрешает действие (`isPermitted`); начинает его исполнитель через `startAction`.
   */
  async decide(userId: string, id: string, approved: boolean): Promise<AiAction | null> {
    const rows = await this.sql.query<Row>(
      `UPDATE ai_actions SET status = $3, decided_at = $4::timestamptz, updated_at = $4::timestamptz
        WHERE id = $1 AND user_id = $2 AND status = 'waiting_owner' AND decided_at IS NULL
          AND origin <> 'skill'
          AND decision_until > $4::timestamptz
        RETURNING ${ACTION}`,
      [id, userId, approved ? 'waiting_owner' : 'declined', this.at()],
    );
    return rows[0] ? toAction(rows[0]) : null;
  }

  /** Начать разрешённое действие: сразу после этого — вызов сервиса. `false` — его уже начали. */
  async startAction(id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE ai_actions SET status = 'running', updated_at = $2::timestamptz
        WHERE id = $1 AND status = 'waiting_owner' AND decided_at IS NOT NULL RETURNING id`,
      [id, this.at()],
    );
    return rows.length > 0;
  }

  /** Дополнить подробности начатого действия: готовый текст не пишем второй раз. */
  async noteAction(id: string, details: Record<string, unknown>): Promise<void> {
    await this.sql.query(
      `UPDATE ai_actions SET details = details || $2::text::jsonb, updated_at = $3::timestamptz
        WHERE id = $1 AND status = 'running' AND scenario_id IS NOT NULL`,
      [id, detailsJson(details), this.at()],
    );
  }

  /** Сервис точно ничего не сделал и позже может сделать: вернуть в «разрешено, не начато». */
  async postponeAction(id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE ai_actions
          SET status = 'waiting_owner', decided_at = coalesce(decided_at, $2::timestamptz),
              decision_until = coalesce(decision_until, $2::timestamptz),
              updated_at = $2::timestamptz
        WHERE id = $1 AND status = 'running' RETURNING id`,
      [id, this.at()],
    );
    return rows.length > 0;
  }

  /** Владелец не ответил вовремя: действие уже не выполняется. */
  async expireActions(limit: number): Promise<AiAction[]> {
    const rows = await this.sql.query<Row>(
      `UPDATE ai_actions SET status = 'expired', updated_at = $1::timestamptz
        WHERE id IN (
          SELECT id FROM ai_actions
           WHERE status = 'waiting_owner' AND decided_at IS NULL
             AND decision_until <= $1::timestamptz
           ORDER BY decision_until LIMIT $2::int FOR UPDATE SKIP LOCKED)
        RETURNING ${ACTION}`,
      [this.at(), limit],
    );
    return rows.map(toAction);
  }

  async action(userId: string, id: string): Promise<AiAction | null> {
    const rows = await this.sql.query<Row>(
      `SELECT ${ACTION} FROM ai_actions WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return rows[0] ? toAction(rows[0]) : null;
  }

  /** Действия запуска по порядку: из них складывается итог пробы. */
  async actionsOf(runId: string): Promise<AiAction[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${ACTION} FROM ai_actions WHERE run_id = $1 ORDER BY created_at, id LIMIT 200`,
      [runId],
    );
    return rows.map(toAction);
  }

  /**
   * Занять отмену до обращения к Google или CRM. Два нажатия сразу нашли бы одну и ту же строку
   * таблицы и удалили бы по номеру: второе — уже соседнюю. Поэтому и отмены разных строк одного
   * сценария идут по одной. Отметка живёт `UNDO_LEASE_MS`: сервер упал — отмену можно повторить.
   */
  async claimUndo(userId: string, id: string): Promise<'claimed' | 'busy' | 'not_available'> {
    const claimed = await this.sql.query<Row>(
      `UPDATE ai_actions
          SET details = details || jsonb_build_object('undoing', $4::text),
              updated_at = $3::timestamptz
        WHERE id = $1 AND user_id = $2 AND status = 'done' AND undo <> 'none'
          AND undo_until > $3::timestamptz
          AND coalesce((details->>'undoing')::timestamptz <= $3::timestamptz, true)
        RETURNING scenario_id`,
      [id, userId, this.at(), this.at(UNDO_LEASE_MS)],
    );
    if (!claimed[0]) {
      const action = await this.action(userId, id);
      return action?.status === 'done' && action.details.undoing ? 'busy' : 'not_available';
    }
    // Своя отметка уже видна всем: из двух одновременных отмен хотя бы одна увидит другую.
    const others = await this.sql.query<Row>(
      `SELECT id FROM ai_actions
        WHERE user_id = $1 AND scenario_id = $2 AND id <> $3 AND status = 'done'
          AND (details->>'undoing')::timestamptz > $4::timestamptz LIMIT 1`,
      [userId, claimed[0].scenario_id, id, this.at()],
    );
    if (others.length === 0) return 'claimed';
    await this.releaseUndo(userId, id);
    return 'busy';
  }

  /** Не отменили: строку меняли или сервис не ответил. Можно пробовать снова. */
  async releaseUndo(userId: string, id: string): Promise<void> {
    await this.sql.query(
      `UPDATE ai_actions SET details = details - 'undoing', updated_at = $3::timestamptz
        WHERE id = $1 AND user_id = $2 AND status = 'done'`,
      [id, userId, this.at()],
    );
  }

  /** Отменено. Срок проверен, когда отмену заняли (`claimUndo`). `false` — уже отменили. */
  async undone(userId: string, id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE ai_actions
          SET status = 'undone', undone_at = $3::timestamptz, counted = false,
              details = details - 'undoing', updated_at = $3::timestamptz
        WHERE id = $1 AND user_id = $2 AND status = 'done' AND undo <> 'none' RETURNING id`,
      [id, userId, this.at()],
    );
    return rows.length > 0;
  }

  /**
   * Журнал владельца, новые первыми. `before` — момент и id последней показанной строки. Этапы сделок
   * сюда не попадают: их история — в самой сделке. Из текстов «Кому написать сегодня» — только ушедшие:
   * решают их в боте.
   */
  async journal(
    userId: string,
    options: {
      limit: number;
      scenarioId?: string;
      waiting?: boolean;
      before?: { createdAt: string; id: string };
    },
  ): Promise<AiAction[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${ACTION} FROM ai_actions
        WHERE user_id = $1 AND ($3::text IS NULL OR scenario_id = $3::text)
          AND action NOT LIKE 'deal.%'
          AND (origin <> 'skill' OR status IN ('done', 'failed', 'unknown'))
          AND (NOT $4::boolean OR (status = 'waiting_owner' AND decided_at IS NULL))
          AND ($5::text IS NULL
            OR (date_trunc('milliseconds', created_at), id) < ($5::text::timestamptz, $6::text))
        ORDER BY date_trunc('milliseconds', created_at) DESC, id DESC LIMIT $2::int`,
      [
        userId,
        options.limit,
        options.scenarioId ?? null,
        options.waiting ?? false,
        options.before?.createdAt ?? null,
        options.before?.id ?? '',
      ],
    );
    return rows.map(toAction);
  }

  /**
   * Срок хранения (раздел 6): завершённые запуски — 30 дней, подробности действий — 180. Строка
   * действия остаётся: по ней считается тариф.
   */
  async purge(): Promise<{ runs: number; actions: number }> {
    const day = 24 * 60 * 60_000;
    const runs = await this.sql.query(
      `DELETE FROM scenario_runs WHERE finished_at < $1::timestamptz RETURNING id`,
      [this.at(-RUN_DATA_DAYS * day)],
    );
    const actions = await this.sql.query(
      `UPDATE ai_actions SET details = '{}'::jsonb, target_url = NULL, target_ref = NULL
        WHERE created_at < $1::timestamptz
          AND (details <> '{}'::jsonb OR target_url IS NOT NULL OR target_ref IS NOT NULL)
        RETURNING id`,
      [this.at(-ACTION_DETAILS_DAYS * day)],
    );
    return { runs: runs.length, actions: actions.length };
  }
}
