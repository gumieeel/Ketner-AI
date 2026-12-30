/**
 * Сотрудники и поручения в Postgres (docs/SKILLS_V4.md, раздел 5; таблицы 0038). Со стороны владельца
 * в каждом запросе есть `user_id`, со стороны сотрудника — номер его чата. Секрет ссылки не хранится:
 * только sha256.
 */

import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import {
  INVITE_DAYS,
  STAFF_MAX,
  TASKS_OPEN_MAX,
  type StaffMember,
  type StaffTask,
} from './staff.js';

type Row = Record<string, unknown>;
const DAY = 86_400_000;
/** Как у контакта в закрытой сделке. */
const KEEP_MONTHS = 12;

const MEMBER = 'id, name, telegram_chat_id, invite_until';
const TASK = `t.id, t.user_id, t.staff_id, t.text, t.due_at, t.status, t.trouble_at, t.delivered_at,
  t.finished_at, t.created_at, s.name AS staff, s.telegram_chat_id`;
const time = (value: unknown) => (value ? new Date(value as string).toISOString() : null);

const toMember = (row: Row): StaffMember => ({
  id: String(row.id),
  name: String(row.name),
  joined: row.telegram_chat_id !== null,
  inviteUntil: time(row.invite_until),
});
/** Поручение вместе с тем, кому писать. */
export interface TaskRow extends StaffTask {
  userId: string;
  chatId: string | null;
}
const toTask = (row: Row): TaskRow => ({
  id: String(row.id),
  userId: String(row.user_id),
  staffId: String(row.staff_id),
  staff: String(row.staff),
  chatId: row.telegram_chat_id === null ? null : String(row.telegram_chat_id),
  text: String(row.text),
  dueAt: time(row.due_at),
  status: row.status as StaffTask['status'],
  trouble: row.trouble_at !== null,
  delivered: row.delivered_at !== null,
  finishedAt: time(row.finished_at),
  createdAt: time(row.created_at)!,
});

export class StaffStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly now: () => number = Date.now,
  ) {}

  private at(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  // ─── Сотрудники ─────────────────────────────────────────────────────────────

  async members(userId: string): Promise<StaffMember[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${MEMBER} FROM staff_members WHERE user_id = $1 AND removed_at IS NULL
        ORDER BY lower(name), id LIMIT ${STAFF_MAX}`,
      [userId],
    );
    return rows.map(toMember);
  }

  /** `null` — людей уже предел. */
  async add(userId: string, name: string, inviteHash: string): Promise<StaffMember | null> {
    const [row] = await this.sql.query<Row>(
      `INSERT INTO staff_members (id, user_id, name, invite_hash, invite_until, created_at, updated_at)
       SELECT $1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $6::timestamptz
        WHERE (SELECT count(*) FROM staff_members WHERE user_id = $2 AND removed_at IS NULL)
              < ${STAFF_MAX}
       RETURNING ${MEMBER}`,
      [
        `sf${newDraftId().slice(-24)}`,
        userId,
        name,
        inviteHash,
        this.at(this.now() + INVITE_DAYS * DAY),
        this.at(),
      ],
    );
    return row ? toMember(row) : null;
  }

  /** Новая ссылка; прежняя перестаёт работать. Подключённому не нужна — `null`. */
  async invite(userId: string, id: string, inviteHash: string): Promise<StaffMember | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE staff_members SET invite_hash = $3, invite_until = $4::timestamptz,
              updated_at = $5::timestamptz
        WHERE id = $1 AND user_id = $2 AND removed_at IS NULL AND telegram_chat_id IS NULL
        RETURNING ${MEMBER}`,
      [id, userId, inviteHash, this.at(this.now() + INVITE_DAYS * DAY), this.at()],
    );
    return row ? toMember(row) : null;
  }

  async rename(userId: string, id: string, name: string): Promise<StaffMember | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE staff_members SET name = $3, updated_at = $4::timestamptz
        WHERE id = $1 AND user_id = $2 AND removed_at IS NULL RETURNING ${MEMBER}`,
      [id, userId, name, this.at()],
    );
    return row ? toMember(row) : null;
  }

  /** Убрать: чат стирается, открытые поручения отменяются. `null` — такого нет. */
  async remove(userId: string, id: string): Promise<{ name: string } | null> {
    const [row] = await this.sql.query<Row>(
      `WITH gone AS (
         UPDATE staff_members SET removed_at = $3::timestamptz, updated_at = $3::timestamptz,
                telegram_chat_id = NULL, joined_at = NULL, invite_hash = NULL, invite_until = NULL
          WHERE id = $1 AND user_id = $2 AND removed_at IS NULL RETURNING id, name
       ), tasks AS (
         UPDATE staff_tasks SET status = 'cancelled', finished_at = $3::timestamptz,
                remind_at = NULL, updated_at = $3::timestamptz
          WHERE user_id = $2 AND status = 'open' AND staff_id IN (SELECT id FROM gone)
       )
       SELECT name FROM gone`,
      [id, userId, this.at()],
    );
    return row ? { name: String(row.name) } : null;
  }

  /**
   * Сотрудник открыл ссылку. `null` — ссылка чужая, старая или уже сработала; `same` — этот чат уже
   * подключён к тому же бизнесу под другим именем.
   */
  async join(
    inviteHash: string,
    chatId: string,
  ): Promise<{ userId: string; member: StaffMember } | 'same' | null> {
    const [row] = await this.sql
      .query<Row>(
        `UPDATE staff_members SET telegram_chat_id = $2, joined_at = $3::timestamptz,
                invite_hash = NULL, invite_until = NULL, updated_at = $3::timestamptz
          WHERE invite_hash = $1 AND invite_until > $3::timestamptz AND removed_at IS NULL
          RETURNING user_id, ${MEMBER}`,
        [inviteHash, chatId, this.at()],
      )
      .catch((error: unknown) => {
        if ((error as { code?: string }).code === '23505') return ['same' as const];
        throw error;
      });
    if (row === 'same') return 'same';
    return row ? { userId: String(row.user_id), member: toMember(row) } : null;
  }

  /** Где работает этот чат: у одного человека бизнесов может быть несколько. */
  async places(chatId: string): Promise<Array<{ userId: string; staffId: string; name: string }>> {
    const rows = await this.sql.query<Row>(
      `SELECT id, user_id, name FROM staff_members
        WHERE telegram_chat_id = $1 AND removed_at IS NULL ORDER BY joined_at LIMIT 20`,
      [chatId],
    );
    return rows.map((row) => ({
      userId: String(row.user_id),
      staffId: String(row.id),
      name: String(row.name),
    }));
  }

  /** Сотрудник отключился сам: остаётся в списке владельца, чат стирается. */
  async leave(chatId: string): Promise<Array<{ userId: string; name: string }>> {
    const rows = await this.sql.query<Row>(
      `UPDATE staff_members SET telegram_chat_id = NULL, joined_at = NULL,
              updated_at = $2::timestamptz
        WHERE telegram_chat_id = $1 RETURNING user_id, name`,
      [chatId, this.at()],
    );
    return rows.map((row) => ({ userId: String(row.user_id), name: String(row.name) }));
  }

  /** Срок хранения: убранные сотрудники с поручениями и закрытые поручения — 12 месяцев. */
  async purge(): Promise<void> {
    const over = `< $1::timestamptz - make_interval(months => ${KEEP_MONTHS})`;
    await this.sql.query(`DELETE FROM staff_members WHERE removed_at ${over}`, [this.at()]);
    await this.sql.query(`DELETE FROM staff_tasks WHERE finished_at ${over}`, [this.at()]);
  }

  // ─── Поручения ──────────────────────────────────────────────────────────────

  /**
   * Записать. `fresh: false` — это сообщение уже записано; `null` — сотрудника нет или открытых
   * поручений предел.
   */
  async assign(
    userId: string,
    input: {
      staffId: string;
      text: string;
      dueAt: number | null;
      remindAt: number | null;
      sourceKey: string | null;
    },
  ): Promise<{ task: TaskRow; fresh: boolean } | null> {
    const id = `st${newDraftId().slice(-24)}`;
    const made = await this.sql.query<Row>(
      `INSERT INTO staff_tasks
         (id, user_id, staff_id, text, due_at, remind_at, status, source_key, created_at, updated_at)
       SELECT $1, s.user_id, s.id, $4, $5::timestamptz, $6::timestamptz, 'open', $7,
              $8::timestamptz, $8::timestamptz
         FROM staff_members s
        WHERE s.id = $3 AND s.user_id = $2 AND s.removed_at IS NULL
          AND (SELECT count(*) FROM staff_tasks WHERE user_id = $2 AND status = 'open')
              < ${TASKS_OPEN_MAX}
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        id,
        userId,
        input.staffId,
        input.text,
        input.dueAt === null ? null : this.at(input.dueAt),
        input.remindAt === null ? null : this.at(input.remindAt),
        input.sourceKey,
        this.at(),
      ],
    );
    if (made.length > 0) {
      const task = await this.task(userId, id);
      return task && { task, fresh: true };
    }
    if (input.sourceKey === null) return null;
    const [row] = await this.sql.query<Row>(
      `SELECT ${TASK} FROM staff_tasks t JOIN staff_members s ON s.id = t.staff_id
        WHERE t.user_id = $1 AND t.source_key = $2`,
      [userId, input.sourceKey],
    );
    return row ? { task: toTask(row), fresh: false } : null;
  }

  async task(userId: string, id: string): Promise<TaskRow | null> {
    const [row] = await this.sql.query<Row>(
      `SELECT ${TASK} FROM staff_tasks t JOIN staff_members s ON s.id = t.staff_id
        WHERE t.id = $1 AND t.user_id = $2`,
      [id, userId],
    );
    return row ? toTask(row) : null;
  }

  /** Открытые; сначала с ближайшим сроком. */
  async open(userId: string): Promise<TaskRow[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${TASK} FROM staff_tasks t JOIN staff_members s ON s.id = t.staff_id
        WHERE t.user_id = $1 AND t.status = 'open'
        ORDER BY t.due_at NULLS LAST, t.created_at, t.id LIMIT ${TASKS_OPEN_MAX}`,
      [userId],
    );
    return rows.map(toTask);
  }

  /** Сделанные с этого времени. */
  async doneSince(userId: string, since: number): Promise<TaskRow[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${TASK} FROM staff_tasks t JOIN staff_members s ON s.id = t.staff_id
        WHERE t.user_id = $1 AND t.status = 'done' AND t.finished_at >= $2::timestamptz
        ORDER BY t.finished_at DESC, t.id LIMIT ${TASKS_OPEN_MAX}`,
      [userId, this.at(since)],
    );
    return rows.map(toTask);
  }

  /** Открытые поручения этого чата, всех его бизнесов. */
  async ofChat(chatId: string): Promise<TaskRow[]> {
    const rows = await this.sql.query<Row>(
      `SELECT ${TASK} FROM staff_tasks t JOIN staff_members s ON s.id = t.staff_id
        WHERE s.telegram_chat_id = $1 AND s.removed_at IS NULL AND t.status = 'open'
        ORDER BY t.due_at NULLS LAST, t.created_at, t.id LIMIT 30`,
      [chatId],
    );
    return rows.map(toTask);
  }

  /**
   * Взять первую отправку поручения: `false` — его уже передали или передают сейчас. Подключение
   * сотрудника, обход и новое поручение могут совпасть, а сообщение должно быть одно.
   */
  async takeDelivery(id: string): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE staff_tasks SET delivered_at = $2::timestamptz
        WHERE id = $1 AND delivered_at IS NULL RETURNING id`,
      [id, this.at()],
    );
    return rows.length > 0;
  }

  /** Telegram не принял: поручение снова не передано. */
  async undelivered(id: string): Promise<void> {
    await this.sql.query(`UPDATE staff_tasks SET delivered_at = NULL WHERE id = $1`, [id]);
  }

  /** Владелец закрывает: сделано или отменить. `null` — уже закрыто или чужое. */
  async close(userId: string, id: string, status: 'done' | 'cancelled'): Promise<TaskRow | null> {
    const rows = await this.sql.query(
      `UPDATE staff_tasks SET status = $3, finished_at = $4::timestamptz, remind_at = NULL,
              updated_at = $4::timestamptz
        WHERE id = $1 AND user_id = $2 AND status = 'open' RETURNING id`,
      [id, userId, status, this.at()],
    );
    return rows.length > 0 ? this.task(userId, id) : null;
  }

  /** Кнопка сотрудника: только своё и только из своего чата. `null` — закрыто, чужое или уже нажато. */
  async answer(chatId: string, id: string, what: 'done' | 'trouble'): Promise<TaskRow | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE staff_tasks t
          SET status = CASE WHEN $3 = 'done' THEN 'done' ELSE t.status END,
              finished_at = CASE WHEN $3 = 'done' THEN $4::timestamptz END,
              remind_at = CASE WHEN $3 = 'done' THEN NULL ELSE t.remind_at END,
              trouble_at = CASE WHEN $3 = 'trouble' THEN $4::timestamptz ELSE t.trouble_at END,
              updated_at = $4::timestamptz
         FROM staff_members s
        WHERE t.id = $1 AND s.id = t.staff_id AND s.telegram_chat_id = $2
          AND s.removed_at IS NULL AND t.status = 'open' AND ($3 = 'done' OR t.trouble_at IS NULL)
        RETURNING t.user_id`,
      [id, chatId, what, this.at()],
    );
    return row ? this.task(String(row.user_id), id) : null;
  }

  /**
   * Чьё время пришло. Отметка сдвигается до отправки: второй сервер того же не возьмёт, а обрыв не
   * пришлёт дважды. `late` — срок вышел: говорим владельцу, а не сотруднику.
   */
  async claimDue(limit: number): Promise<Array<{ task: TaskRow; late: boolean }>> {
    const rows = await this.sql.query<Row>(
      `WITH due AS (
         SELECT id FROM staff_tasks WHERE remind_at <= $1::timestamptz
          ORDER BY remind_at LIMIT $2 FOR UPDATE SKIP LOCKED
       ), taken AS (
         UPDATE staff_tasks t
            SET remind_at = CASE WHEN t.due_at > $1::timestamptz THEN t.due_at END
           FROM due WHERE t.id = due.id RETURNING t.*
       )
       SELECT ${TASK} FROM taken t JOIN staff_members s ON s.id = t.staff_id`,
      [this.at(), limit],
    );
    return rows.map((row) => {
      const task = toTask(row);
      return { task, late: task.dueAt === null || Date.parse(task.dueAt) <= this.now() };
    });
  }

  // ─── Вечерний итог ──────────────────────────────────────────────────────────

  /** У кого есть что рассказать: открытые поручения или сделанные за сутки. */
  async accounts(limit: number): Promise<string[]> {
    const rows = await this.sql.query<Row>(
      `SELECT DISTINCT user_id FROM staff_tasks
        WHERE status = 'open' OR (status = 'done' AND finished_at >= $1::timestamptz)
        ORDER BY user_id LIMIT $2`,
      [this.at(this.now() - DAY), limit],
    );
    return rows.map((row) => String(row.user_id));
  }

  /** Присылать ли итог; пока владелец не выключил — да. */
  async evening(userId: string): Promise<boolean> {
    const [row] = await this.sql.query<Row>(
      `SELECT settings #>> '{staff,evening}' AS evening FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    return row?.evening !== 'false';
  }

  async setEvening(userId: string, on: boolean): Promise<void> {
    await this.sql.query(
      `INSERT INTO business_profiles (user_id, settings)
       VALUES ($1, jsonb_build_object('staff', $2::text::jsonb))
       ON CONFLICT (user_id) DO UPDATE
          SET settings = business_profiles.settings || jsonb_build_object('staff',
                COALESCE(business_profiles.settings -> 'staff', '{}'::jsonb) || $2::text::jsonb)`,
      [userId, JSON.stringify({ evening: on })],
    );
  }

  /** Взять день: второй раз за вечер итога не будет. */
  async claimDay(userId: string, day: string): Promise<boolean> {
    const rows = await this.sql.query(
      `INSERT INTO business_profiles (user_id, settings)
       VALUES ($1, jsonb_build_object('staff', jsonb_build_object('day', $2::text)))
       ON CONFLICT (user_id) DO UPDATE
          SET settings = business_profiles.settings || jsonb_build_object('staff',
                COALESCE(business_profiles.settings -> 'staff', '{}'::jsonb)
                  || jsonb_build_object('day', $2::text))
        WHERE business_profiles.settings #>> '{staff,day}' IS DISTINCT FROM $2::text
       RETURNING user_id`,
      [userId, day],
    );
    return rows.length > 0;
  }
}
