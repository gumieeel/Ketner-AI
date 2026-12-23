/**
 * Напоминания замолчавшему клиенту (docs/PRODUCT_V2.md, 1.4; таблица `conversation_followups`,
 * миграция 0027). Строка — шаг цепочки, привязанной к последнему сообщению клиента
 * (`anchorMessageId`). Здесь только переходы состояния; сроки и отправка — business-followups.ts.
 *
 * Не больше одного раза: перед отправкой строка переходит в `failed` («исход неизвестен») вместе с
 * текстом, после успеха — в `sent`. Процесс упал между ними — строка остаётся `failed`, второй
 * попытки нет.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import { newDraftId } from '../builder/draft-mode.js';

export type FollowupStep = 1 | 2 | 3;
export type FollowupDeliveryKind = 'bot' | 'owner';
export type FollowupStatus =
  'scheduled' | 'drafted' | 'sent' | 'owner_sent' | 'skipped' | 'cancelled' | 'failed';
export type FollowupSkipReason =
  | 'opt_out'
  | 'closed'
  | 'handed_over'
  | 'booked'
  | 'taken_over'
  | 'window_closed'
  | 'quiet_hours'
  | 'disabled'
  | 'expired';

export interface Followup {
  id: string;
  userId: string;
  solutionId: string;
  conversationId: string;
  anchorMessageId: string;
  step: FollowupStep;
  dueAt: string;
  delivery: FollowupDeliveryKind;
  status: FollowupStatus;
  skipReason: FollowupSkipReason | null;
  content: string | null;
  sentMessageId: string | null;
  repliedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type NewFollowup = Pick<
  Followup,
  'userId' | 'solutionId' | 'conversationId' | 'anchorMessageId' | 'step' | 'dueAt' | 'delivery'
>;

/** Напоминания агента за период — строка отчёта о пользе (`builder/weekly-leads.ts`, 4b). */
export interface FollowupCount {
  ownerId: string;
  solutionId: string;
  /** Отправил бот (сам или после «Отправить»); отправленное владельцем вручную — не здесь. */
  sent: number;
  /** Разговоров, где клиент ответил после напоминания; попросивший не писать — не «вернулся». */
  returned: number;
}

export interface FollowupStore {
  /** Шаги цепочки; уже созданный шаг того же сообщения клиента не меняется. */
  plan(rows: readonly NewFollowup[], at: string): Promise<void>;
  /** Наступил срок: старые первыми. */
  due(at: string, limit: number): Promise<Followup[]>;
  /** Напоминание владельца по id (чужое или нет такого — `null`). */
  get(ownerId: string, id: string): Promise<Followup | null>;
  /** Готовые тексты без решения — «Входящие» владельца; ближайший срок первым. */
  listReady(ownerId: string, limit: number): Promise<Followup[]>;
  /** Текст готов, ждёт владельца. `false` — строка уже не `scheduled`. */
  draft(id: string, content: string, at: string): Promise<boolean>;
  /** Перед отправкой: `from` → `failed` с текстом. `false` — строку уже взяли или сняли. */
  claim(id: string, from: 'scheduled' | 'drafted', content: string, at: string): Promise<boolean>;
  /** Ушло клиенту (после `claim`). */
  sent(id: string, messageId: string, at: string): Promise<void>;
  /** Точно не ушло (после `claim`): окно закрыто, нет права, подключения или чат исключён. */
  notSent(id: string, reason: FollowupSkipReason, at: string): Promise<void>;
  /** Владелец отправил сам. `false` — не готово, уже решено или шаг бота. */
  ownerSent(ownerId: string, id: string, at: string): Promise<boolean>;
  /**
   * Владелец написал клиенту из Telegram, а текст напоминания уже ждал его: шаг выполнен. `false` —
   * готового шага владельца не было.
   */
  ownerWrote(conversationId: string, at: string): Promise<boolean>;
  /** Снять ждущий шаг. */
  skip(id: string, reason: FollowupSkipReason, at: string): Promise<boolean>;
  /** Снять все ждущие шаги разговора. */
  stop(conversationId: string, reason: FollowupSkipReason, at: string): Promise<number>;
  /** Клиент написал: ждущие шаги отменены, последнее ушедшее напоминание получило ответ. */
  inbound(conversationId: string, at: string): Promise<void>;
  /** Бот уже напоминал в этом разговоре с `since`. */
  botSentSince(conversationId: string, since: string): Promise<boolean>;
  /** Готовые тексты без решения: бота — со сроком раньше `botBefore`, владельца — `ownerBefore`. */
  expire(botBefore: string, ownerBefore: string, at: string): Promise<number>;
  /** Отправленное и вернувшиеся клиенты за `[from, to)`, по решениям; без нулевых строк. */
  followupCountsBetween(from: string, to: string): Promise<FollowupCount[]>;
}

/** `fu` + 24 символа base32hex (проверяет база): id в кнопках бота Ketner. */
export const newFollowupId = () => `fu${newDraftId().slice(2)}`;

const OPEN: ReadonlySet<FollowupStatus> = new Set(['scheduled', 'drafted']);

export class MemoryFollowupStore implements FollowupStore {
  readonly rows = new Map<string, Followup>();
  /** Разговоры, где попросили не писать (в базе — `bot_conversations.followups_opt_out_at`). */
  private readonly optedOut = new Set<string>();

  private open(conversationId: string): Followup[] {
    return [...this.rows.values()].filter(
      (row) => row.conversationId === conversationId && OPEN.has(row.status),
    );
  }

  async plan(rows: readonly NewFollowup[], at: string) {
    for (const row of rows) {
      const exists = [...this.rows.values()].some(
        (item) =>
          item.conversationId === row.conversationId &&
          item.anchorMessageId === row.anchorMessageId &&
          item.step === row.step,
      );
      if (exists) continue;
      const id = newFollowupId();
      this.rows.set(id, {
        ...row,
        id,
        status: 'scheduled',
        skipReason: null,
        content: null,
        sentMessageId: null,
        repliedAt: null,
        createdAt: at,
        updatedAt: at,
      });
    }
  }

  async due(at: string, limit: number) {
    return [...this.rows.values()]
      .filter((row) => row.status === 'scheduled' && row.dueAt <= at)
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async get(ownerId: string, id: string) {
    const row = this.rows.get(id);
    return row && row.userId === ownerId ? { ...row } : null;
  }

  async listReady(ownerId: string, limit: number) {
    return [...this.rows.values()]
      .filter((row) => row.userId === ownerId && row.status === 'drafted')
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  private change(id: string, from: readonly FollowupStatus[], patch: Partial<Followup>): boolean {
    const row = this.rows.get(id);
    if (!row || !from.includes(row.status)) return false;
    Object.assign(row, patch);
    return true;
  }

  async draft(id: string, content: string, at: string) {
    return this.change(id, ['scheduled'], { status: 'drafted', content, updatedAt: at });
  }

  async claim(id: string, from: 'scheduled' | 'drafted', content: string, at: string) {
    return this.change(id, [from], { status: 'failed', content, updatedAt: at });
  }

  async sent(id: string, messageId: string, at: string) {
    this.change(id, ['failed'], { status: 'sent', sentMessageId: messageId, updatedAt: at });
  }

  async notSent(id: string, reason: FollowupSkipReason, at: string) {
    this.change(id, ['failed'], { status: 'skipped', skipReason: reason, updatedAt: at });
  }

  async ownerSent(ownerId: string, id: string, at: string) {
    const row = this.rows.get(id);
    if (!row || row.userId !== ownerId || row.delivery !== 'owner') return false;
    return this.change(id, ['drafted'], { status: 'owner_sent', updatedAt: at });
  }

  async ownerWrote(conversationId: string, at: string) {
    const ready = this.open(conversationId).filter(
      (row) => row.status === 'drafted' && row.delivery === 'owner',
    );
    for (const row of ready) Object.assign(row, { status: 'owner_sent', updatedAt: at });
    return ready.length > 0;
  }

  async skip(id: string, reason: FollowupSkipReason, at: string) {
    return this.change(id, [...OPEN], { status: 'skipped', skipReason: reason, updatedAt: at });
  }

  async stop(conversationId: string, reason: FollowupSkipReason, at: string) {
    if (reason === 'opt_out') this.optedOut.add(conversationId);
    const rows = this.open(conversationId);
    for (const row of rows) await this.skip(row.id, reason, at);
    return rows.length;
  }

  async inbound(conversationId: string, at: string) {
    for (const row of this.open(conversationId)) {
      Object.assign(row, { status: 'cancelled', updatedAt: at });
    }
    const last = [...this.rows.values()]
      .filter(
        (row) =>
          row.conversationId === conversationId &&
          (row.status === 'sent' || row.status === 'owner_sent'),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (last) last.repliedAt ??= at;
  }

  async botSentSince(conversationId: string, since: string) {
    return [...this.rows.values()].some(
      (row) =>
        row.conversationId === conversationId &&
        row.delivery === 'bot' &&
        (row.status === 'sent' || row.status === 'failed') &&
        row.updatedAt >= since,
    );
  }

  async expire(botBefore: string, ownerBefore: string, at: string) {
    let changed = 0;
    for (const row of this.rows.values()) {
      const before = row.delivery === 'bot' ? botBefore : ownerBefore;
      if (row.status !== 'drafted' || row.dueAt >= before) continue;
      Object.assign(row, { status: 'skipped', skipReason: 'expired', updatedAt: at });
      changed += 1;
    }
    return changed;
  }

  async followupCountsBetween(from: string, to: string) {
    const inside = (at: string | null) => at !== null && at >= from && at < to;
    const agents = new Map<string, FollowupCount & { conversations: Set<string> }>();
    for (const row of this.rows.values()) {
      const agent = agents.get(row.solutionId) ?? {
        ownerId: row.userId,
        solutionId: row.solutionId,
        sent: 0,
        returned: 0,
        conversations: new Set<string>(),
      };
      if (row.status === 'sent' && inside(row.updatedAt)) agent.sent += 1;
      if (inside(row.repliedAt) && !this.optedOut.has(row.conversationId)) {
        agent.conversations.add(row.conversationId);
      }
      agents.set(row.solutionId, agent);
    }
    return [...agents.values()]
      .map(({ conversations, ...agent }) => ({ ...agent, returned: conversations.size }))
      .filter((agent) => agent.sent > 0 || agent.returned > 0);
  }
}

interface FollowupRow {
  id: string;
  user_id: string;
  solution_id: string;
  conversation_id: string;
  anchor_message_id: string;
  step: number | string;
  due_at: string | Date;
  delivery: FollowupDeliveryKind;
  status: FollowupStatus;
  skip_reason: FollowupSkipReason | null;
  content: string | null;
  sent_message_id: string | null;
  replied_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

const COLUMNS =
  'id, user_id, solution_id, conversation_id, anchor_message_id, step, due_at, delivery, status, skip_reason, content, sent_message_id, replied_at, created_at, updated_at';

const iso = (value: string | Date) => new Date(value).toISOString();

const toFollowup = (row: FollowupRow): Followup => ({
  id: row.id,
  userId: row.user_id,
  solutionId: row.solution_id,
  conversationId: row.conversation_id,
  anchorMessageId: row.anchor_message_id,
  step: Number(row.step) as FollowupStep,
  dueAt: iso(row.due_at),
  delivery: row.delivery,
  status: row.status,
  skipReason: row.skip_reason,
  content: row.content,
  sentMessageId: row.sent_message_id,
  repliedAt: row.replied_at ? iso(row.replied_at) : null,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

export class PostgresFollowupStore implements FollowupStore {
  constructor(private readonly sql: SqlRunner) {}

  async plan(rows: readonly NewFollowup[], at: string) {
    for (const row of rows) {
      await this.sql.query(
        `INSERT INTO conversation_followups
           (id, user_id, solution_id, conversation_id, anchor_message_id, step, due_at, delivery, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, 'scheduled', $9::timestamptz, $9::timestamptz)
         ON CONFLICT (conversation_id, anchor_message_id, step) DO NOTHING`,
        [
          newFollowupId(),
          row.userId,
          row.solutionId,
          row.conversationId,
          row.anchorMessageId,
          row.step,
          row.dueAt,
          row.delivery,
          at,
        ],
      );
    }
  }

  async due(at: string, limit: number) {
    const rows = await this.sql.query<FollowupRow>(
      `SELECT ${COLUMNS} FROM conversation_followups
        WHERE status = 'scheduled' AND due_at <= $1::timestamptz ORDER BY due_at LIMIT $2`,
      [at, limit],
    );
    return rows.map(toFollowup);
  }

  async get(ownerId: string, id: string) {
    const rows = await this.sql.query<FollowupRow>(
      `SELECT ${COLUMNS} FROM conversation_followups WHERE id = $1 AND user_id = $2`,
      [id, ownerId],
    );
    return rows[0] ? toFollowup(rows[0]) : null;
  }

  async listReady(ownerId: string, limit: number) {
    const rows = await this.sql.query<FollowupRow>(
      `SELECT ${COLUMNS} FROM conversation_followups
        WHERE user_id = $1 AND status = 'drafted' ORDER BY due_at LIMIT $2`,
      [ownerId, limit],
    );
    return rows.map(toFollowup);
  }

  private async changed(text: string, params: unknown[]): Promise<number> {
    return (await this.sql.query(`UPDATE conversation_followups ${text} RETURNING id`, params))
      .length;
  }

  async draft(id: string, content: string, at: string) {
    const changed = await this.changed(
      `SET status = 'drafted', content = $2, updated_at = $3::timestamptz
        WHERE id = $1 AND status = 'scheduled'`,
      [id, content, at],
    );
    return changed > 0;
  }

  async claim(id: string, from: 'scheduled' | 'drafted', content: string, at: string) {
    const changed = await this.changed(
      `SET status = 'failed', content = $3, updated_at = $4::timestamptz
        WHERE id = $1 AND status = $2`,
      [id, from, content, at],
    );
    return changed > 0;
  }

  async sent(id: string, messageId: string, at: string) {
    await this.changed(
      `SET status = 'sent', sent_message_id = $2, updated_at = $3::timestamptz
        WHERE id = $1 AND status = 'failed'`,
      [id, messageId, at],
    );
  }

  async notSent(id: string, reason: FollowupSkipReason, at: string) {
    await this.changed(
      `SET status = 'skipped', skip_reason = $2, updated_at = $3::timestamptz
        WHERE id = $1 AND status = 'failed'`,
      [id, reason, at],
    );
  }

  async ownerSent(ownerId: string, id: string, at: string) {
    const changed = await this.changed(
      `SET status = 'owner_sent', updated_at = $3::timestamptz
        WHERE id = $1 AND user_id = $2 AND delivery = 'owner' AND status = 'drafted'`,
      [id, ownerId, at],
    );
    return changed > 0;
  }

  async ownerWrote(conversationId: string, at: string) {
    const changed = await this.changed(
      `SET status = 'owner_sent', updated_at = $2::timestamptz
        WHERE conversation_id = $1 AND delivery = 'owner' AND status = 'drafted'`,
      [conversationId, at],
    );
    return changed > 0;
  }

  async skip(id: string, reason: FollowupSkipReason, at: string) {
    const changed = await this.changed(
      `SET status = 'skipped', skip_reason = $2, updated_at = $3::timestamptz
        WHERE id = $1 AND status IN ('scheduled', 'drafted')`,
      [id, reason, at],
    );
    return changed > 0;
  }

  async stop(conversationId: string, reason: FollowupSkipReason, at: string) {
    return this.changed(
      `SET status = 'skipped', skip_reason = $2, updated_at = $3::timestamptz
        WHERE conversation_id = $1 AND status IN ('scheduled', 'drafted')`,
      [conversationId, reason, at],
    );
  }

  async inbound(conversationId: string, at: string) {
    await this.changed(
      `SET status = 'cancelled', updated_at = $2::timestamptz
        WHERE conversation_id = $1 AND status IN ('scheduled', 'drafted')`,
      [conversationId, at],
    );
    await this.changed(
      `SET replied_at = $2::timestamptz
        WHERE replied_at IS NULL AND id = (
          SELECT id FROM conversation_followups
           WHERE conversation_id = $1 AND status IN ('sent', 'owner_sent')
           ORDER BY updated_at DESC LIMIT 1)`,
      [conversationId, at],
    );
  }

  async botSentSince(conversationId: string, since: string) {
    const rows = await this.sql.query(
      `SELECT 1 FROM conversation_followups
        WHERE conversation_id = $1 AND delivery = 'bot' AND status IN ('sent', 'failed')
          AND updated_at >= $2::timestamptz LIMIT 1`,
      [conversationId, since],
    );
    return rows.length > 0;
  }

  async expire(botBefore: string, ownerBefore: string, at: string) {
    return this.changed(
      `SET status = 'skipped', skip_reason = 'expired', updated_at = $3::timestamptz
        WHERE status = 'drafted'
          AND due_at < CASE WHEN delivery = 'bot' THEN $1::timestamptz ELSE $2::timestamptz END`,
      [botBefore, ownerBefore, at],
    );
  }

  async followupCountsBetween(from: string, to: string) {
    // Раз в неделю и по небольшой таблице: отдельный индекс не нужен. `updated_at` у `sent` — время
    // отправки: ответ клиента пишет только `replied_at`.
    const rows = await this.sql.query<{
      user_id: string;
      solution_id: string;
      sent: string | number;
      returned: string | number;
    }>(
      `SELECT * FROM (
         SELECT f.user_id, f.solution_id,
                count(*) FILTER (
                  WHERE f.status = 'sent'
                    AND f.updated_at >= $1::timestamptz AND f.updated_at < $2::timestamptz) AS sent,
                count(DISTINCT f.conversation_id) FILTER (
                  WHERE f.replied_at >= $1::timestamptz AND f.replied_at < $2::timestamptz
                    AND c.followups_opt_out_at IS NULL) AS returned
           FROM conversation_followups f
           JOIN bot_conversations c ON c.id = f.conversation_id
          GROUP BY f.user_id, f.solution_id
       ) counts WHERE sent > 0 OR returned > 0`,
      [from, to],
    );
    return rows.map((row) => ({
      ownerId: row.user_id,
      solutionId: row.solution_id,
      sent: Number(row.sent),
      returned: Number(row.returned),
    }));
  }
}
