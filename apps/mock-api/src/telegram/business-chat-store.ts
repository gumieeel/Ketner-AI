/**
 * Чаты клиентов в личном Telegram владельца (docs/PRODUCT_V2.md, 1.3 и 1.6; таблица
 * `telegram_business_chats`, миграция 0026). Строка на пару «подключение — чат клиента».
 *
 * - `lastInboundAt` — последнее сообщение клиента: окно 24 часа права `can_reply` (1.2, п. 5);
 * - `ownerOutboundAt` — последнее сообщение, которое владелец написал сам: агент молчит 30 минут;
 * - `conversationId` — разговор Ketner (`bot_conversations`, visitor_id `tgb:<chat_id>`). Создаётся,
 *   только когда агент взялся за чат; до этого хранятся лишь id чата и время;
 * - `aiSignedAt` — первый ответ агента ушёл с подписью «— ИИ-помощник <бизнес>» (решение владельца
 *   19.12.2026). Ставится одним `UPDATE … WHERE ai_signed_at IS NULL`: подпись не дублируется;
 * - `ignoredAt` / `ignoreReason` — «не отвечать в этом чате» (владелец или «личное», шаг 1c-2b).
 *
 * Строка удаляется вместе с подключением или разговором (каскад базы). Без базы — в памяти.
 */

import type { SqlRunner } from '../code/postgres-driver.js';

export type BusinessIgnoreReason = 'owner' | 'personal';

export interface TelegramBusinessChat {
  connectionId: string;
  chatId: number;
  conversationId: string | null;
  lastInboundAt: string | null;
  ownerOutboundAt: string | null;
  aiSignedAt: string | null;
  ignoredAt: string | null;
  ignoreReason: BusinessIgnoreReason | null;
}

export interface TelegramBusinessChatStore {
  get(connectionId: string, chatId: number): Promise<TelegramBusinessChat | null>;
  byConversation(conversationId: string): Promise<TelegramBusinessChat | null>;
  /** Клиент написал: время последнего входящего (строка создаётся). */
  noteInbound(connectionId: string, chatId: number, at: string): Promise<TelegramBusinessChat>;
  /** Владелец написал сам (строка создаётся). */
  noteOwnerOutbound(connectionId: string, chatId: number, at: string): Promise<void>;
  setConversation(connectionId: string, chatId: number, conversationId: string): Promise<void>;
  /** Подпись ещё не ставилась — ставится сейчас (`true`); уже стоит — `false`. */
  claimSignature(connectionId: string, chatId: number, at: string): Promise<boolean>;
  /** Сообщение с подписью не ушло — подпись снова свободна. */
  releaseSignature(connectionId: string, chatId: number, at: string): Promise<void>;
  /** Разговор удалён владельцем: строка чата уходит (в базе это уже сделал каскад). */
  forgetConversation(conversationId: string): Promise<void>;
  /** «Не отвечать в этом чате» (проверка «личное» или владелец; строка создаётся). */
  ignore(
    connectionId: string,
    chatId: number,
    reason: BusinessIgnoreReason,
    at: string,
  ): Promise<void>;
  /** «Отвечать в этом чате»: исключение снимается. `false` — чат не был исключён. */
  unignore(connectionId: string, chatId: number): Promise<boolean>;
  /** Исключённые чаты подключения, новые сверху (не больше `limit`). */
  listIgnored(connectionId: string, limit: number): Promise<TelegramBusinessChat[]>;
  /**
   * Ketner хоть раз видел сообщение, которое владелец написал сам (в любом чате подключения): пауза
   * «владелец пишет — агент молчит» работает, режим «Сам» можно включать (шаг 1d).
   */
  ownerSeen(connectionId: string): Promise<boolean>;
}

const empty = (connectionId: string, chatId: number): TelegramBusinessChat => ({
  connectionId,
  chatId,
  conversationId: null,
  lastInboundAt: null,
  ownerOutboundAt: null,
  aiSignedAt: null,
  ignoredAt: null,
  ignoreReason: null,
});

export class MemoryBusinessChatStore implements TelegramBusinessChatStore {
  readonly rows = new Map<string, TelegramBusinessChat>();

  private key(connectionId: string, chatId: number): string {
    return `${connectionId}:${chatId}`;
  }

  private row(connectionId: string, chatId: number): TelegramBusinessChat {
    const key = this.key(connectionId, chatId);
    let row = this.rows.get(key);
    if (!row) {
      row = empty(connectionId, chatId);
      this.rows.set(key, row);
    }
    return row;
  }

  async get(connectionId: string, chatId: number) {
    const row = this.rows.get(this.key(connectionId, chatId));
    return row ? { ...row } : null;
  }

  async byConversation(conversationId: string) {
    const row = [...this.rows.values()].find((item) => item.conversationId === conversationId);
    return row ? { ...row } : null;
  }

  async noteInbound(connectionId: string, chatId: number, at: string) {
    const row = this.row(connectionId, chatId);
    row.lastInboundAt = at;
    return { ...row };
  }

  async noteOwnerOutbound(connectionId: string, chatId: number, at: string) {
    this.row(connectionId, chatId).ownerOutboundAt = at;
  }

  async setConversation(connectionId: string, chatId: number, conversationId: string) {
    this.row(connectionId, chatId).conversationId = conversationId;
  }

  async claimSignature(connectionId: string, chatId: number, at: string) {
    const row = this.rows.get(this.key(connectionId, chatId));
    if (!row || row.aiSignedAt) return false;
    row.aiSignedAt = at;
    return true;
  }

  async releaseSignature(connectionId: string, chatId: number, at: string) {
    const row = this.rows.get(this.key(connectionId, chatId));
    if (row?.aiSignedAt === at) row.aiSignedAt = null;
  }

  async forgetConversation(conversationId: string) {
    for (const [key, row] of [...this.rows])
      if (row.conversationId === conversationId) this.rows.delete(key);
  }

  async ignore(connectionId: string, chatId: number, reason: BusinessIgnoreReason, at: string) {
    const row = this.row(connectionId, chatId);
    row.ignoredAt = at;
    row.ignoreReason = reason;
  }

  async unignore(connectionId: string, chatId: number) {
    const row = this.rows.get(this.key(connectionId, chatId));
    if (!row?.ignoredAt) return false;
    row.ignoredAt = null;
    row.ignoreReason = null;
    return true;
  }

  async listIgnored(connectionId: string, limit: number) {
    return [...this.rows.values()]
      .filter((row) => row.connectionId === connectionId && row.ignoredAt)
      .sort((a, b) => (b.ignoredAt ?? '').localeCompare(a.ignoredAt ?? ''))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async ownerSeen(connectionId: string) {
    return [...this.rows.values()].some(
      (row) => row.connectionId === connectionId && row.ownerOutboundAt !== null,
    );
  }
}

interface ChatRow {
  connection_id: string;
  chat_id: string | number;
  conversation_id: string | null;
  last_inbound_at: string | Date | null;
  owner_outbound_at: string | Date | null;
  ai_signed_at: string | Date | null;
  ignored_at: string | Date | null;
  ignore_reason: BusinessIgnoreReason | null;
}

const COLUMNS =
  'connection_id, chat_id, conversation_id, last_inbound_at, owner_outbound_at, ai_signed_at, ' +
  'ignored_at, ignore_reason';

const iso = (value: string | Date | null) =>
  value === null ? null : new Date(value).toISOString();

function toChat(row: ChatRow): TelegramBusinessChat {
  return {
    connectionId: row.connection_id,
    chatId: Number(row.chat_id),
    conversationId: row.conversation_id,
    lastInboundAt: iso(row.last_inbound_at),
    ownerOutboundAt: iso(row.owner_outbound_at),
    aiSignedAt: iso(row.ai_signed_at),
    ignoredAt: iso(row.ignored_at),
    ignoreReason: row.ignore_reason,
  };
}

export class PostgresBusinessChatStore implements TelegramBusinessChatStore {
  constructor(private readonly sql: SqlRunner) {}

  async get(connectionId: string, chatId: number) {
    const rows = await this.sql.query<ChatRow>(
      `SELECT ${COLUMNS} FROM telegram_business_chats WHERE connection_id = $1 AND chat_id = $2`,
      [connectionId, chatId],
    );
    return rows[0] ? toChat(rows[0]) : null;
  }

  async byConversation(conversationId: string) {
    const rows = await this.sql.query<ChatRow>(
      `SELECT ${COLUMNS} FROM telegram_business_chats WHERE conversation_id = $1`,
      [conversationId],
    );
    return rows[0] ? toChat(rows[0]) : null;
  }

  async noteInbound(connectionId: string, chatId: number, at: string) {
    const rows = await this.sql.query<ChatRow>(
      `INSERT INTO telegram_business_chats (connection_id, chat_id, last_inbound_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (connection_id, chat_id) DO UPDATE
         SET last_inbound_at = EXCLUDED.last_inbound_at, updated_at = now()
       RETURNING ${COLUMNS}`,
      [connectionId, chatId, at],
    );
    return toChat(rows[0]!);
  }

  async noteOwnerOutbound(connectionId: string, chatId: number, at: string) {
    await this.sql.query(
      `INSERT INTO telegram_business_chats (connection_id, chat_id, owner_outbound_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (connection_id, chat_id) DO UPDATE
         SET owner_outbound_at = EXCLUDED.owner_outbound_at, updated_at = now()`,
      [connectionId, chatId, at],
    );
  }

  async setConversation(connectionId: string, chatId: number, conversationId: string) {
    await this.sql.query(
      `UPDATE telegram_business_chats SET conversation_id = $3, updated_at = now()
        WHERE connection_id = $1 AND chat_id = $2`,
      [connectionId, chatId, conversationId],
    );
  }

  async claimSignature(connectionId: string, chatId: number, at: string) {
    const rows = await this.sql.query(
      `UPDATE telegram_business_chats SET ai_signed_at = $3, updated_at = now()
        WHERE connection_id = $1 AND chat_id = $2 AND ai_signed_at IS NULL
        RETURNING chat_id`,
      [connectionId, chatId, at],
    );
    return rows.length > 0;
  }

  async releaseSignature(connectionId: string, chatId: number, at: string) {
    await this.sql.query(
      `UPDATE telegram_business_chats SET ai_signed_at = NULL, updated_at = now()
        WHERE connection_id = $1 AND chat_id = $2 AND ai_signed_at = $3`,
      [connectionId, chatId, at],
    );
  }

  async forgetConversation() {
    // Каскад базы уже удалил строку вместе с разговором.
  }

  async ignore(connectionId: string, chatId: number, reason: BusinessIgnoreReason, at: string) {
    await this.sql.query(
      `INSERT INTO telegram_business_chats (connection_id, chat_id, ignored_at, ignore_reason)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (connection_id, chat_id) DO UPDATE
         SET ignored_at = EXCLUDED.ignored_at, ignore_reason = EXCLUDED.ignore_reason,
             updated_at = now()`,
      [connectionId, chatId, at, reason],
    );
  }

  async unignore(connectionId: string, chatId: number) {
    const rows = await this.sql.query(
      `UPDATE telegram_business_chats SET ignored_at = NULL, ignore_reason = NULL, updated_at = now()
        WHERE connection_id = $1 AND chat_id = $2 AND ignored_at IS NOT NULL RETURNING chat_id`,
      [connectionId, chatId],
    );
    return rows.length > 0;
  }

  async listIgnored(connectionId: string, limit: number) {
    const rows = await this.sql.query<ChatRow>(
      `SELECT ${COLUMNS} FROM telegram_business_chats
        WHERE connection_id = $1 AND ignored_at IS NOT NULL
        ORDER BY ignored_at DESC LIMIT $2`,
      [connectionId, limit],
    );
    return rows.map(toChat);
  }

  async ownerSeen(connectionId: string) {
    const rows = await this.sql.query<{ seen: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM telegram_business_chats
         WHERE connection_id = $1 AND owner_outbound_at IS NOT NULL) AS seen`,
      [connectionId],
    );
    return rows[0]?.seen === true;
  }
}
