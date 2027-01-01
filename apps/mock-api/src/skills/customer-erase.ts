/**
 * «Стереть данные клиента» (docs/SKILLS_V4.md, раздел 7): человек попросил бизнес удалить его данные.
 * Стираем его карточку и всё, что говорит о нём, во всех его сделках, в их документах, оплатах и в
 * журнале. Этапы, суммы, даты и номера остаются: по ним владелец ведёт учёт. Обратной кнопки нет.
 *
 * Не трогаем копии вне умений: запись на визит, письмо, CRM и таблицу владельца — об этом говорит окно.
 */

import type { SqlRunner } from '../code/postgres-driver.js';

/** Вместо названия сделки и текста документа. */
export const ERASED_TITLE = 'Данные клиента стёрты';

export interface CustomerEraseDeps {
  sql: SqlRunner;
  /** «Удалить разговор» в кабинете агента: сообщения, заявки и чат клиента. */
  dropConversation: (userId: string, agentId: string, conversationId: string) => Promise<unknown>;
  now?: () => number;
}

const SAME_PERSON = `SELECT d.id, d.agent_id, d.conversation_id FROM deals d`;

export interface Erased {
  deals: number;
  documents: number;
  conversations: number;
}

const DOCUMENT = `customer = NULL, body = $3, lines = '[]'::jsonb, details = '{}'::jsonb,
  status = 'cancelled', link_hash = NULL, link_until = NULL, updated_at = $4::timestamptz,
  source_key = CASE WHEN source_key LIKE 'from:%' THEN NULL ELSE source_key END`;

interface WipedDeal {
  id: string;
  agent_id: string | null;
  conversation_id: string | null;
}

export class CustomerErase {
  constructor(private readonly deps: CustomerEraseDeps) {}

  private at() {
    return new Date((this.deps.now ?? Date.now)()).toISOString();
  }

  /** `null` — сделки нет или она чужая. */
  async byDeal(userId: string, dealId: string): Promise<Erased | null> {
    const deals = await this.deps.sql.query<WipedDeal>(
      `${SAME_PERSON}
         JOIN deals chosen ON chosen.id = $2 AND chosen.user_id = $1
        WHERE d.user_id = $1 AND (d.id = chosen.id OR d.contact_key = chosen.contact_key
           OR d.customer_id = chosen.customer_id)`,
      [userId, dealId],
    );
    return deals.length === 0 ? null : this.wipe(userId, deals);
  }

  /** Карточка клиента вместе со всеми его сделками. `null` — клиента нет или он чужой. */
  async byCustomer(userId: string, customerId: string): Promise<Erased | null> {
    const mine = await this.deps.sql.query(
      'SELECT 1 FROM customers WHERE id = $2 AND user_id = $1',
      [userId, customerId],
    );
    if (mine.length === 0) return null;
    const deals = await this.deps.sql.query<WipedDeal>(
      `${SAME_PERSON} JOIN customers c ON c.id = $2 AND c.user_id = $1
        WHERE d.user_id = $1 AND (d.customer_id = c.id OR d.contact_key IN (c.phone_key, c.mail_key))`,
      [userId, customerId],
    );
    const erased = await this.wipe(userId, deals);
    // Сделок могло не быть: тогда карточку убирает не `wipe`.
    await this.deps.sql.query('DELETE FROM customers WHERE id = $2 AND user_id = $1', [
      userId,
      customerId,
    ]);
    return erased;
  }

  private async wipe(userId: string, deals: readonly WipedDeal[]): Promise<Erased> {
    if (deals.length === 0) return { deals: 0, documents: 0, conversations: 0 };
    // Сначала разговоры: иначе следующий обход завёл бы по ним сделку заново. Сбой после этого не
    // страшен — сделка на месте, и кнопку можно нажать ещё раз.
    const chats = new Map(
      deals.flatMap((deal) =>
        deal.agent_id && deal.conversation_id
          ? [[deal.conversation_id, deal.agent_id] as const]
          : [],
      ),
    );
    for (const [conversationId, agentId] of chats) {
      await this.deps.dropConversation(userId, agentId, conversationId);
    }
    const [row] = await this.deps.sql.query<{ documents: number | string }>(
      `WITH same AS (SELECT jsonb_array_elements_text($2::text::jsonb) AS id),
       papers AS (
         UPDATE outgoing_documents SET ${DOCUMENT}
          WHERE user_id = $1 AND deal_id IN (SELECT id FROM same) RETURNING id),
       incoming AS (
         UPDATE incoming_documents SET counterparty = NULL, details = '{}'::jsonb,
                telegram_file_id = NULL, updated_at = $4::timestamptz
          WHERE user_id = $1 AND deal_id IN (SELECT id FROM same)),
       money AS (
         UPDATE ledger_entries SET note = NULL, updated_at = $4::timestamptz
          WHERE user_id = $1 AND deal_id IN (SELECT id FROM same)),
       tasks AS (
         UPDATE staff_tasks SET text = $3, updated_at = $4::timestamptz
          WHERE user_id = $1 AND deal_id IN (SELECT id FROM same)),
       leads AS (
         -- Заявка, разговор которой удалили раньше.
         DELETE FROM bot_leads WHERE user_id = $1 AND 'lead:' || id IN (
            SELECT source_key FROM deals WHERE user_id = $1 AND id IN (SELECT id FROM same))),
       runs AS (
         -- Заявка с формы: поля лежат в запуске сценария ещё 30 дней. Строка остаётся — повтор формы
         -- второй сделки не создаст.
         UPDATE scenario_runs SET data = '{}'::jsonb, lease_until = NULL, wake_at = NULL,
                status = CASE WHEN finished_at IS NULL THEN 'cancelled' ELSE status END,
                finished_at = coalesce(finished_at, $4::timestamptz), updated_at = $4::timestamptz
          WHERE user_id = $1 AND event_key LIKE 'form:%' AND event_key IN (
            SELECT source_key FROM deals WHERE user_id = $1 AND id IN (SELECT id FROM same))
          RETURNING id),
       cards AS (
         DELETE FROM customers c USING deals d
          WHERE c.user_id = $1 AND d.user_id = $1 AND d.id IN (SELECT id FROM same)
            AND (c.id = d.customer_id OR d.contact_key IN (c.phone_key, c.mail_key))),
       journal AS (
         -- Кто двигал этап, видно по «from» и «to»; имени и слов в строке больше нет.
         UPDATE ai_actions
            SET details = CASE WHEN action LIKE 'deal.%' THEN jsonb_strip_nulls(jsonb_build_object(
                  'from', details -> 'from', 'to', details -> 'to')) ELSE '{}'::jsonb END,
                target_url = NULL, target_ref = NULL, updated_at = $4::timestamptz,
                status = CASE WHEN status = 'waiting_owner' THEN 'expired' ELSE status END
          WHERE user_id = $1 AND (deal_id IN (SELECT id FROM same) OR run_id IN (SELECT id FROM runs))),
       wiped AS (
         -- Открытую закрываем: писать больше некому. Поля отмечены как правка владельца — ИИ их не
         -- заполнит снова.
         UPDATE deals SET title = $3, customer_name = NULL, customer_contact = NULL,
                contact_key = NULL, customer_id = NULL, conversation_id = NULL, next_step = NULL, next_step_on = NULL,
                snoozed_until = NULL, crm = NULL, crm_ref = NULL,
                owner_fields = ARRAY['title', 'customer', 'amount', 'next_step'],
                stage = CASE WHEN closed_at IS NULL THEN 'lost' ELSE stage END,
                stage_by = CASE WHEN closed_at IS NULL THEN 'owner' ELSE stage_by END,
                stage_at = CASE WHEN closed_at IS NULL THEN $4::timestamptz ELSE stage_at END,
                lost_reason = CASE WHEN closed_at IS NULL THEN 'other' ELSE lost_reason END,
                reached = CASE WHEN closed_at IS NULL
                  THEN reached || jsonb_build_object('lost', $5::text) ELSE reached END,
                closed_at = coalesce(closed_at, $4::timestamptz),
                version = version + 1, updated_at = $4::timestamptz
          WHERE user_id = $1 AND id IN (SELECT id FROM same))
       SELECT (SELECT count(*) FROM papers) AS documents`,
      [userId, JSON.stringify(deals.map(({ id }) => id)), ERASED_TITLE, this.at(), this.at()],
    );
    return {
      deals: deals.length,
      documents: Number(row?.documents ?? 0),
      conversations: chats.size,
    };
  }

  /** Готовый документ без сделки. Пояснение его оплаты — тоже. */
  async byDocument(userId: string, id: string): Promise<boolean> {
    const rows = await this.deps.sql.query(
      `WITH paper AS (
         UPDATE outgoing_documents SET ${DOCUMENT} WHERE user_id = $1 AND id = $2 RETURNING id),
       money AS (
         UPDATE ledger_entries SET note = NULL, updated_at = $4::timestamptz
          WHERE user_id = $1 AND source_key LIKE 'debt:' || $2 || ':%'
            AND EXISTS (SELECT 1 FROM paper))
       SELECT id FROM paper`,
      [userId, id, ERASED_TITLE, this.at()],
    );
    return rows.length > 0;
  }
}
