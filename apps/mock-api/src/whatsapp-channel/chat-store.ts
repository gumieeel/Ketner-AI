/**
 * Чаты клиентов в канале WhatsApp (таблица `whatsapp_chats`, миграция 0020): текущий разговор, окно
 * обслуживания 24 часа (`last_inbound_at`), «стоп» и шаг диалога заявки (docs/WHATSAPP_CHANNEL.md,
 * разделы 4–6, 9).
 *
 * Адрес клиента (`wa_user`: номер или BSUID) живёт, пока есть разговор: строка удаляется вместе с
 * разговором, каналом или решением (каскад базы). Без базы — в памяти (тесты и запуск без Postgres).
 */

import type { SqlRunner } from '../code/postgres-driver.js';

export type LeadStep = 'name' | 'contact';

export interface WhatsAppChat {
  channelId: string;
  waUser: string;
  conversationId: string;
  /** Последнее сообщение клиента: окно 24 часа считается от него. */
  lastInboundAt: string;
  /** Клиент написал «стоп»: молчим, пока не напишет снова. */
  stoppedAt: string | null;
  leadStep: LeadStep | null;
  leadName: string | null;
  updatedAt: string;
}

/** Адрес клиента, который принимает база (`wa_user` в 0020). */
export const WA_USER = /^[A-Za-z0-9._:-]{3,128}$/;

export interface WhatsAppChatStore {
  get(channelId: string, waUser: string): Promise<WhatsAppChat | null>;
  byConversation(conversationId: string): Promise<WhatsAppChat | null>;
  /** Клиент написал: текущий разговор, окно от `inboundAt`, «стоп» снимается. */
  upsert(
    channelId: string,
    waUser: string,
    conversationId: string,
    inboundAt: Date,
  ): Promise<WhatsAppChat>;
  markStopped(channelId: string, waUser: string): Promise<void>;
  /** Шаг диалога заявки; `null` — диалога нет (имя стирается). Имя — только на шаге `contact`. */
  setLead(
    channelId: string,
    waUser: string,
    step: LeadStep | null,
    name?: string | null,
  ): Promise<void>;
  /** Разговор удалён владельцем: строка чата уходит (в базе это уже сделал каскад). */
  forgetConversation(conversationId: string): Promise<void>;
}

export function createMemoryWhatsAppChatStore(now: () => Date = () => new Date()) {
  const rows = new Map<string, WhatsAppChat>();
  const key = (channelId: string, waUser: string) => `${channelId}:${waUser}`;
  const store: WhatsAppChatStore & { rows: Map<string, WhatsAppChat> } = {
    rows,
    async get(channelId, waUser) {
      const row = rows.get(key(channelId, waUser));
      return row ? { ...row } : null;
    },
    async byConversation(conversationId) {
      const row = [...rows.values()].find((item) => item.conversationId === conversationId);
      return row ? { ...row } : null;
    },
    async upsert(channelId, waUser, conversationId, inboundAt) {
      const previous = rows.get(key(channelId, waUser));
      const row: WhatsAppChat = {
        channelId,
        waUser,
        conversationId,
        // Окно только растёт: повтор старого сообщения Meta не сдвигает его назад.
        lastInboundAt:
          previous && Date.parse(previous.lastInboundAt) > inboundAt.getTime()
            ? previous.lastInboundAt
            : inboundAt.toISOString(),
        stoppedAt: null,
        leadStep: previous?.leadStep ?? null,
        leadName: previous?.leadName ?? null,
        updatedAt: now().toISOString(),
      };
      rows.set(key(channelId, waUser), row);
      return { ...row };
    },
    async markStopped(channelId, waUser) {
      const row = rows.get(key(channelId, waUser));
      if (!row) return;
      row.stoppedAt = now().toISOString();
      row.leadStep = null;
      row.leadName = null;
    },
    async setLead(channelId, waUser, step, name = null) {
      const row = rows.get(key(channelId, waUser));
      if (!row) return;
      row.leadStep = step;
      row.leadName = step === 'contact' ? name : null;
      row.updatedAt = now().toISOString();
    },
    async forgetConversation(conversationId) {
      for (const [rowKey, row] of rows)
        if (row.conversationId === conversationId) rows.delete(rowKey);
    },
  };
  return store;
}

interface ChatRow {
  channel_id: string;
  wa_user: string;
  conversation_id: string;
  last_inbound_at: Date | string;
  stopped_at: Date | string | null;
  lead_step: LeadStep | null;
  lead_name: string | null;
  updated_at: Date | string;
}

const toChat = (row: ChatRow): WhatsAppChat => ({
  channelId: row.channel_id,
  waUser: row.wa_user,
  conversationId: row.conversation_id,
  lastInboundAt: new Date(row.last_inbound_at).toISOString(),
  stoppedAt: row.stopped_at ? new Date(row.stopped_at).toISOString() : null,
  leadStep: row.lead_step,
  leadName: row.lead_name,
  updatedAt: new Date(row.updated_at).toISOString(),
});

const COLUMNS =
  'channel_id, wa_user, conversation_id, last_inbound_at, stopped_at, lead_step, lead_name, updated_at';

export function createPostgresWhatsAppChatStore(sql: SqlRunner): WhatsAppChatStore {
  return {
    async get(channelId, waUser) {
      const rows = await sql.query<ChatRow>(
        `SELECT ${COLUMNS} FROM whatsapp_chats WHERE channel_id = $1 AND wa_user = $2`,
        [channelId, waUser],
      );
      return rows[0] ? toChat(rows[0]) : null;
    },
    async byConversation(conversationId) {
      const rows = await sql.query<ChatRow>(
        `SELECT ${COLUMNS} FROM whatsapp_chats WHERE conversation_id = $1 LIMIT 1`,
        [conversationId],
      );
      return rows[0] ? toChat(rows[0]) : null;
    },
    async upsert(channelId, waUser, conversationId, inboundAt) {
      // Окно только растёт: повтор старого сообщения Meta не сдвигает его назад.
      const rows = await sql.query<ChatRow>(
        `INSERT INTO whatsapp_chats (channel_id, wa_user, conversation_id, last_inbound_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (channel_id, wa_user) DO UPDATE SET
           conversation_id = EXCLUDED.conversation_id,
           last_inbound_at = GREATEST(whatsapp_chats.last_inbound_at, EXCLUDED.last_inbound_at),
           stopped_at = NULL,
           updated_at = now()
         RETURNING ${COLUMNS}`,
        [channelId, waUser, conversationId, inboundAt.toISOString()],
      );
      return toChat(rows[0]!);
    },
    async markStopped(channelId, waUser) {
      await sql.query(
        `UPDATE whatsapp_chats SET stopped_at = now(), lead_step = NULL, lead_name = NULL,
           updated_at = now()
          WHERE channel_id = $1 AND wa_user = $2`,
        [channelId, waUser],
      );
    },
    async setLead(channelId, waUser, step, name = null) {
      await sql.query(
        `UPDATE whatsapp_chats SET lead_step = $3, lead_name = $4, updated_at = now()
          WHERE channel_id = $1 AND wa_user = $2`,
        [channelId, waUser, step, step === 'contact' ? name : null],
      );
    },
    async forgetConversation(conversationId) {
      await sql.query('DELETE FROM whatsapp_chats WHERE conversation_id = $1', [conversationId]);
    },
  };
}

/** Хранилище, которое переходит на Postgres после миграций (db/sync.ts); до того — память. */
export function createWhatsAppChatStore(): WhatsAppChatStore & {
  attachSql(sql: SqlRunner): void;
} {
  let active: WhatsAppChatStore = createMemoryWhatsAppChatStore();
  return {
    get: (channelId, waUser) => active.get(channelId, waUser),
    byConversation: (conversationId) => active.byConversation(conversationId),
    upsert: (channelId, waUser, conversationId, inboundAt) =>
      active.upsert(channelId, waUser, conversationId, inboundAt),
    markStopped: (channelId, waUser) => active.markStopped(channelId, waUser),
    setLead: (channelId, waUser, step, name) => active.setLead(channelId, waUser, step, name),
    forgetConversation: (conversationId) => active.forgetConversation(conversationId),
    attachSql(sql) {
      active = createPostgresWhatsAppChatStore(sql);
    },
  };
}
