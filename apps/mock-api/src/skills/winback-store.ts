/**
 * Возврат клиентов в Postgres (docs/SKILLS_V4.md, 2.4): настройка — в профиле бизнеса, прошлые
 * клиенты — из записей и оплаченных сделок. Владелец — в каждом запросе.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import { contactKey } from './deals.js';
import {
  WINBACK_DAYS,
  WINBACK_EVERY_DAYS,
  type PastCustomer,
  type WinbackSettings,
} from './winback.js';

type Row = Record<string, unknown>;
const DAY = 24 * 60 * 60_000;
const PEOPLE = 2_000;
/** Разговор был на этой неделе — человек и так на связи; ему недавно писали — тоже рано. */
const QUIET_DAYS = 7;

const OFF: WinbackSettings = { enabled: false, days: WINBACK_DAYS, pairs: [], consentAt: null };

export class WinbackStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(shift = 0): string {
    return new Date(this.now() + shift).toISOString();
  }

  async settings(userId: string): Promise<WinbackSettings> {
    const [row] = await this.sql.query<{ winback: string | null }>(
      `SELECT settings ->> 'winback' AS winback FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    return row?.winback ? { ...OFF, ...(JSON.parse(row.winback) as WinbackSettings) } : OFF;
  }

  /** Согласие клиентов владелец подтверждает при каждом включении: здесь — когда. */
  async save(
    userId: string,
    { enabled, days, pairs }: Omit<WinbackSettings, 'consentAt'>,
  ): Promise<WinbackSettings> {
    const before = await this.settings(userId);
    const consentAt = enabled ? (before.consentAt ?? this.at()) : null;
    const settings: WinbackSettings = { enabled, days, pairs, consentAt };
    await this.sql.query(
      `INSERT INTO business_profiles (user_id, settings)
       VALUES ($1, jsonb_build_object('winback', $2::text::jsonb))
       ON CONFLICT (user_id) DO UPDATE
          SET settings = business_profiles.settings || jsonb_build_object('winback', $2::text::jsonb),
              updated_at = $3::timestamptz`,
      [userId, JSON.stringify(settings), this.at()],
    );
    return settings;
  }

  /** Прошлые клиенты мессенджеров и сайта; кому писать нельзя или незачем — с `blocked`. */
  async people(userId: string): Promise<PastCustomer[]> {
    const rows = await this.sql.query<Row>(
      `WITH visits AS (
         SELECT b.solution_id, c.visitor_id, b.conversation_id, b.id AS booking,
                b.service_name AS service, b.customer_name AS name, b.customer_contact AS contact,
                b.ends_at AS at
           FROM agent_bookings b JOIN bot_conversations c ON c.id = b.conversation_id
          WHERE b.user_id = $1 AND c.user_id = $1 AND b.status = 'confirmed'
            AND b.ends_at <= $2::timestamptz AND b.visit_outcome IS DISTINCT FROM 'no_show'
         UNION ALL
         SELECT d.agent_id, c.visitor_id, d.conversation_id, NULL, NULL, d.customer_name,
                d.customer_contact, d.closed_at
           FROM deals d JOIN bot_conversations c ON c.id = d.conversation_id
          WHERE d.user_id = $1 AND c.user_id = $1 AND d.stage = 'won' AND d.agent_id IS NOT NULL
            AND d.closed_at <= $2::timestamptz),
       people AS (
         SELECT solution_id, visitor_id, max(at) AS last,
                (array_agg(conversation_id ORDER BY at DESC))[1] AS conversation_id,
                (array_agg(name ORDER BY at DESC) FILTER (WHERE name IS NOT NULL))[1] AS name,
                (array_agg(contact ORDER BY at DESC) FILTER (WHERE contact IS NOT NULL))[1]
                  AS contact,
                json_agg(json_build_object('booking', booking, 'service', service, 'at', at)
                  ORDER BY at DESC)::text AS visits
           FROM visits GROUP BY solution_id, visitor_id
          ORDER BY last DESC LIMIT ${PEOPLE})
       SELECT p.*, EXISTS (
           SELECT 1 FROM bot_conversations c
            WHERE c.solution_id = p.solution_id AND c.visitor_id = p.visitor_id AND c.user_id = $1
              AND (c.followups_opt_out_at IS NOT NULL OR c.updated_at > $3::timestamptz
                OR EXISTS (SELECT 1 FROM agent_bookings b
                            WHERE b.conversation_id = c.id AND b.ends_at > $2::timestamptz
                              AND b.status IN ('confirmed', 'awaiting_owner'))
                OR EXISTS (SELECT 1 FROM deals d
                            WHERE d.conversation_id = c.id AND d.closed_at IS NULL
                              AND d.stage IN ('new', 'talking', 'offered'))
                OR EXISTS (SELECT 1 FROM deals d
                            WHERE d.conversation_id = c.id AND d.lost_reason = 'opt_out')
                OR EXISTS (SELECT 1 FROM ai_actions a
                            WHERE a.user_id = $1 AND a.conversation_id = c.id
                              AND a.action = 'message.send' AND NOT a.trial
                              AND (a.status = 'waiting_owner'
                                OR (a.status IN ('running', 'done', 'unknown')
                                  AND a.updated_at > $3::timestamptz)
                                OR (a.details ->> 'why' IN ('back', 'more')
                                  AND a.created_at > $4::timestamptz))))) AS blocked
         FROM people p ORDER BY p.last DESC`,
      [userId, this.at(), this.at(-QUIET_DAYS * DAY), this.at(-WINBACK_EVERY_DAYS * DAY)],
    );
    return rows.map((row) => {
      const contact = (row.contact as string | null) ?? null;
      return {
        agentId: String(row.solution_id),
        visitorId: String(row.visitor_id),
        conversationId: String(row.conversation_id),
        name: (row.name as string | null) ?? null,
        contact,
        contactKey: contactKey(contact),
        blocked: row.blocked === true,
        visits: JSON.parse(String(row.visits)) as PastCustomer['visits'],
      };
    });
  }
}
