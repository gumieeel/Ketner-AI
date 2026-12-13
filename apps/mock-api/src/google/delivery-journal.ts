/**
 * Журнал доставки заявок в Google Таблицу (docs/STAGE_F_SHEETS.md, раздел 5.2): исполнение
 * `kind = 'delivery'` на заявку и эффект `sheet.append_row` с машиной состояний базы
 * (триггер `execution_effects_guard`, миграция 0015):
 *
 *   reserved → dispatched → committed | failed (provider_rejected) | unknown
 *   reserved → failed (before_dispatch)
 *   unknown  → committed (resolved_by) | failed (reconciled_not_done)
 *   failed   → reserved (attempts + 1, не больше 4)
 *
 * `unknown → reserved` база не разрешает: у `values.append` нет ключа идемпотентности, неясный
 * исход сначала сверяется по колонке «ID заявки». После 4 попыток — новый шаг
 * `sheet_append_r<n>` (n ≤ 5) по кнопке «повторить».
 *
 * Каждый переход — условный: он проходит, только если шаг всё ещё в том состоянии, в котором его
 * прочитали (статус и номер попытки). Два процесса не выполнят один шаг дважды.
 *
 * В `result_meta` — только коды (`{ http, rows }` или `{ code, retry }`), без данных заявки.
 */

import { randomUUID } from 'node:crypto';
import type { SqlRunner } from '../code/postgres-driver.js';

export const DELIVERY_ACTION = 'sheet.append_row';
export const DELIVERY_STEP = 'sheet_append';

/**
 * Вид доставки: действие шага, ключ первого шага и приставки id исполнения и ключа идемпотентности.
 * Журнал один и тот же для Таблицы и шаблонов n8n (docs/N8N_TEMPLATES.md, 4.2); каждый экземпляр
 * журнала видит только шаги своего действия.
 *
 * «Предмет» доставки (`subject`): у Таблицы — id заявки, у шаблона n8n — `<deploymentId>:<leadId>`
 * (одна заявка — по исполнению на каждый включённый шаблон). В `DeliveryEffect.leadId` — предмет.
 */
export interface DeliveryShape {
  /** Действие шага по умолчанию (если `start` не задал своё). */
  action: string;
  step: string;
  executionPrefix: string;
  idempotencyPrefix: string;
  /** Все действия, шаги которых видит этот журнал; нет — только `action`. */
  actions?: readonly string[];
  /**
   * Действия без сверки: неясный исход не берётся обходом и ждёт решения владельца (у `gmail.send`
   * нет чтения — N8N_GOOGLE_TEMPLATES, 4).
   */
  noReconcile?: readonly string[];
  /**
   * Вид исполнения и его триггер. Нет — доставка заявки (`delivery`, `lead_created`, ссылка
   * `lead:<id>`). Записи агента-работника (docs/AGENT_WORKER_V1.md, 7) — `booking`,
   * `booking_event`, ссылка `booking:<id>`: такого триггера нет в COUNTED_TRIGGERS.
   */
  execution?: { kind: 'booking'; triggerKind: 'booking_event'; refPrefix: 'booking:' };
}

export const SHEET_DELIVERY: DeliveryShape = {
  action: DELIVERY_ACTION,
  step: DELIVERY_STEP,
  executionPrefix: 'delivery:',
  idempotencyPrefix: 'sheet:',
};

/** Письмо клиенту по шаблону Gmail (docs/N8N_GOOGLE_TEMPLATES.md, 4). */
export const MESSAGE_SEND_ACTION = 'message.send';

/**
 * Шаблоны n8n (docs/N8N_TEMPLATES.md, 4.2): ключ идемпотентности `n8n:<шаблон>:<заявка>`. Запись во
 * внешний сервис — `record.create_external`; письмо Gmail — `message.send`, без сверки.
 */
export const N8N_DELIVERY: DeliveryShape = {
  action: 'record.create_external',
  step: 'n8n_run',
  executionPrefix: 'n8n:',
  idempotencyPrefix: 'n8n:',
  actions: ['record.create_external', MESSAGE_SEND_ACTION],
  noReconcile: [MESSAGE_SEND_ACTION],
};

const actionsOf = (shape: DeliveryShape) => shape.actions ?? [shape.action];
/** Попыток одного шага — столько разрешает база. */
export const MAX_ATTEMPTS = 4;
/** Ручных повторов после 4 неудачных попыток. */
export const MAX_MANUAL_STEPS = 5;
/** Аренда шага: столько один процесс держит его за собой. */
export const LEASE_MS = 2 * 60_000;
/** Паузы перед повтором после попытки 1, 2, 3. */
export const RETRY_PAUSES_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;

export type DeliveryStatus = 'reserved' | 'dispatched' | 'committed' | 'failed' | 'unknown';

export interface DeliveryMeta {
  http?: number;
  rows?: number;
  /** Код сбоя: `http_5xx`, `quota`, `invalid_grant`, `not_found`, `trashed`, … */
  code?: string;
  /** Повторять ли автоматически (временный сбой). */
  retry?: boolean;
}

export interface DeliveryEffect {
  executionId: string;
  userId: string;
  solutionId: string | null;
  /** Предмет доставки: id заявки (Таблица) или `<deploymentId>:<leadId>` (шаблон n8n). */
  leadId: string;
  stepKey: string;
  status: DeliveryStatus;
  attempts: number;
  leaseExpiresAt: string | null;
  finishedAt: string | null;
  resultMeta: DeliveryMeta;
  /** Id созданной записи у сервиса (страница Notion, диапазон Таблицы), если он его дал. */
  resultRef?: string | null;
  /** Действие шага (`sheet.append_row`, `record.create_external`, `message.send`). */
  action?: string;
}

/**
 * Ограничения отправки писем у агента (docs/N8N_GOOGLE_TEMPLATES.md, 4.1). В счёт идут шаги
 * `message.send` агента в `dispatched`, `committed` и `unknown` — письмо ушло или могло уйти.
 */
export interface SendLimits {
  solutionId: string;
  /** Адрес получателя этого шага, нормализованный (нижний регистр, без пробелов по краям). */
  recipient: string;
  /** Письма на этот адрес позже этого момента идут в счёт (скользящие 24 часа). */
  recipientSince: number;
  /** Начало календарных суток владельца. */
  daySince: number;
  dailyLimit: number;
}

export type SendLimitCode = 'recipient_recent' | 'daily_limit';

export type LimitedDispatch =
  | { kind: 'dispatched'; effect: DeliveryEffect }
  /** Лимит: шаг уже записан как сбой до отправки с этим кодом. */
  | { kind: 'limited'; code: SendLimitCode; effect: DeliveryEffect | null }
  /** Шаг уже не в том состоянии (взял другой процесс) или записан сбой — делать больше нечего. */
  | { kind: 'lost' };

/** Транзакция для проверки лимитов и отправки под одной блокировкой. */
export type SqlTransaction = <T>(run: (tx: SqlRunner) => Promise<T>) => Promise<T>;

export const deliveryExecutionId = (subject: string, shape: DeliveryShape = SHEET_DELIVERY) =>
  `${shape.executionPrefix}${subject}`;

/** Ключ следующего шага после `stepKey` (`sheet_append` → `sheet_append_r1` → …). */
export function nextStepKey(stepKey: string, shape: DeliveryShape = SHEET_DELIVERY): string | null {
  const match = new RegExp(`^${shape.step}(?:_r(\\d+))?$`).exec(stepKey);
  if (!match) return null;
  const n = match[1] ? Number(match[1]) + 1 : 1;
  return n <= MAX_MANUAL_STEPS ? `${shape.step}_r${n}` : null;
}

/** Окончательный ли это сбой (автоматических повторов больше не будет). */
export function isFinalFailure(effect: Pick<DeliveryEffect, 'attempts' | 'resultMeta'>): boolean {
  return effect.resultMeta.retry !== true || effect.attempts >= MAX_ATTEMPTS;
}

export interface DeliveryJournal {
  /**
   * Исполнение и первый шаг (`reserved`). Повтор для того же предмета — `created: false`.
   * `subject` — предмет доставки; нет — id заявки.
   */
  start(input: {
    userId: string;
    solutionId: string;
    leadId: string;
    subject?: string;
    /** Действие шага; нет — действие журнала по умолчанию. */
    action?: string;
    /** Кто разрешил (`execution_effects.authorized_by`); нет — `risk_low`. */
    authorizedBy?: string;
  }): Promise<{ created: boolean; effect: DeliveryEffect | null }>;
  /** Последний шаг заявки. */
  latest(userId: string, leadId: string): Promise<DeliveryEffect | null>;
  /** Последние шаги заявок аккаунта. */
  latestFor(userId: string, leadIds: string[]): Promise<Map<string, DeliveryEffect>>;
  /** Заявки аккаунта, у которых последний шаг — сбой (для «дописать пропущенные»), старые первыми. */
  failed(userId: string, limit: number): Promise<DeliveryEffect[]>;
  /** Перед запросом к Google: `reserved → dispatched`. */
  dispatch(effect: DeliveryEffect): Promise<DeliveryEffect | null>;
  /**
   * Письмо: проверка лимитов и `reserved → dispatched` под блокировкой агента, в одной транзакции —
   * две одновременные заявки на один адрес не уйдут обе. Лимит — сбой до отправки с его кодом.
   */
  dispatchLimited(effect: DeliveryEffect, limits: SendLimits): Promise<LimitedDispatch>;
  /** `dispatched → committed` или, со сверкой, `unknown → committed`. */
  commit(
    effect: DeliveryEffect,
    resultRef: string,
    meta: DeliveryMeta,
    resolvedBy?: string,
  ): Promise<DeliveryEffect | null>;
  /**
   * Сбой: из `reserved` — до отправки, из `dispatched` — отказ Google, из `unknown` (со сверкой) —
   * «не записано».
   */
  fail(
    effect: DeliveryEffect,
    meta: DeliveryMeta,
    resolvedBy?: string,
  ): Promise<DeliveryEffect | null>;
  /** Ответа нет после отправки: `dispatched → unknown`. */
  markUnknown(effect: DeliveryEffect): Promise<DeliveryEffect | null>;
  /** Повтор того же шага: `failed → reserved`, попытка + 1 (не больше 4). */
  retry(effect: DeliveryEffect): Promise<DeliveryEffect | null>;
  /** Новый шаг после 4 попыток (кнопка «повторить»). */
  newStep(effect: DeliveryEffect, stepKey: string): Promise<DeliveryEffect | null>;
  /** Шаг `reserved` с истёкшей арендой — новая аренда (процесс, державший шаг, умер до отправки). */
  renewLease(effect: DeliveryEffect): Promise<DeliveryEffect | null>;
  /**
   * Шаги, которые пора продолжить: аренда истекла (`reserved` / `dispatched`), исход неизвестен
   * (`unknown`), временный сбой и пауза прошла (`failed`, попыток меньше 4).
   */
  due(now: number, limit: number): Promise<DeliveryEffect[]>;
}

function pauseAfter(attempts: number): number {
  return RETRY_PAUSES_MS[Math.min(attempts, RETRY_PAUSES_MS.length) - 1] ?? RETRY_PAUSES_MS[0];
}

// ─── Память ────────────────────────────────────────────────────────────────────────────────

interface MemoryExecution {
  id: string;
  userId: string;
  solutionId: string;
  leadId: string;
  status: 'running' | 'succeeded' | 'failed';
  steps: string[];
  action: string;
  authorizedBy: string;
}

type MemoryEffect = DeliveryEffect & {
  reservedAt: number;
  dispatchedAt?: number;
  /** Адрес письма — только в памяти, для лимитов (в базе — из заявки). */
  recipient?: string;
};

export class MemoryDeliveryJournal implements DeliveryJournal {
  readonly executions = new Map<string, MemoryExecution>();
  readonly effects = new Map<string, MemoryEffect>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly shape: DeliveryShape = SHEET_DELIVERY,
  ) {}

  private key(executionId: string, stepKey: string) {
    return `${executionId}\u0000${stepKey}`;
  }

  private copy(effect: DeliveryEffect): DeliveryEffect {
    const {
      reservedAt: _at,
      dispatchedAt: _dispatched,
      recipient: _recipient,
      ...rest
    } = effect as MemoryEffect;
    return { ...rest, resultMeta: { ...rest.resultMeta } };
  }

  private lease(): string {
    return new Date(this.now() + LEASE_MS).toISOString();
  }

  private reserve(execution: MemoryExecution, stepKey: string): DeliveryEffect {
    const effect = {
      executionId: execution.id,
      userId: execution.userId,
      solutionId: execution.solutionId,
      leadId: execution.leadId,
      stepKey,
      status: 'reserved' as const,
      attempts: 1,
      leaseExpiresAt: this.lease(),
      finishedAt: null,
      resultMeta: {},
      action: execution.action,
      reservedAt: this.now(),
    };
    this.effects.set(this.key(execution.id, stepKey), effect);
    execution.steps.push(stepKey);
    execution.status = 'running';
    return this.copy(effect);
  }

  /** Текущий шаг, если он в ожидаемом состоянии. */
  private current(expected: DeliveryEffect, statuses: DeliveryStatus[]) {
    const effect = this.effects.get(this.key(expected.executionId, expected.stepKey));
    if (!effect || effect.userId !== expected.userId) return null;
    if (!statuses.includes(effect.status) || effect.attempts !== expected.attempts) return null;
    if (effect.status !== expected.status) return null;
    return effect;
  }

  private settle(effect: DeliveryEffect) {
    const execution = this.executions.get(effect.executionId);
    if (!execution) return;
    if (effect.status === 'committed') execution.status = 'succeeded';
    else if (effect.status === 'failed' && isFinalFailure(effect)) execution.status = 'failed';
    else execution.status = 'running';
  }

  async start(input: Parameters<DeliveryJournal['start']>[0]) {
    const subject = input.subject ?? input.leadId;
    const id = deliveryExecutionId(subject, this.shape);
    let execution = this.executions.get(id);
    if (execution && execution.userId !== input.userId) return { created: false, effect: null };
    if (!execution) {
      execution = {
        id,
        userId: input.userId,
        solutionId: input.solutionId,
        leadId: subject,
        status: 'running',
        steps: [],
        action: input.action ?? this.shape.action,
        authorizedBy: input.authorizedBy ?? 'risk_low',
      };
      this.executions.set(id, execution);
    }
    if (execution.steps.length > 0) {
      return { created: false, effect: await this.latest(input.userId, subject) };
    }
    return { created: true, effect: this.reserve(execution, this.shape.step) };
  }

  async latest(userId: string, leadId: string) {
    const execution = this.executions.get(deliveryExecutionId(leadId, this.shape));
    if (!execution || execution.userId !== userId) return null;
    const step = execution.steps.at(-1);
    const effect = step ? this.effects.get(this.key(execution.id, step)) : undefined;
    return effect ? this.copy(effect) : null;
  }

  async latestFor(userId: string, leadIds: string[]) {
    const result = new Map<string, DeliveryEffect>();
    for (const leadId of leadIds) {
      const effect = await this.latest(userId, leadId);
      if (effect) result.set(leadId, effect);
    }
    return result;
  }

  async failed(userId: string, limit: number) {
    const result: DeliveryEffect[] = [];
    for (const execution of this.executions.values()) {
      if (execution.userId !== userId) continue;
      const effect = await this.latest(userId, execution.leadId);
      if (effect?.status === 'failed') result.push(effect);
    }
    return result.slice(0, limit);
  }

  async dispatch(expected: DeliveryEffect) {
    const effect = this.current(expected, ['reserved']);
    if (!effect) return null;
    effect.status = 'dispatched';
    effect.dispatchedAt = this.now();
    return this.copy(effect);
  }

  async dispatchLimited(expected: DeliveryEffect, limits: SendLimits): Promise<LimitedDispatch> {
    const effect = this.current(expected, ['reserved']);
    if (!effect) return { kind: 'lost' };
    let recipient = 0;
    let daily = 0;
    for (const other of this.effects.values()) {
      const execution = this.executions.get(other.executionId);
      if (
        !execution ||
        execution.userId !== effect.userId ||
        execution.solutionId !== limits.solutionId ||
        other.action !== MESSAGE_SEND_ACTION ||
        !['dispatched', 'committed', 'unknown'].includes(other.status) ||
        other.dispatchedAt === undefined
      ) {
        continue;
      }
      if (other.dispatchedAt >= limits.daySince) daily += 1;
      if (other.recipient === limits.recipient && other.dispatchedAt > limits.recipientSince) {
        recipient += 1;
      }
    }
    const code: SendLimitCode | null =
      recipient > 0 ? 'recipient_recent' : daily >= limits.dailyLimit ? 'daily_limit' : null;
    if (code) {
      return { kind: 'limited', code, effect: await this.fail(expected, { code, retry: false }) };
    }
    effect.status = 'dispatched';
    effect.dispatchedAt = this.now();
    effect.recipient = limits.recipient;
    return { kind: 'dispatched', effect: this.copy(effect) };
  }

  async commit(
    expected: DeliveryEffect,
    resultRef: string,
    meta: DeliveryMeta,
    resolvedBy?: string,
  ) {
    const effect = this.current(expected, resolvedBy ? ['unknown'] : ['dispatched']);
    if (!effect) return null;
    if (resultRef) effect.resultRef = resultRef;
    Object.assign(effect, {
      status: 'committed',
      leaseExpiresAt: null,
      finishedAt: new Date(this.now()).toISOString(),
      resultMeta: { ...meta },
    });
    this.settle(effect);
    return this.copy(effect);
  }

  async fail(expected: DeliveryEffect, meta: DeliveryMeta, resolvedBy?: string) {
    const effect = this.current(expected, resolvedBy ? ['unknown'] : ['reserved', 'dispatched']);
    if (!effect) return null;
    Object.assign(effect, {
      status: 'failed',
      leaseExpiresAt: null,
      finishedAt: new Date(this.now()).toISOString(),
      resultMeta: { ...meta },
    });
    this.settle(effect);
    return this.copy(effect);
  }

  async markUnknown(expected: DeliveryEffect) {
    const effect = this.current(expected, ['dispatched']);
    if (!effect) return null;
    Object.assign(effect, {
      status: 'unknown',
      leaseExpiresAt: null,
      finishedAt: new Date(this.now()).toISOString(),
    });
    return this.copy(effect);
  }

  async retry(expected: DeliveryEffect) {
    const effect = this.current(expected, ['failed']);
    if (!effect || effect.attempts >= MAX_ATTEMPTS) return null;
    Object.assign(effect, {
      status: 'reserved',
      attempts: effect.attempts + 1,
      leaseExpiresAt: this.lease(),
      finishedAt: null,
      resultMeta: { ...effect.resultMeta },
    });
    this.settle(effect);
    return this.copy(effect);
  }

  async newStep(expected: DeliveryEffect, stepKey: string) {
    const execution = this.executions.get(expected.executionId);
    if (!execution || execution.userId !== expected.userId) return null;
    if (execution.steps.at(-1) !== expected.stepKey) return null;
    if (!this.current(expected, ['failed'])) return null;
    if (this.effects.has(this.key(execution.id, stepKey))) return null;
    return this.reserve(execution, stepKey);
  }

  async renewLease(expected: DeliveryEffect) {
    const effect = this.current(expected, ['reserved']);
    if (!effect || Date.parse(effect.leaseExpiresAt ?? '') >= this.now()) return null;
    effect.leaseExpiresAt = this.lease();
    return this.copy(effect);
  }

  async due(now: number, limit: number) {
    const due: MemoryEffect[] = [];
    for (const effect of this.effects.values()) {
      const leaseOver =
        (effect.status === 'reserved' || effect.status === 'dispatched') &&
        Date.parse(effect.leaseExpiresAt ?? '') < now;
      const retryable =
        effect.status === 'failed' &&
        effect.attempts < MAX_ATTEMPTS &&
        effect.resultMeta.retry === true &&
        Date.parse(effect.finishedAt ?? '') + pauseAfter(effect.attempts) <= now;
      const reconcilable =
        effect.status === 'unknown' &&
        !(this.shape.noReconcile ?? []).includes(effect.action ?? '');
      if (leaseOver || reconcilable || retryable) due.push(effect);
    }
    return due
      .sort((a, b) => a.reservedAt - b.reservedAt)
      .slice(0, limit)
      .map((effect) => this.copy(effect));
  }
}

// ─── Postgres ──────────────────────────────────────────────────────────────────────────────

interface EffectRow {
  execution_id: string;
  user_id: string;
  solution_id: string | null;
  step_key: string;
  status: DeliveryStatus;
  attempts: number;
  lease_expires_at: Date | string | null;
  finished_at: Date | string | null;
  result_meta: DeliveryMeta | string | null;
  result_ref?: string | null;
  action?: string | null;
}

const isoOrNull = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

function toEffect(row: EffectRow, shape: DeliveryShape): DeliveryEffect {
  const meta =
    typeof row.result_meta === 'string'
      ? (JSON.parse(row.result_meta) as DeliveryMeta)
      : (row.result_meta ?? {});
  return {
    executionId: row.execution_id,
    userId: row.user_id,
    solutionId: row.solution_id,
    leadId: row.execution_id.startsWith(shape.executionPrefix)
      ? row.execution_id.slice(shape.executionPrefix.length)
      : row.execution_id,
    stepKey: row.step_key,
    status: row.status,
    attempts: Number(row.attempts),
    leaseExpiresAt: isoOrNull(row.lease_expires_at),
    finishedAt: isoOrNull(row.finished_at),
    resultMeta: meta,
    ...(row.result_ref ? { resultRef: row.result_ref } : {}),
    ...(row.action ? { action: row.action } : {}),
  };
}

const EFFECT_COLUMNS = `e.execution_id, e.user_id, x.solution_id, e.step_key, e.status, e.attempts,
  e.lease_expires_at, e.finished_at, e.result_meta, e.result_ref, e.action`;

/** Статус исполнения по новому состоянию шага — одним запросом с переходом шага. */
const settleExecution = (kind: string) => `
  UPDATE executions AS x
     SET status = CASE
           WHEN u.status = 'committed' THEN 'succeeded'
           WHEN u.status = 'failed' AND ((u.result_meta ->> 'retry') IS DISTINCT FROM 'true' OR u.attempts >= ${MAX_ATTEMPTS})
             THEN 'failed'
           ELSE 'running' END,
         finished_at = CASE
           WHEN u.status = 'committed'
             OR (u.status = 'failed' AND ((u.result_meta ->> 'retry') IS DISTINCT FROM 'true' OR u.attempts >= ${MAX_ATTEMPTS}))
             THEN now() ELSE NULL END,
         stop_reason = CASE
           WHEN u.status = 'failed' AND ((u.result_meta ->> 'retry') IS DISTINCT FROM 'true' OR u.attempts >= ${MAX_ATTEMPTS})
             THEN 'failures' ELSE NULL END,
         updated_at = now(), version = x.version + 1
    FROM u
   WHERE x.id = u.execution_id AND x.user_id = u.user_id AND x.kind = '${kind}'`;

export class PostgresDeliveryJournal implements DeliveryJournal {
  /**
   * `transaction` нужна только письмам (`dispatchLimited`): без неё письмо не отправляется — шаг
   * ждёт с временным сбоем `limits_unavailable`.
   */
  constructor(
    private readonly sql: SqlRunner,
    private readonly shape: DeliveryShape = SHEET_DELIVERY,
    private readonly transaction?: SqlTransaction,
  ) {}

  private toEffect = (row: EffectRow) => toEffect(row, this.shape);
  /** Вид исполнения — константа формы журнала, не данные запроса. */
  private get kind(): 'delivery' | 'booking' {
    return this.shape.execution?.kind ?? 'delivery';
  }
  private get actions(): string[] {
    return [...actionsOf(this.shape)];
  }

  /** Переход шага `UPDATE … SET <set> WHERE <условие>`; с `settle` — и статус исполнения. */
  private async transition(
    expected: DeliveryEffect,
    statuses: DeliveryStatus[],
    set: string,
    params: unknown[],
    settle: boolean,
    extraWhere = '',
    runner: SqlRunner = this.sql,
  ): Promise<DeliveryEffect | null> {
    const base = [expected.executionId, expected.userId, expected.stepKey, expected.attempts];
    const where = `e.execution_id = $1 AND e.user_id = $2 AND e.step_key = $3 AND e.attempts = $4
      AND e.status IN (${statuses.map((status) => `'${status}'`).join(', ')})${extraWhere}`;
    const rows = await runner.query<EffectRow>(
      `WITH u AS (
         UPDATE execution_effects AS e SET ${set} WHERE ${where}
         RETURNING e.*
       )${settle ? `, s AS (${settleExecution(this.kind)} RETURNING x.id)` : ''}
       SELECT u.execution_id, u.user_id, x.solution_id, u.step_key, u.status, u.attempts,
              u.lease_expires_at, u.finished_at, u.result_meta, u.result_ref, u.action
         FROM u JOIN executions x ON x.id = u.execution_id AND x.user_id = u.user_id`,
      [...base, ...params],
    );
    return rows[0] ? this.toEffect(rows[0]) : null;
  }

  private async insertStep(
    executionId: string,
    userId: string,
    stepKey: string,
    action: string,
    authorizedBy: string,
  ) {
    const rows = await this.sql.query<{ step_key: string }>(
      `INSERT INTO execution_effects (execution_id, user_id, step_key, action, external, status,
         authorized_by, provider_supports_idempotency, lease_expires_at)
       VALUES ($1, $2, $3, $4, true, 'reserved', $5, false,
         now() + make_interval(secs => ${LEASE_MS / 1000}))
       ON CONFLICT (execution_id, step_key) DO NOTHING RETURNING step_key`,
      [executionId, userId, stepKey, action, authorizedBy],
    );
    return rows.length === 1;
  }

  /** Следующий шаг — с тем же действием и тем же разрешением, что первый шаг исполнения. */
  private async insertNextStep(executionId: string, userId: string, stepKey: string) {
    const rows = await this.sql.query<{ step_key: string }>(
      `INSERT INTO execution_effects (execution_id, user_id, step_key, action, external, status,
         authorized_by, provider_supports_idempotency, lease_expires_at)
       SELECT $1, $2, $3, first.action, true, 'reserved', first.authorized_by, false,
              now() + make_interval(secs => ${LEASE_MS / 1000})
         FROM (SELECT action, authorized_by FROM execution_effects
                WHERE execution_id = $1 AND user_id = $2 AND action = ANY($4::text[])
                ORDER BY reserved_at, step_key LIMIT 1) AS first
       ON CONFLICT (execution_id, step_key) DO NOTHING RETURNING step_key`,
      [executionId, userId, stepKey, this.actions],
    );
    return rows.length === 1;
  }

  async start(input: Parameters<DeliveryJournal['start']>[0]) {
    const subject = input.subject ?? input.leadId;
    const id = deliveryExecutionId(subject, this.shape);
    await this.sql.query(
      `INSERT INTO executions (id, user_id, solution_id, kind, runtime, agent_deployment_id,
         trigger_kind, trigger_ref, status, started_at, idempotency_key, trace_id)
       VALUES ($1, $2, $3, '${this.kind}', NULL, NULL, '${this.shape.execution?.triggerKind ?? 'lead_created'}',
         $4, 'running', now(), $5, $6)
       ON CONFLICT DO NOTHING`,
      [
        id,
        input.userId,
        input.solutionId,
        `${this.shape.execution?.refPrefix ?? 'lead:'}${input.leadId}`,
        `${this.shape.idempotencyPrefix}${subject}`,
        randomUUID(),
      ],
    );
    // Шаг — отдельно и тоже без повторов: если исполнение уже было, но шаг не записался, он появится.
    const owned = await this.sql.query<{ n: number | string }>(
      `SELECT count(*) AS n FROM execution_effects WHERE execution_id = $1 AND user_id = $2`,
      [id, input.userId],
    );
    if (Number(owned[0]?.n ?? 0) > 0) {
      return { created: false, effect: await this.latest(input.userId, subject) };
    }
    const exists = await this.sql.query(
      `SELECT 1 FROM executions WHERE id = $1 AND user_id = $2 AND kind = '${this.kind}'`,
      [id, input.userId],
    );
    if (exists.length === 0) return { created: false, effect: null };
    const created = await this.insertStep(
      id,
      input.userId,
      this.shape.step,
      input.action ?? this.shape.action,
      input.authorizedBy ?? 'risk_low',
    );
    return { created, effect: await this.latest(input.userId, subject) };
  }

  async latest(userId: string, leadId: string) {
    return (await this.latestFor(userId, [leadId])).get(leadId) ?? null;
  }

  async latestFor(userId: string, leadIds: string[]) {
    const result = new Map<string, DeliveryEffect>();
    if (leadIds.length === 0) return result;
    const rows = await this.sql.query<EffectRow>(
      `SELECT DISTINCT ON (e.execution_id) ${EFFECT_COLUMNS}
         FROM execution_effects e JOIN executions x ON x.id = e.execution_id AND x.user_id = e.user_id
        WHERE e.user_id = $1 AND x.kind = '${this.kind}' AND e.action = ANY($3::text[])
          AND e.execution_id = ANY($2::text[])
        ORDER BY e.execution_id, e.reserved_at DESC, e.step_key DESC`,
      [userId, leadIds.map((id) => deliveryExecutionId(id, this.shape)), this.actions],
    );
    for (const row of rows) {
      const effect = this.toEffect(row);
      result.set(effect.leadId, effect);
    }
    return result;
  }

  async failed(userId: string, limit: number) {
    const rows = await this.sql.query<EffectRow>(
      `SELECT * FROM (
         SELECT DISTINCT ON (e.execution_id) ${EFFECT_COLUMNS}, x.started_at
           FROM execution_effects e JOIN executions x ON x.id = e.execution_id AND x.user_id = e.user_id
          WHERE e.user_id = $1 AND x.kind = '${this.kind}' AND e.action = ANY($3::text[])
          ORDER BY e.execution_id, e.reserved_at DESC, e.step_key DESC
       ) latest WHERE status = 'failed' ORDER BY started_at LIMIT $2`,
      [userId, limit, this.actions],
    );
    return rows.map(this.toEffect);
  }

  async dispatch(effect: DeliveryEffect) {
    return this.transition(
      effect,
      ['reserved'],
      `status = 'dispatched', dispatched_at = now()`,
      [],
      false,
    );
  }

  async dispatchLimited(effect: DeliveryEffect, limits: SendLimits): Promise<LimitedDispatch> {
    if (!this.transaction) {
      // Без транзакции лимиты не проверить: письмо не уходит, шаг повторится обходом.
      await this.fail(effect, { code: 'limits_unavailable', retry: true });
      return { kind: 'lost' };
    }
    return this.transaction(async (tx) => {
      // Блокировка агента до конца транзакции: проверка и отправка второй заявки ждут первую.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `ketner:message.send:${limits.solutionId}`,
      ]);
      const rows = await tx.query<{ recipient: number | string; daily: number | string }>(
        `SELECT count(*) FILTER (WHERE lower(btrim(l.contact)) = $3
                                   AND e.dispatched_at > $4::timestamptz) AS recipient,
                count(*) FILTER (WHERE e.dispatched_at >= $5::timestamptz) AS daily
           FROM execution_effects e
           JOIN executions x ON x.id = e.execution_id AND x.user_id = e.user_id
           LEFT JOIN bot_leads l ON x.trigger_ref = 'lead:' || l.id AND l.user_id = x.user_id
          WHERE e.user_id = $1 AND x.solution_id = $2 AND x.kind = '${this.kind}'
            AND e.action = '${MESSAGE_SEND_ACTION}'
            AND e.status IN ('dispatched', 'committed', 'unknown')`,
        [
          effect.userId,
          limits.solutionId,
          limits.recipient,
          new Date(limits.recipientSince).toISOString(),
          new Date(limits.daySince).toISOString(),
        ],
      );
      const recipient = Number(rows[0]?.recipient ?? 0);
      const daily = Number(rows[0]?.daily ?? 0);
      const code: SendLimitCode | null =
        recipient > 0 ? 'recipient_recent' : daily >= limits.dailyLimit ? 'daily_limit' : null;
      if (code) {
        const failed = await this.transition(
          effect,
          ['reserved'],
          `status = 'failed', finished_at = now(), failure_stage = 'before_dispatch',
           result_meta = $5::text::jsonb, resolved_by = NULL`,
          [JSON.stringify({ code, retry: false })],
          true,
          '',
          tx,
        );
        return failed ? { kind: 'limited', code, effect: failed } : { kind: 'lost' };
      }
      const dispatched = await this.transition(
        effect,
        ['reserved'],
        `status = 'dispatched', dispatched_at = now()`,
        [],
        false,
        '',
        tx,
      );
      return dispatched ? { kind: 'dispatched', effect: dispatched } : { kind: 'lost' };
    });
  }

  async commit(effect: DeliveryEffect, resultRef: string, meta: DeliveryMeta, resolvedBy?: string) {
    return this.transition(
      effect,
      resolvedBy ? ['unknown'] : ['dispatched'],
      `status = 'committed', finished_at = now(), result_ref = $5, result_meta = $6::text::jsonb,
       resolved_by = $7`,
      [resultRef || null, JSON.stringify(meta), resolvedBy ?? null],
      true,
    );
  }

  async fail(effect: DeliveryEffect, meta: DeliveryMeta, resolvedBy?: string) {
    const stage = resolvedBy
      ? 'reconciled_not_done'
      : effect.status === 'reserved'
        ? 'before_dispatch'
        : 'provider_rejected';
    return this.transition(
      effect,
      [resolvedBy ? 'unknown' : effect.status === 'reserved' ? 'reserved' : 'dispatched'],
      `status = 'failed', finished_at = now(), failure_stage = $5, result_meta = $6::text::jsonb,
       resolved_by = $7`,
      [stage, JSON.stringify(meta), resolvedBy ?? null],
      true,
    );
  }

  async markUnknown(effect: DeliveryEffect) {
    return this.transition(
      effect,
      ['dispatched'],
      `status = 'unknown', finished_at = now()`,
      [],
      false,
    );
  }

  async retry(effect: DeliveryEffect) {
    if (effect.attempts >= MAX_ATTEMPTS) return null;
    return this.transition(
      effect,
      ['failed'],
      `status = 'reserved', attempts = e.attempts + 1,
       lease_expires_at = now() + make_interval(secs => ${LEASE_MS / 1000})`,
      [],
      true,
    );
  }

  async newStep(effect: DeliveryEffect, stepKey: string) {
    const latest = await this.latest(effect.userId, effect.leadId);
    if (
      !latest ||
      latest.stepKey !== effect.stepKey ||
      latest.status !== 'failed' ||
      latest.attempts !== effect.attempts
    ) {
      return null;
    }
    if (!(await this.insertNextStep(effect.executionId, effect.userId, stepKey))) return null;
    await this.sql.query(
      `UPDATE executions SET status = 'running', finished_at = NULL, stop_reason = NULL,
              updated_at = now(), version = version + 1
        WHERE id = $1 AND user_id = $2 AND kind = '${this.kind}'`,
      [effect.executionId, effect.userId],
    );
    return this.latest(effect.userId, effect.leadId);
  }

  async renewLease(effect: DeliveryEffect) {
    return this.transition(
      effect,
      ['reserved'],
      `lease_expires_at = now() + make_interval(secs => ${LEASE_MS / 1000})`,
      [],
      false,
      ' AND e.lease_expires_at < now()',
    );
  }

  async due(now: number, limit: number) {
    const rows = await this.sql.query<EffectRow>(
      `SELECT ${EFFECT_COLUMNS}
         FROM execution_effects e JOIN executions x ON x.id = e.execution_id AND x.user_id = e.user_id
        WHERE x.kind = '${this.kind}' AND e.action = ANY($3::text[]) AND (
              (e.status IN ('reserved', 'dispatched') AND e.lease_expires_at < $1::timestamptz)
           OR (e.status = 'unknown' AND NOT (e.action = ANY($4::text[])))
           OR (e.status = 'failed' AND e.attempts < ${MAX_ATTEMPTS}
               AND (e.result_meta ->> 'retry') = 'true'
               AND e.finished_at + CASE e.attempts
                     WHEN 1 THEN make_interval(secs => ${RETRY_PAUSES_MS[0] / 1000})
                     WHEN 2 THEN make_interval(secs => ${RETRY_PAUSES_MS[1] / 1000})
                     ELSE make_interval(secs => ${RETRY_PAUSES_MS[2] / 1000}) END <= $1::timestamptz))
        ORDER BY e.reserved_at
        LIMIT $2`,
      [new Date(now).toISOString(), limit, this.actions, [...(this.shape.noReconcile ?? [])]],
    );
    return rows.map(this.toEffect);
  }
}
