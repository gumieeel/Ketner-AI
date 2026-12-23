/**
 * Подключения Telegram Business (docs/PRODUCT_V2.md, 1.3; таблица `telegram_business_connections`,
 * миграция 0026). Строка на каждый `business_connection_id`.
 *
 * - `connected` — владелец найден в Ketner (`users.telegramChatId` = Telegram-аккаунт подключения);
 * - `pending_link` — аккаунта Ketner с этим Telegram ещё нет, `user_id` пустой;
 * - `disconnected` — владелец отключил бота в Telegram. Строка без владельца (`pending_link`) при
 *   отключении удаляется: хранить в ней нечего, а ограничение 0026 не даёт `disconnected` без владельца.
 *
 * У Telegram-аккаунта одно действующее подключение (уникальный индекс 0026): новое подключение того же
 * аккаунта сначала закрывает прежнее. Агент (`solution_id`) и режим сохраняются, пока владелец тот же;
 * сменился владелец — агент сбрасывается.
 */

import type { SqlRunner } from '../code/postgres-driver.js';

export type BusinessConnectionStatus = 'pending_link' | 'connected' | 'disconnected';
export type BusinessReplyMode = 'off' | 'draft' | 'auto';

export interface BusinessConnection {
  id: string;
  userId: string | null;
  solutionId: string | null;
  /** Telegram-аккаунт владельца (BusinessConnection.user.id). */
  tgUserId: number;
  /** Личный чат владельца с ботом Ketner: сюда — подсказки, кнопки, черновики. */
  userChatId: number;
  canReply: boolean;
  canReadMessages: boolean;
  isEnabled: boolean;
  mode: BusinessReplyMode;
  status: BusinessConnectionStatus;
  connectedAt: string;
  updatedAt: string;
}

/** Что пришло в обновлении `business_connection` и кого Ketner нашёл. */
export interface BusinessConnectionInput {
  id: string;
  userId: string | null;
  tgUserId: number;
  userChatId: number;
  canReply: boolean;
  canReadMessages: boolean;
  isEnabled: boolean;
}

export interface BusinessConnectionStore {
  get(id: string): Promise<BusinessConnection | null>;
  /**
   * Сохранить состояние из Telegram. Возвращает строку после сохранения; `null` — подключение без
   * владельца отключено (строка удалена или её не было).
   */
  save(input: BusinessConnectionInput): Promise<BusinessConnection | null>;
  /** Агент подключения; только владельцу и только у действующего (`connected`). */
  /** Смена агента выключает «Сам»: нового агента владелец ещё не проверял — «Черновик». */
  setSolution(
    userId: string,
    connectionId: string,
    solutionId: string | null,
  ): Promise<BusinessConnection | null>;
  /** Действующие подключения владельца (не `disconnected`). */
  activeForUser(userId: string): Promise<BusinessConnection[]>;
  /**
   * Действующие (`connected`) подключения, где отвечает этот агент. Их может быть несколько (агент
   * выбран в двух Telegram-аккаунтах): нужное находят по строке чата.
   */
  connectedForSolution(solutionId: string): Promise<BusinessConnection[]>;
  /** Режим ответа; только владельцу и только у действующего (`connected`). */
  setMode(
    userId: string,
    connectionId: string,
    mode: BusinessReplyMode,
  ): Promise<BusinessConnection | null>;
  /**
   * Владелец привязал этот Telegram к Ketner: ждущие подключения (`pending_link`) получают владельца
   * и становятся `connected`. Возвращает изменённые строки.
   */
  linkPending(tgUserId: number, userId: string): Promise<BusinessConnection[]>;
}

const clone = <T>(value: T): T => structuredClone(value);

function statusOf(input: BusinessConnectionInput): BusinessConnectionStatus {
  if (!input.isEnabled) return 'disconnected';
  return input.userId ? 'connected' : 'pending_link';
}

// ─── Память (тесты, локальный запуск без базы) ────────────────────────────────────────────────

export class MemoryBusinessConnectionStore implements BusinessConnectionStore {
  readonly rows = new Map<string, BusinessConnection>();

  constructor(private readonly clock: () => number = Date.now) {}

  async get(id: string) {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }

  async save(input: BusinessConnectionInput) {
    const now = new Date(this.clock()).toISOString();
    const status = statusOf(input);
    const previous = this.rows.get(input.id);
    if (status === 'disconnected' && !input.userId && !previous?.userId) {
      this.rows.delete(input.id);
      return null;
    }
    if (status !== 'disconnected') {
      // Прежнее действующее подключение того же аккаунта закрывается.
      for (const [id, row] of [...this.rows]) {
        if (id === input.id || row.tgUserId !== input.tgUserId || row.status === 'disconnected')
          continue;
        if (row.userId) {
          this.rows.set(id, { ...row, status: 'disconnected', isEnabled: false, updatedAt: now });
        } else this.rows.delete(id);
      }
    }
    // Отключение без найденного владельца — владелец остаётся прежним (строка не теряет его).
    const userId = input.userId ?? (status === 'disconnected' ? (previous?.userId ?? null) : null);
    const sameOwner = previous?.userId === userId;
    const row: BusinessConnection = {
      id: input.id,
      userId,
      solutionId: sameOwner ? (previous?.solutionId ?? null) : null,
      tgUserId: input.tgUserId,
      userChatId: input.userChatId,
      canReply: input.canReply,
      canReadMessages: input.canReadMessages,
      isEnabled: input.isEnabled,
      mode: previous?.mode ?? 'draft',
      status,
      connectedAt: previous && previous.status !== 'disconnected' ? previous.connectedAt : now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    return clone(row);
  }

  async setSolution(userId: string, connectionId: string, solutionId: string | null) {
    const row = this.rows.get(connectionId);
    if (!row || row.userId !== userId || row.status !== 'connected') return null;
    const mode: BusinessReplyMode =
      row.mode === 'auto' && row.solutionId !== solutionId ? 'draft' : row.mode;
    const next = { ...row, solutionId, mode, updatedAt: new Date(this.clock()).toISOString() };
    this.rows.set(row.id, next);
    return clone(next);
  }

  async activeForUser(userId: string) {
    return [...this.rows.values()]
      .filter((row) => row.userId === userId && row.status !== 'disconnected')
      .map(clone);
  }

  async connectedForSolution(solutionId: string) {
    return [...this.rows.values()]
      .filter((item) => item.solutionId === solutionId && item.status === 'connected')
      .map(clone);
  }

  async setMode(userId: string, connectionId: string, mode: BusinessReplyMode) {
    const row = this.rows.get(connectionId);
    if (!row || row.userId !== userId || row.status !== 'connected') return null;
    const next = { ...row, mode, updatedAt: new Date(this.clock()).toISOString() };
    this.rows.set(row.id, next);
    return clone(next);
  }

  async linkPending(tgUserId: number, userId: string) {
    const now = new Date(this.clock()).toISOString();
    const changed: BusinessConnection[] = [];
    for (const row of this.rows.values()) {
      if (row.tgUserId !== tgUserId || row.status !== 'pending_link') continue;
      const next = { ...row, userId, status: 'connected' as const, updatedAt: now };
      this.rows.set(row.id, next);
      changed.push(clone(next));
    }
    return changed;
  }

  /** Удаление аккаунта: строки владельца (чаты — каскадом в базе). */
  removeForUser(userId: string): number {
    let removed = 0;
    for (const [id, row] of [...this.rows])
      if (row.userId === userId && this.rows.delete(id)) removed += 1;
    return removed;
  }
}

// ─── Postgres ───────────────────────────────────────────────────────────────────────────────────

interface ConnectionRow {
  id: string;
  user_id: string | null;
  solution_id: string | null;
  tg_user_id: string | number;
  user_chat_id: string | number;
  can_reply: boolean;
  can_read_messages: boolean;
  is_enabled: boolean;
  mode: BusinessReplyMode;
  status: BusinessConnectionStatus;
  connected_at: string | Date;
  updated_at: string | Date;
}

const COLUMNS =
  'id, user_id, solution_id, tg_user_id, user_chat_id, can_reply, can_read_messages, is_enabled, ' +
  'mode, status, connected_at, updated_at';

const iso = (value: string | Date) => new Date(value).toISOString();

function toConnection(row: ConnectionRow): BusinessConnection {
  return {
    id: row.id,
    userId: row.user_id,
    solutionId: row.solution_id,
    tgUserId: Number(row.tg_user_id),
    userChatId: Number(row.user_chat_id),
    canReply: row.can_reply,
    canReadMessages: row.can_read_messages,
    isEnabled: row.is_enabled,
    mode: row.mode,
    status: row.status,
    connectedAt: iso(row.connected_at),
    updatedAt: iso(row.updated_at),
  };
}

export class PostgresBusinessConnectionStore implements BusinessConnectionStore {
  constructor(private readonly sql: SqlRunner) {}

  async get(id: string) {
    const rows = await this.sql.query<ConnectionRow>(
      `SELECT ${COLUMNS} FROM telegram_business_connections WHERE id = $1`,
      [id],
    );
    return rows[0] ? toConnection(rows[0]) : null;
  }

  async save(input: BusinessConnectionInput) {
    const status = statusOf(input);
    if (status === 'disconnected') {
      // Без владельца хранить нечего: строка удаляется (ограничение 0026 — `disconnected` с владельцем).
      await this.sql.query(
        `DELETE FROM telegram_business_connections WHERE id = $1 AND user_id IS NULL`,
        [input.id],
      );
      if (!input.userId) {
        const rows = await this.sql.query<ConnectionRow>(
          `UPDATE telegram_business_connections
              SET status = 'disconnected', is_enabled = false, can_reply = $2,
                  can_read_messages = $3, user_chat_id = $4, updated_at = now()
            WHERE id = $1 RETURNING ${COLUMNS}`,
          [input.id, input.canReply, input.canReadMessages, input.userChatId],
        );
        return rows[0] ? toConnection(rows[0]) : null;
      }
    } else {
      // Прежнее действующее подключение того же аккаунта: с владельцем — закрывается, без — удаляется.
      await this.sql.query(
        `DELETE FROM telegram_business_connections
          WHERE tg_user_id = $1 AND id <> $2 AND status = 'pending_link'`,
        [input.tgUserId, input.id],
      );
      await this.sql.query(
        `UPDATE telegram_business_connections
            SET status = 'disconnected', is_enabled = false, updated_at = now()
          WHERE tg_user_id = $1 AND id <> $2 AND status = 'connected'`,
        [input.tgUserId, input.id],
      );
    }
    const rows = await this.sql.query<ConnectionRow>(
      `INSERT INTO telegram_business_connections
         (id, user_id, tg_user_id, user_chat_id, can_reply, can_read_messages, is_enabled, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         solution_id = CASE WHEN telegram_business_connections.user_id IS NOT DISTINCT FROM EXCLUDED.user_id
                            THEN telegram_business_connections.solution_id END,
         tg_user_id = EXCLUDED.tg_user_id,
         user_chat_id = EXCLUDED.user_chat_id,
         can_reply = EXCLUDED.can_reply,
         can_read_messages = EXCLUDED.can_read_messages,
         is_enabled = EXCLUDED.is_enabled,
         status = EXCLUDED.status,
         connected_at = CASE WHEN telegram_business_connections.status = 'disconnected'
                             THEN now() ELSE telegram_business_connections.connected_at END,
         updated_at = now()
       RETURNING ${COLUMNS}`,
      [
        input.id,
        input.userId,
        input.tgUserId,
        input.userChatId,
        input.canReply,
        input.canReadMessages,
        input.isEnabled,
        status,
      ],
    );
    return toConnection(rows[0]!);
  }

  async setSolution(userId: string, connectionId: string, solutionId: string | null) {
    const rows = await this.sql.query<ConnectionRow>(
      `UPDATE telegram_business_connections SET solution_id = $3,
              mode = CASE WHEN mode = 'auto' AND solution_id IS DISTINCT FROM $3
                          THEN 'draft' ELSE mode END,
              updated_at = now()
        WHERE id = $1 AND user_id = $2 AND status = 'connected' RETURNING ${COLUMNS}`,
      [connectionId, userId, solutionId],
    );
    return rows[0] ? toConnection(rows[0]) : null;
  }

  async activeForUser(userId: string) {
    const rows = await this.sql.query<ConnectionRow>(
      `SELECT ${COLUMNS} FROM telegram_business_connections
        WHERE user_id = $1 AND status <> 'disconnected' ORDER BY connected_at`,
      [userId],
    );
    return rows.map(toConnection);
  }

  async connectedForSolution(solutionId: string) {
    const rows = await this.sql.query<ConnectionRow>(
      `SELECT ${COLUMNS} FROM telegram_business_connections
        WHERE solution_id = $1 AND status = 'connected' ORDER BY connected_at DESC`,
      [solutionId],
    );
    return rows.map(toConnection);
  }

  async setMode(userId: string, connectionId: string, mode: BusinessReplyMode) {
    const rows = await this.sql.query<ConnectionRow>(
      `UPDATE telegram_business_connections SET mode = $3, updated_at = now()
        WHERE id = $1 AND user_id = $2 AND status = 'connected' RETURNING ${COLUMNS}`,
      [connectionId, userId, mode],
    );
    return rows[0] ? toConnection(rows[0]) : null;
  }

  async linkPending(tgUserId: number, userId: string) {
    const rows = await this.sql.query<ConnectionRow>(
      `UPDATE telegram_business_connections SET user_id = $2, status = 'connected', updated_at = now()
        WHERE tg_user_id = $1 AND status = 'pending_link' RETURNING ${COLUMNS}`,
      [tgUserId, userId],
    );
    return rows.map(toConnection);
  }
}
