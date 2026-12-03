/**
 * Чаты клиентов в канале Telegram (таблица `telegram_chats`, миграция 0017): текущий разговор чата
 * и отметка «клиент заблокировал бота» (docs/TELEGRAM_CHANNEL.md, разделы 4 и 8), шаг диалога заявки
 * (`lead_step`: какой вопрос задан последним; `lead_name` — имя до вопроса о контакте).
 *
 * Строка удаляется вместе с разговором, каналом или решением (каскад базы): chat.id не живёт дольше
 * разговора. Без базы — в памяти (тесты и запуск без Postgres).
 */

import type { SqlRunner } from '../code/postgres-driver.js';

export interface TelegramChat {
  channelId: string;
  chatId: number;
  conversationId: string;
  /** 403 при отправке: клиент заблокировал бота или удалил аккаунт; новое сообщение снимает. */
  blockedAt: string | null;
  /** Диалог заявки: `name` — спросили имя, `contact` — спросили телефон или @ник. */
  leadStep: LeadStep | null;
  leadName: string | null;
  updatedAt: string;
}

export type LeadStep = 'name' | 'contact';

export interface TelegramChatStore {
  get(channelId: string, chatId: number): Promise<TelegramChat | null>;
  byConversation(conversationId: string): Promise<TelegramChat | null>;
  /** Клиент написал: текущий разговор чата; отметка блокировки снимается. */
  upsert(channelId: string, chatId: number, conversationId: string): Promise<TelegramChat>;
  markBlocked(channelId: string, chatId: number): Promise<void>;
  /** Шаг диалога заявки; `null` — диалога нет (имя стирается). Имя — только на шаге `contact`. */
  setLead(
    channelId: string,
    chatId: number,
    step: LeadStep | null,
    name?: string | null,
  ): Promise<void>;
  /** Разговор удалён владельцем: строка чата уходит (в базе это уже сделал каскад). */
  forgetConversation(conversationId: string): Promise<void>;
}

export function createMemoryTelegramChatStore(now: () => Date = () => new Date()) {
  const rows = new Map<string, TelegramChat>();
  const key = (channelId: string, chatId: number) => `${channelId}:${chatId}`;
  const store: TelegramChatStore & { rows: Map<string, TelegramChat> } = {
    rows,
    async get(channelId, chatId) {
      const row = rows.get(key(channelId, chatId));
      return row ? { ...row } : null;
    },
    async byConversation(conversationId) {
      const row = [...rows.values()].find((item) => item.conversationId === conversationId);
      return row ? { ...row } : null;
    },
    async upsert(channelId, chatId, conversationId) {
      const row: TelegramChat = {
        channelId,
        chatId,
        conversationId,
        blockedAt: null,
        leadStep: rows.get(key(channelId, chatId))?.leadStep ?? null,
        leadName: rows.get(key(channelId, chatId))?.leadName ?? null,
        updatedAt: now().toISOString(),
      };
      rows.set(key(channelId, chatId), row);
      return { ...row };
    },
    async setLead(channelId, chatId, step, name = null) {
      const row = rows.get(key(channelId, chatId));
      if (!row) return;
      row.leadStep = step;
      row.leadName = step === 'contact' ? name : null;
      row.updatedAt = now().toISOString();
    },
    async markBlocked(channelId, chatId) {
      const row = rows.get(key(channelId, chatId));
      if (row) row.blockedAt = now().toISOString();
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
  chat_id: string | number;
  conversation_id: string;
  blocked_at: Date | string | null;
  lead_step: LeadStep | null;
  lead_name: string | null;
  updated_at: Date | string;
}

const toChat = (row: ChatRow): TelegramChat => ({
  channelId: row.channel_id,
  chatId: Number(row.chat_id),
  conversationId: row.conversation_id,
  blockedAt: row.blocked_at ? new Date(row.blocked_at).toISOString() : null,
  leadStep: row.lead_step,
  leadName: row.lead_name,
  updatedAt: new Date(row.updated_at).toISOString(),
});

const COLUMNS =
  'channel_id, chat_id, conversation_id, blocked_at, lead_step, lead_name, updated_at';

export function createPostgresTelegramChatStore(sql: SqlRunner): TelegramChatStore {
  return {
    async get(channelId, chatId) {
      const rows = await sql.query<ChatRow>(
        `SELECT ${COLUMNS} FROM telegram_chats WHERE channel_id = $1 AND chat_id = $2`,
        [channelId, chatId],
      );
      return rows[0] ? toChat(rows[0]) : null;
    },
    async byConversation(conversationId) {
      const rows = await sql.query<ChatRow>(
        `SELECT ${COLUMNS} FROM telegram_chats WHERE conversation_id = $1 LIMIT 1`,
        [conversationId],
      );
      return rows[0] ? toChat(rows[0]) : null;
    },
    async upsert(channelId, chatId, conversationId) {
      const rows = await sql.query<ChatRow>(
        `INSERT INTO telegram_chats (channel_id, chat_id, conversation_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (channel_id, chat_id) DO UPDATE SET
           conversation_id = EXCLUDED.conversation_id, blocked_at = NULL, updated_at = now()
         RETURNING ${COLUMNS}`,
        [channelId, chatId, conversationId],
      );
      return toChat(rows[0]!);
    },
    async forgetConversation(conversationId) {
      await sql.query('DELETE FROM telegram_chats WHERE conversation_id = $1', [conversationId]);
    },
    async markBlocked(channelId, chatId) {
      await sql.query(
        `UPDATE telegram_chats SET blocked_at = now(), updated_at = now()
          WHERE channel_id = $1 AND chat_id = $2`,
        [channelId, chatId],
      );
    },
    async setLead(channelId, chatId, step, name = null) {
      await sql.query(
        `UPDATE telegram_chats SET lead_step = $3, lead_name = $4, updated_at = now()
          WHERE channel_id = $1 AND chat_id = $2`,
        [channelId, chatId, step, step === 'contact' ? name : null],
      );
    },
  };
}

/** Хранилище, которое переходит на Postgres после миграций (db/sync.ts); до того — память. */
export function createTelegramChatStore(): TelegramChatStore & {
  attachSql(sql: SqlRunner): void;
} {
  let active: TelegramChatStore = createMemoryTelegramChatStore();
  return {
    get: (channelId, chatId) => active.get(channelId, chatId),
    byConversation: (conversationId) => active.byConversation(conversationId),
    upsert: (channelId, chatId, conversationId) => active.upsert(channelId, chatId, conversationId),
    markBlocked: (channelId, chatId) => active.markBlocked(channelId, chatId),
    setLead: (channelId, chatId, step, name) => active.setLead(channelId, chatId, step, name),
    forgetConversation: (conversationId) => active.forgetConversation(conversationId),
    attachSql(sql) {
      active = createPostgresTelegramChatStore(sql);
    },
  };
}
