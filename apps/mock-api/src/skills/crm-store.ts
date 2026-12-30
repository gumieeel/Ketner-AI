/**
 * Связь сделок с CRM в Postgres (docs/SKILLS_V4.md, 2.1). Настройки — в `business_profiles`, у сделки —
 * `crm` и `crm_ref`, а что именно передано — в строке журнала. Номер строки выводится из номера сделки:
 * две строки, а значит и две сделки в CRM, не появятся даже у двух серверов.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { ActionOutcome } from '../scenarios/store.js';
import type { CrmKind, CrmMark, CrmSettings } from './crm-stages.js';
import { ERASED_TITLE } from './customer-erase.js';
import { DEAL_COLUMNS, toDeal } from './deal-store.js';
import type { Deal } from './deals.js';

type Row = Record<string, unknown>;
const MINUTE = 60_000;
/** Столько ждём, пока модель прочитает разговор: до этого у сделки нет ни названия, ни контакта. */
export const READ_WAIT_MS = 30 * MINUTE;
/** Столько ждём сценарий того же клиента: он может создать эту сделку сам. */
const SCENARIO_WAIT_MS = 24 * 60 * MINUTE;

export const crmActionId = (dealId: string) => `ac${dealId.slice(2)}`;
const ACTION_ID = `('ac' || substr(d.id, 3))`;

export interface CrmTask {
  deal: Deal;
  /** Когда начали создавать: по этому времени сделку ищут в CRM перед повтором. */
  startedAt: string;
}

export class CrmStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(shift = 0): string {
    return new Date(this.now() + shift).toISOString();
  }

  async settings(userId: string): Promise<CrmSettings | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT settings -> 'crm' AS crm FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    return (row?.crm as CrmSettings | null | undefined) ?? null;
  }

  async saveSettings(userId: string, settings: CrmSettings): Promise<void> {
    await this.sql.query(
      `INSERT INTO business_profiles (user_id, settings)
       VALUES ($1, jsonb_build_object('crm', $2::text::jsonb))
       ON CONFLICT (user_id) DO UPDATE
          SET settings = business_profiles.settings || excluded.settings,
              updated_at = $3::timestamptz`,
      [userId, JSON.stringify(settings), this.at()],
    );
  }

  /** У кого сделки уходят в CRM. */
  async accounts(limit: number): Promise<Array<{ userId: string; settings: CrmSettings }>> {
    const rows = await this.sql.query<Row>(
      `SELECT user_id, settings -> 'crm' AS crm FROM business_profiles
        WHERE settings #>> '{sales,enabled}' = 'true' AND settings #>> '{crm,enabled}' = 'true'
        ORDER BY user_id LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      userId: String(row.user_id),
      settings: row.crm as CrmSettings,
    }));
  }

  /**
   * Сделки, которых в CRM ещё нет. Ждём, пока прочитан разговор и закончился сценарий этого клиента.
   * Начатое и не законченное возвращается через паузу.
   */
  async fresh(userId: string, since: string, pauseMs: number, limit: number): Promise<Deal[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${DEAL_COLUMNS} FROM deals d
        WHERE d.user_id = $1 AND d.crm IS NULL AND d.created_at >= $2::timestamptz
          AND d.stage <> 'lost' AND d.title <> $7
          AND (d.conversation_id IS NULL OR d.read_until IS NOT NULL
            OR d.customer_contact IS NOT NULL OR d.created_at <= $3::timestamptz)
          AND NOT EXISTS (
            SELECT 1 FROM ai_actions a
             WHERE a.id = ${ACTION_ID} AND (a.status <> 'running' OR a.updated_at > $4::timestamptz))
          AND NOT EXISTS (
            SELECT 1 FROM scenario_runs r
             WHERE r.user_id = $1 AND r.mode = 'live' AND r.finished_at IS NULL
               AND r.created_at > $5::timestamptz
               AND (r.conversation_id = d.conversation_id OR r.event_key = d.source_key))
        ORDER BY d.created_at LIMIT $6`,
      [
        userId,
        since,
        this.at(-READ_WAIT_MS),
        this.at(-pauseMs),
        this.at(-SCENARIO_WAIT_MS),
        limit,
        ERASED_TITLE,
      ],
    );
    return rows.map(toDeal);
  }

  /** Сделка, которую в этот аккаунт CRM уже положил сценарий того же клиента. */
  async byScenario(
    deal: Deal,
    kind: CrmKind,
    account: string,
  ): Promise<{ ref: string; details: Record<string, unknown> } | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT a.target_ref, a.details FROM ai_actions a
         LEFT JOIN scenario_runs r ON r.id = a.run_id
        WHERE a.user_id = $1 AND a.action = 'record.create_external' AND a.origin = 'scenario'
          AND a.status = 'done' AND NOT a.trial AND a.details ->> 'crm' = $2
          AND a.target_ref LIKE $3 || '/%' AND a.created_at >= $4::timestamptz - interval '10 minutes'
          AND (a.conversation_id = $5 OR r.conversation_id = $5 OR r.event_key = $6)
          AND NOT EXISTS (SELECT 1 FROM deals o WHERE o.user_id = $1 AND o.crm_ref = a.target_ref)
        ORDER BY a.created_at LIMIT 1`,
      [deal.userId, kind, account, deal.createdAt, deal.conversationId, deal.sourceKey],
    );
    return row
      ? { ref: String(row.target_ref), details: row.details as Record<string, unknown> }
      : null;
  }

  /** Взять сделку в работу: `null` — её уже взял другой сервер. */
  async start(deal: Deal, kind: CrmKind, pauseMs: number): Promise<CrmTask | null> {
    const [row] = await this.sql.query<Row>(
      `INSERT INTO ai_actions AS a (id, user_id, agent_id, conversation_id, deal_id, origin, action,
         status, details, created_at, updated_at)
       SELECT ${ACTION_ID}, d.user_id, d.agent_id, d.conversation_id, d.id, 'skill',
              'record.create_external', 'running', $3::text::jsonb, $4::timestamptz, $4::timestamptz
         FROM deals d WHERE d.id = $1 AND d.user_id = $2 AND d.crm IS NULL
       ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at
         WHERE a.status = 'running' AND a.updated_at <= $5::timestamptz
       RETURNING created_at`,
      [deal.id, deal.userId, JSON.stringify({ crm: kind }), this.at(), this.at(-pauseMs)],
    );
    return row ? { deal, startedAt: new Date(row.created_at as string).toISOString() } : null;
  }

  /** Создана или точно не создана. Строка и сделка меняются вместе. */
  async finish(deal: Deal, kind: CrmKind, outcome: ActionOutcome, mark?: CrmMark): Promise<void> {
    const details = { ...outcome.details, ...(mark ? { mark } : {}) };
    await this.sql.query(
      `WITH linked AS (
         UPDATE deals SET crm = $4, crm_ref = $5
          WHERE id = $1 AND user_id = $2 AND $3 = 'done' AND $5::text IS NOT NULL)
       UPDATE ai_actions SET status = $3, details = details || $6::text::jsonb, target_url = $7,
              target_ref = $5, error_code = $8, counted = ($3 = 'done'),
              updated_at = $9::timestamptz
        WHERE id = $10 AND user_id = $2 AND status = 'running'`,
      [
        deal.id,
        deal.userId,
        outcome.status,
        kind,
        outcome.targetRef ?? null,
        JSON.stringify(details),
        outcome.targetUrl ?? null,
        outcome.errorCode ?? null,
        deal.updatedAt,
        crmActionId(deal.id),
      ],
    );
  }

  /**
   * Сделку создал сценарий: берём её. В журнале уже есть его строка, наша — служебная. Она старше
   * сделки: этап и сумму, которых сценарий не знал, передаст следующий обход.
   */
  async adopt(deal: Deal, kind: CrmKind, ref: string, mark: CrmMark): Promise<void> {
    await this.sql.query(
      `WITH linked AS (
         UPDATE deals SET crm = $3, crm_ref = $4 WHERE id = $1 AND user_id = $2 AND crm IS NULL
         RETURNING id, user_id, agent_id, conversation_id)
       INSERT INTO ai_actions (id, user_id, agent_id, conversation_id, deal_id, origin, action,
         status, details, created_at, updated_at)
       SELECT 'ac' || substr(id, 3), user_id, agent_id, conversation_id, id, 'skill', 'deal.crm',
              'done', $5::text::jsonb, $6::timestamptz, $7::timestamptz - interval '1 millisecond'
         FROM linked ON CONFLICT (id) DO NOTHING`,
      [
        deal.id,
        deal.userId,
        kind,
        ref,
        JSON.stringify({ crm: kind, mark }),
        this.at(),
        deal.updatedAt,
      ],
    );
  }

  /** Связанные сделки, которые изменились после прошлой передачи. */
  async changed(
    userId: string,
    kind: CrmKind,
    account: string,
    limit: number,
  ): Promise<Array<{ deal: Deal; mark: CrmMark }>> {
    const rows = await this.sql.query<Row>(
      `SELECT ${DEAL_COLUMNS}, (SELECT a.details -> 'mark' FROM ai_actions a WHERE a.id = ${ACTION_ID})
              AS mark
         FROM deals d
        WHERE d.user_id = $1 AND d.crm = $2 AND d.crm_ref LIKE $3 || '/%'
          AND EXISTS (
            SELECT 1 FROM ai_actions a
             WHERE a.id = ${ACTION_ID} AND a.status = 'done' AND a.updated_at < d.updated_at
               AND a.details -> 'mark' IS NOT NULL AND a.details #> '{mark,gone}' IS NULL
               AND coalesce(a.details #>> '{mark,after}', '') <= $4)
        ORDER BY d.updated_at LIMIT $5`,
      [userId, kind, account, this.at(), limit],
    );
    return rows.map((row) => ({ deal: toDeal(row), mark: row.mark as CrmMark }));
  }

  /**
   * Передано всё, что было в этой копии сделки: правка, пришедшая позже, останется новее. `null` —
   * не передано, только отложено.
   */
  async marked(deal: Deal, mark: CrmMark, passed: boolean): Promise<void> {
    await this.sql.query(
      `UPDATE ai_actions SET details = details || jsonb_build_object('mark', $3::text::jsonb),
              updated_at = CASE WHEN $4::boolean THEN $5::timestamptz ELSE updated_at END
        WHERE id = $1 AND user_id = $2`,
      [crmActionId(deal.id), deal.userId, JSON.stringify(mark), passed, deal.updatedAt],
    );
  }

  /** Почему последняя сделка не попала в CRM; удалось — `null`. */
  async problem(userId: string): Promise<string | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT a.error_code FROM ai_actions a
        WHERE a.user_id = $1 AND a.origin = 'skill' AND a.action = 'record.create_external'
          AND a.status <> 'running'
        ORDER BY a.created_at DESC LIMIT 1`,
      [userId],
    );
    return (row?.error_code as string | null | undefined) ?? null;
  }
}
