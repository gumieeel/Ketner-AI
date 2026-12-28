/**
 * Откуда берутся события сделки (docs/SKILLS_V4.md, 2.1): заявки, формы, письма, цена в ответе,
 * запись, сообщения клиента — всё уже лежит в базе. Читаем за отрезок времени одним и тем же кодом и
 * первые 30 дней, и последнюю минуту. Текст разговора отсюда уходит только в название сделки.
 */

import { conversationChannel, isBusinessChat } from '../builder/owner-takeover.js';
import { asksNotToWrite, namesPrice } from '../builder/sales-stage.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import type { DealEvent, DealSource } from './deals.js';

type Row = Record<string, string | null>;
type Reader = (sql: SqlRunner, params: [string, string, string]) => Promise<DealEvent[]>;

const at = (value: unknown) => new Date(value as string).toISOString();

export function sourceOf(visitorId: string | null): DealSource {
  if (visitorId === null) return 'web';
  return isBusinessChat({ visitorId }) ? 'telegram_personal' : conversationChannel({ visitorId });
}

/** Просьба не писать закрывает сделку, поэтому берём только короткое сообщение, где кроме неё ничего. */
const OPT_OUT_MAX = 120;

/** Контакт, оставленный в чате или на странице. */
const leads: Reader = async (sql, params) =>
  (
    await sql.query<Row>(
      `SELECT l.id, l.solution_id, c.id AS conversation_id, c.visitor_id, l.name, l.contact,
              l.question, l.created_at
         FROM bot_leads l LEFT JOIN bot_conversations c ON c.id = l.conversation_id
        WHERE l.user_id = $1 AND l.created_at >= $2::timestamptz AND l.created_at <= $3::timestamptz`,
      params,
    )
  ).map((row) => ({
    kind: 'lead',
    at: at(row.created_at),
    agentId: row.solution_id!,
    conversationId: row.conversation_id!,
    sourceKey: row.conversation_id === null ? `lead:${row.id}` : null,
    source: sourceOf(row.visitor_id!),
    title: row.question || 'Просит связаться',
    name: row.name!,
    contact: row.contact!,
  }));

/** Формы сайта, которые обработал сценарий; остальные приходят сразу из приёма (`formDeal`). */
const forms: Reader = async (sql, params) =>
  (
    await sql.query<Row>(
      `SELECT DISTINCT ON (r.event_key) r.event_key, s.agent_id, r.created_at,
              r.data ->> 'event.name' AS name, r.data ->> 'event.contact' AS contact,
              r.data ->> 'event.question' AS question
         FROM scenario_runs r JOIN scenarios s ON s.id = r.scenario_id
        WHERE r.user_id = $1 AND r.mode = 'live' AND r.event_key LIKE 'form:%'
          AND r.created_at >= $2::timestamptz AND r.created_at <= $3::timestamptz
        ORDER BY r.event_key, r.created_at`,
      params,
    )
  ).map((row) => formDeal(row.agent_id!, row.event_key!, at(row.created_at), row));

export function formDeal(
  agentId: string | null,
  key: string,
  when: string,
  fields: { name?: string | null; contact?: string | null; question?: string | null },
): DealEvent {
  return {
    kind: 'form',
    at: when,
    agentId,
    conversationId: null,
    sourceKey: key,
    source: 'form',
    title: fields.question || 'Заявка с сайта',
    name: fields.name ?? null,
    contact: fields.contact ?? null,
  };
}

/** Письма, которые разбор назвал заявкой. Время — когда разобрали: письмо могло ждать. */
const letters: Reader = async (sql, params) =>
  (
    await sql.query<Row>(
      `SELECT m.id, a.solution_id, m.received_at, m.from_name, COALESCE(m.reply_to, m.from_address)
              AS contact, COALESCE(NULLIF(m.subject, ''), m.summary) AS title
         FROM email_messages m JOIN email_accounts a ON a.id = m.account_id
        WHERE m.user_id = $1 AND m.triage_status = 'done' AND m.category = 'lead'
          AND m.updated_at >= $2::timestamptz AND m.updated_at <= $3::timestamptz`,
      params,
    )
  ).map((row) => ({
    kind: 'letter',
    at: at(row.received_at),
    agentId: row.solution_id!,
    conversationId: null,
    sourceKey: `letter:${row.id}`,
    source: 'mail',
    title: row.title || 'Письмо',
    name: row.from_name!,
    contact: row.contact!,
  }));

/** Агент или владелец назвал клиенту цену. Название — вопрос, на который ответили ценой. */
const prices: Reader = async (sql, params) =>
  (
    await sql.query<Row>(
      `SELECT c.id AS conversation_id, c.solution_id, c.visitor_id, m.content, m.created_at,
              (SELECT q.content FROM bot_messages q
                WHERE q.conversation_id = c.id AND q.role = 'user' AND q.created_at <= m.created_at
                ORDER BY q.created_at DESC LIMIT 1) AS question
         FROM bot_conversations c JOIN bot_messages m ON m.conversation_id = c.id
        WHERE c.user_id = $1 AND c.updated_at >= $2::timestamptz
          AND c.solution_id IN (SELECT id FROM solutions WHERE user_id = $1)
          AND m.role = 'assistant' AND m.status = 'complete' AND m.content ~ '[0-9]'
          AND m.created_at >= $2::timestamptz AND m.created_at <= $3::timestamptz`,
      params,
    )
  )
    .filter((row) => namesPrice(row.content!))
    .map((row) => ({
      kind: 'price',
      at: at(row.created_at),
      agentId: row.solution_id!,
      conversationId: row.conversation_id!,
      sourceKey: null,
      source: sourceOf(row.visitor_id!),
      title: row.question || 'Спросили цену',
      name: null,
      contact: null,
    }));

/**
 * Запись подтверждена; перенос — та же запись. Подтвердить владелец мог позже, а менялась строка и
 * потом (напоминание), поэтому ищем по изменению, а временем события считаем создание.
 */
const bookings: Reader = async (sql, params) =>
  (
    await sql.query<Row>(
      `SELECT b.conversation_id, b.solution_id, c.visitor_id, b.service_name, b.customer_name,
              b.customer_contact, b.created_at
         FROM agent_bookings b JOIN bot_conversations c ON c.id = b.conversation_id
        WHERE b.user_id = $1 AND b.status = 'confirmed' AND b.rescheduled_from IS NULL
          AND b.updated_at >= $2::timestamptz AND b.updated_at <= $3::timestamptz`,
      params,
    )
  ).map((row) => ({
    kind: 'booking',
    at: at(row.created_at),
    agentId: row.solution_id!,
    conversationId: row.conversation_id!,
    sourceKey: null,
    source: sourceOf(row.visitor_id!),
    title: row.service_name!,
    name: row.customer_name!,
    contact: row.customer_contact!,
  }));

/** Последнее сообщение клиента за отрезок: разговор идёт или просит не писать. */
const messages: Reader = async (sql, params) =>
  (
    await sql.query<Row>(
      `SELECT DISTINCT ON (c.id) c.id AS conversation_id, c.solution_id, c.visitor_id, m.content,
              m.created_at
         FROM bot_conversations c JOIN bot_messages m ON m.conversation_id = c.id
        WHERE c.user_id = $1 AND c.updated_at >= $2::timestamptz
          AND c.solution_id IN (SELECT id FROM solutions WHERE user_id = $1)
          AND m.role = 'user'
          AND m.created_at >= $2::timestamptz AND m.created_at <= $3::timestamptz
        ORDER BY c.id, m.created_at DESC`,
      params,
    )
  ).map((row) => ({
    kind:
      row.content!.length <= OPT_OUT_MAX && asksNotToWrite(row.content!) ? 'opt_out' : 'message',
    at: at(row.created_at),
    agentId: row.solution_id!,
    conversationId: row.conversation_id!,
    sourceKey: null,
    source: sourceOf(row.visitor_id!),
    title: '',
    name: null,
    contact: null,
  }));

/** Всё, что случилось у владельца с `from` по `to` включительно. */
export async function dealEvents(
  sql: SqlRunner,
  userId: string,
  from: string,
  to: string,
): Promise<DealEvent[]> {
  const found: DealEvent[] = [];
  for (const read of [leads, forms, letters, prices, bookings, messages]) {
    found.push(...(await read(sql, [userId, from, to])));
  }
  return found;
}
