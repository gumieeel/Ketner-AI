/**
 * Отзывы в Postgres (docs/SKILLS_V4.md, 2.5): ссылки владельца — в настройках бизнеса, вопросы клиентам —
 * строки журнала `message.send` с `why = 'review'`. Владелец — в каждом запросе.
 */

import type { SqlRunner } from '../code/postgres-driver.js';

const DAY = 24 * 60 * 60_000;
/** Одному человеку — не чаще. */
const ASK_EVERY_MS = 30 * DAY;
/** Столько ждём ответа: потом клиент пишет уже о другом. */
const ANSWER_MS = 3 * DAY;

const ASKED = `action = 'message.send' AND details ->> 'why' = 'review'
  AND status IN ('running', 'done', 'unknown')`;

export class ReviewStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(shift = 0): string {
    return new Date(this.now() + shift).toISOString();
  }

  async links(userId: string): Promise<string[]> {
    const [row] = await this.sql.query<{ links: unknown }>(
      `SELECT settings #> '{reviews,links}' AS links FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    const links = typeof row?.links === 'string' ? JSON.parse(row.links) : row?.links;
    return Array.isArray(links) ? links.map(String) : [];
  }

  async saveLinks(userId: string, links: readonly string[]): Promise<void> {
    await this.sql.query(
      `INSERT INTO business_profiles (user_id, settings)
       VALUES ($1, jsonb_build_object('reviews', $2::text::jsonb))
       ON CONFLICT (user_id) DO UPDATE
          SET settings = business_profiles.settings || jsonb_build_object('reviews', $2::text::jsonb),
              updated_at = $3::timestamptz`,
      [userId, JSON.stringify({ links }), this.at()],
    );
  }

  async askedRecently(userId: string, agentId: string, visitorId: string): Promise<boolean> {
    const rows = await this.sql.query(
      `SELECT 1 FROM ai_actions a JOIN bot_conversations c ON c.id = a.conversation_id
        WHERE a.user_id = $1 AND c.solution_id = $2 AND c.visitor_id = $3
          AND a.created_at > $4::timestamptz AND a.id IN (
            SELECT id FROM ai_actions WHERE user_id = $1 AND ${ASKED})
        LIMIT 1`,
      [userId, agentId, visitorId, this.at(-ASK_EVERY_MS)],
    );
    return rows.length > 0;
  }

  /** Спрашивали ли в этом разговоре за три дня; `first` — это первый ответ, один раз. */
  async take(
    userId: string,
    conversationId: string,
  ): Promise<{ service: string; name: string; first: boolean } | null> {
    const [row] = await this.sql.query<{ service: string; name: string; first: boolean }>(
      `WITH asked AS (
         SELECT id, details FROM ai_actions
          WHERE user_id = $1 AND conversation_id = $2 AND ${ASKED}
            AND created_at > $3::timestamptz
          ORDER BY created_at DESC LIMIT 1),
       answered AS (
         UPDATE ai_actions a SET details = a.details || '{"answered": true}'::jsonb
           FROM asked WHERE a.id = asked.id AND a.details -> 'answered' IS NULL
         RETURNING a.id)
       SELECT COALESCE(details ->> 'service', '') AS service, COALESCE(details ->> 'to', '') AS name,
              EXISTS (SELECT 1 FROM answered) AS first
         FROM asked`,
      [userId, conversationId, this.at(-ANSWER_MS)],
    );
    return row ?? null;
  }
}
