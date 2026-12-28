/**
 * «Кому написать сегодня» в Postgres (docs/SKILLS_V4.md, 2.2): кого можно предложить и готовые
 * тексты. Текст, который ждёт владельца, — строка журнала `message.send` с `origin = 'skill'`: после
 * отправки она же — запись «ИИ написал клиенту». Владелец — в каждом запросе.
 */

import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import type { DealStore } from './deal-store.js';
import type { Deal } from './deals.js';
import { NUDGE_EVERY_DAYS, type NudgeFacts, type NudgeReason } from './nudge.js';
import type { Winback, WinbackReason } from './winback.js';

type Row = Record<string, unknown>;
const DAY = 24 * 60 * 60_000;
/** Не решил за три дня — текст устарел; предложили трижды, а ответа владельца нет — больше не надо. */
export const NUDGE_TTL_MS = NUDGE_EVERY_DAYS * DAY;
const IGNORED_MAX = 3;

export interface NudgeDraft {
  id: string;
  dealId: string | null;
  agentId: string | null;
  conversationId: string | null;
  text: string;
  reason: NudgeReason | WinbackReason;
  /** О какой сумме напоминание об оплате: «45000 KZT». */
  sum: string | null;
  createdAt: string;
}

export interface NudgeAccount {
  userId: string;
  lastDigestOn: string | null;
}

export type NudgeCandidate = NudgeFacts & { visitorId: string | null };

const WAITING = `user_id = $1 AND origin = 'skill' AND action = 'message.send'
  AND status = 'waiting_owner' AND decided_at IS NULL AND decision_until > $2::timestamptz`;
const DRAFT = 'id, deal_id, agent_id, conversation_id, details, created_at';
const toDraft = (row: Row): NudgeDraft => {
  const details = row.details as { text?: unknown; why?: unknown; sum?: unknown };
  return {
    id: String(row.id),
    dealId: (row.deal_id as string | null) ?? null,
    agentId: (row.agent_id as string | null) ?? null,
    conversationId: (row.conversation_id as string | null) ?? null,
    text: String(details.text ?? ''),
    reason: details.why as NudgeDraft['reason'],
    sum: typeof details.sum === 'string' ? details.sum : null,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
};

export class NudgeStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly deals: Pick<DealStore, 'byIds'>,
    private readonly now: () => number = Date.now,
  ) {}

  private at(shift = 0): string {
    return new Date(this.now() + shift).toISOString();
  }

  /** У кого список включён; кому не собирали дольше всего — первыми. */
  async accounts(limit: number): Promise<NudgeAccount[]> {
    const rows = await this.sql.query<Row>(
      `SELECT user_id, to_char(last_digest_on, 'YYYY-MM-DD') AS day FROM business_profiles
        WHERE settings #>> '{sales,enabled}' = 'true'
          AND settings #>> '{sales,digest}' IS DISTINCT FROM 'false'
        ORDER BY last_digest_on NULLS FIRST, user_id LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      userId: String(row.user_id),
      lastDigestOn: (row.day as string | null) ?? null,
    }));
  }

  /** Список за этот день — один на все серверы. `false` — его уже собрали. */
  async claimDay(userId: string, day: string): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE business_profiles SET last_digest_on = $2::date
        WHERE user_id = $1 AND (last_digest_on IS NULL OR last_digest_on < $2::date)
        RETURNING user_id`,
      [userId, day],
    );
    return rows.length > 0;
  }

  /** Не ушло ни одного сообщения: следующий обход попробует ещё раз. */
  async releaseDay(userId: string, day: string): Promise<void> {
    await this.sql.query(
      `UPDATE business_profiles SET last_digest_on = $2::date - 1
        WHERE user_id = $1 AND last_digest_on = $2::date`,
      [userId, day],
    );
  }

  /**
   * Открытые сделки, где писать можно: клиент не просил молчать, недавно ему не писали (ни список, ни
   * сценарий, ни команда, ни напоминание) и текст владельцу ещё не предложен.
   */
  async candidates(userId: string): Promise<NudgeCandidate[]> {
    const rows = await this.sql.query<Row>(
      `SELECT d.id, c.visitor_id, m.role, m.content, m.created_at AS said_at,
              CASE WHEN EXISTS (SELECT 1 FROM agent_bookings b
                                 WHERE b.conversation_id = d.conversation_id
                                   AND b.status IN ('confirmed', 'awaiting_owner')
                                   AND b.starts_at > $2::timestamptz) THEN 'ahead'
                   WHEN EXISTS (SELECT 1 FROM agent_bookings b
                                 WHERE b.conversation_id = d.conversation_id
                                   AND b.status = 'confirmed' AND b.ends_at > d.created_at)
                   THEN 'past' END AS booking
         FROM deals d
         LEFT JOIN bot_conversations c ON c.id = d.conversation_id AND c.user_id = d.user_id
         LEFT JOIN LATERAL (
           SELECT role, left(content, 300) AS content, created_at FROM bot_messages
            WHERE conversation_id = c.id AND status = 'complete'
              AND data ->> 'author' IS DISTINCT FROM 'notice'
            ORDER BY created_at DESC LIMIT 1) m ON true
        WHERE d.user_id = $1 AND d.closed_at IS NULL
          AND (d.snoozed_until IS NULL OR d.snoozed_until <= $2::timestamptz)
          AND c.followups_opt_out_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM ai_actions a
             WHERE a.user_id = $1 AND a.action = 'message.send' AND NOT a.trial
               AND (a.deal_id = d.id OR a.conversation_id = d.conversation_id)
               AND (a.status = 'waiting_owner'
                 OR (a.status IN ('running', 'done', 'unknown') AND a.updated_at > $3::timestamptz)))
          AND NOT EXISTS (
            SELECT 1 FROM conversation_followups f
             WHERE f.conversation_id = d.conversation_id
               AND (f.status = 'drafted' OR (f.status = 'scheduled' AND f.step = 1)
                 OR (f.status IN ('sent', 'owner_sent') AND f.updated_at > $3::timestamptz)))
          AND NOT EXISTS (
            SELECT 1 FROM bot_reply_drafts r
             WHERE r.conversation_id = d.conversation_id AND r.status = 'pending')
          AND (SELECT count(*) FROM ai_actions a
                WHERE a.deal_id = d.id AND a.origin = 'skill' AND a.action = 'message.send'
                  AND a.status = 'expired') < $4::int
        ORDER BY d.stage_at DESC LIMIT 500`,
      [userId, this.at(), this.at(-NUDGE_EVERY_DAYS * DAY), IGNORED_MAX],
    );
    const deals = await this.deals.byIds(
      userId,
      rows.map((row) => String(row.id)),
    );
    return rows.flatMap((row) => {
      const deal = deals.find(({ id }) => id === row.id);
      if (!deal) return [];
      return [
        {
          deal,
          visitorId: (row.visitor_id as string | null) ?? null,
          last:
            row.role === null
              ? null
              : {
                  from: row.role === 'user' ? ('customer' as const) : ('business' as const),
                  text: String(row.content),
                  at: new Date(row.said_at as string).toISOString(),
                },
          booking: (row.booking as NudgeCandidate['booking']) ?? null,
        },
      ];
    });
  }

  /** Текст готов и ждёт владельца. */
  async propose(
    userId: string,
    {
      deal,
      reason,
      text,
      sum,
    }: { deal: Pick<Deal, 'id' | 'customerName'>; reason: NudgeReason; text: string; sum?: string },
  ): Promise<NudgeDraft> {
    const [row] = await this.sql.query<Row>(
      `INSERT INTO ai_actions (id, user_id, agent_id, conversation_id, deal_id, origin, action,
         status, details, decision_until, created_at, updated_at)
       SELECT $3, $1, d.agent_id, d.conversation_id, d.id, 'skill', 'message.send', 'waiting_owner',
              $5::text::jsonb, $6::timestamptz, $2::timestamptz, $2::timestamptz
         FROM deals d WHERE d.id = $4 AND d.user_id = $1
       RETURNING ${DRAFT}`,
      [
        userId,
        this.at(),
        `ac${newDraftId().slice(2)}`,
        deal.id,
        JSON.stringify({
          text,
          why: reason,
          ...(sum ? { sum } : {}),
          ...(deal.customerName ? { to: deal.customerName } : {}),
        }),
        this.at(NUDGE_TTL_MS),
      ],
    );
    if (!row) throw new Error('сделки уже нет');
    return toDraft(row);
  }

  /** Предложение прошлому клиенту (winback.ts): сделки у него может и не быть. */
  async proposeWinback(
    userId: string,
    { person, visit, reason }: Pick<Winback, 'person' | 'visit' | 'reason'>,
    text: string,
  ): Promise<NudgeDraft> {
    const [row] = await this.sql.query<Row>(
      `INSERT INTO ai_actions (id, user_id, agent_id, conversation_id, origin, action, status,
         details, decision_until, created_at, updated_at)
       SELECT $3, $1, c.solution_id, c.id, 'skill', 'message.send', 'waiting_owner',
              $5::text::jsonb, $6::timestamptz, $2::timestamptz, $2::timestamptz
         FROM bot_conversations c WHERE c.id = $4 AND c.user_id = $1
       RETURNING ${DRAFT}`,
      [
        userId,
        this.at(),
        `ac${newDraftId().slice(2)}`,
        person.conversationId,
        JSON.stringify({
          text,
          why: reason,
          ...(person.name ? { to: person.name } : {}),
          // Владелец удалит запись — сотрётся и этот текст (builder/worker/store.ts).
          ...(visit.booking ? { booking: visit.booking } : {}),
        }),
        this.at(NUDGE_TTL_MS),
      ],
    );
    if (!row) throw new Error('разговора уже нет');
    return toDraft(row);
  }

  /** Прежнее напоминание об оплате, которое ещё ждёт кнопки: новое его заменяет. */
  async replaceDebt(userId: string, dealId: string): Promise<void> {
    await this.sql.query(
      `UPDATE ai_actions SET status = 'declined', decided_at = $2::timestamptz,
              updated_at = $2::timestamptz
        WHERE deal_id = $3 AND details ->> 'why' = 'debt' AND ${WAITING}`,
      [userId, this.at(), dealId],
    );
  }

  /** Когда об оплате этой сделки напоминали за последние три дня. */
  async debtRemindedAt(userId: string, dealId: string): Promise<string | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT max(updated_at) AS at FROM ai_actions
        WHERE user_id = $1 AND deal_id = $2 AND action = 'message.send' AND origin = 'skill'
          AND details ->> 'why' = 'debt' AND status IN ('running', 'done', 'unknown')
          AND updated_at > $3::timestamptz`,
      [userId, dealId, this.at(-NUDGE_EVERY_DAYS * DAY)],
    );
    return row?.at ? new Date(row.at as string).toISOString() : null;
  }

  /** Владельцу текст не дошёл: предложения как не было. */
  async drop(userId: string, id: string): Promise<void> {
    await this.sql.query(`DELETE FROM ai_actions WHERE id = $3 AND ${WAITING}`, [
      userId,
      this.at(),
      id,
    ]);
  }

  /** Ждёт ли ещё решения; чужое, решённое или старое — `null`. */
  async waiting(userId: string, id: string): Promise<NudgeDraft | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${DRAFT} FROM ai_actions WHERE id = $3 AND ${WAITING}`,
      [userId, this.at(), id],
    );
    return row ? toDraft(row) : null;
  }

  /** Вопрос «Напишите свой текст» в боте: ответ на него — исправленный текст. */
  async asked(userId: string, id: string, messageId: number): Promise<void> {
    await this.sql.query(
      `UPDATE ai_actions SET details = details || jsonb_build_object('prompt', $4::text)
        WHERE id = $3 AND ${WAITING}`,
      [userId, this.at(), id, String(messageId)],
    );
  }

  async byPrompt(userId: string, messageId: number): Promise<NudgeDraft | 'decided' | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${DRAFT},
              (status = 'waiting_owner' AND decided_at IS NULL
                AND decision_until > $2::timestamptz) AS open
         FROM ai_actions
        WHERE user_id = $1 AND origin = 'skill' AND action = 'message.send'
          AND details ->> 'prompt' = $3
        ORDER BY created_at DESC LIMIT 1`,
      [userId, this.at(), String(messageId)],
    );
    return row ? (row.open === true ? toDraft(row) : 'decided') : null;
  }

  /**
   * Решение владельца, один раз: `running` — отправляем (итог запишет `settleAction`), `done` —
   * написал сам, `declined` — не сейчас. `false` — уже решено.
   */
  async decide(
    userId: string,
    id: string,
    status: 'running' | 'done' | 'declined',
    text?: string,
  ): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE ai_actions SET status = $4, decided_at = $2::timestamptz, updated_at = $2::timestamptz,
              details = details || $5::text::jsonb
        WHERE id = $3 AND ${WAITING} RETURNING id`,
      [
        userId,
        this.at(),
        id,
        status,
        JSON.stringify({
          ...(text === undefined ? {} : { text }),
          ...(status === 'done' ? { by: 'owner' } : {}),
        }),
      ],
    );
    return rows.length > 0;
  }

  /** Когда клиент писал в последний раз. */
  async customerWroteAt(userId: string, conversationId: string): Promise<string | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT max(created_at) AS at FROM bot_messages
        WHERE conversation_id = $2 AND user_id = $1 AND role = 'user'`,
      [userId, conversationId],
    );
    return row?.at ? new Date(row.at as string).toISOString() : null;
  }
}
