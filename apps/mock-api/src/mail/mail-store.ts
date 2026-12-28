/**
 * Почта владельца (docs/PRODUCT_V2.md, 2.3–2.4; таблицы `email_accounts` и `email_messages`,
 * миграция 0028): подключённые ящики и письма с разбором.
 *
 * - Пароль приложения хранится только зашифрованным (`mail-app-password`) и стирается при отключении.
 *   В `MailAccount` его нет: наружу отдаёт только `password()` — для входа в ящик.
 * - Ящик владельца — одна строка: повторное подключение оживляет прежнюю, поэтому уже разобранные
 *   письма не разбираются и не считаются обращением второй раз.
 * - Письмо — одна строка на `message_key` (sha256 Message-ID): повторный обход ничего не меняет.
 * - Обращение тарифа — письмо, разобранное моделью: `finish()` вернёт `true` одному вызову из
 *   скольких угодно, а счёт за месяц (`countTriaged`) берётся из самих писем.
 */

import { createHash } from 'node:crypto';
import { newDraftId } from '../builder/draft-mode.js';
import type { SqlRunner } from '../code/postgres-driver.js';
import { forgetEvents } from '../scenarios/erasure.js';
import type { RequestCount } from '../platform/request-count.js';
import { openToken, sealToken } from '../platform/token-crypto.js';
import { cleanLetterText, clip } from './letter-text.js';
import type { Letter, MailAmount, MailCategory, MailTriage } from './triage.js';

export const MAIL_PROVIDERS = ['gmail', 'yandex', 'mailru'] as const;
export type MailProvider = (typeof MAIL_PROVIDERS)[number];
export type MailAccountStatus = 'connected' | 'auth_failed' | 'disconnected';

/** Срок хранения — решение владельца 19.12.2026 (раздел 7, п. 5). */
export const MAIL_BODY_DAYS = 30;
export const MAIL_ROW_DAYS = 180;
/** Код состояния ящика: сегодня письма больше не читаются. */
export const DAILY_LIMIT_CODE = 'daily_limit';

export interface MailCursor {
  uidValidity: number;
  lastUid: number;
}

export interface MailAccount {
  id: string;
  userId: string;
  provider: MailProvider;
  address: string;
  status: MailAccountStatus;
  lastErrorCode: string | null;
  /** Чьими данными писать черновики; `null` — не выбран. */
  solutionId: string | null;
  /** `null` — ящик ещё не читали: берутся письма за последние дни. */
  cursor: MailCursor | null;
  lastOkAt: string | null;
}

export interface MailMessage {
  id: string;
  accountId: string;
  userId: string;
  /** Агент ящика. */
  solutionId: string | null;
  /** Для `In-Reply-To` ответа. */
  headerMessageId: string | null;
  receivedAt: string;
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
  subject: string | null;
  /** Без цитат и подписи; `null` — рассылка, уведомление или вышел срок хранения. */
  text: string | null;
}

/** Письмо, которое ждёт владельца: нужен ответ или разобрать не вышло. */
export interface WaitingLetter {
  id: string;
  /** Ящик, в который письмо пришло. */
  account: string;
  receivedAt: string;
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
  subject: string | null;
  text: string | null;
  /** `false` — разбора нет (нет тарифа или сбой модели): что в письме, решает владелец. */
  sorted: boolean;
  summary: string | null;
  draft: string | null;
}

/** Первые строки списка и сколько их всего. */
export interface Top<T> {
  total: number;
  items: T[];
}

/** Для утренней сводки (mail/digest.ts): письма, пришедшие в Ketner за период. */
export interface MailDigestData {
  /** `null` — без разбора (нет тарифа, сбой модели или ещё в очереди). */
  counts: Array<{ category: MailCategory | null; count: number }>;
  /** Нужен ответ, владелец ещё не закрыл; новые первыми. */
  toAnswer: Top<{ from: string; about: string | null }>;
  /** Суммы из писем-счетов. */
  invoices: Top<MailAmount & { from: string }>;
  /** Задачи со сроком на этот день — из всех хранимых писем, а не только за период. */
  tasks: Top<{ text: string; from: string }>;
}

/** Письмо из ящика. `triage` — если рассылку или уведомление узнали по заголовкам, без модели. */
export interface IncomingLetter {
  letter: Letter;
  messageId: string | null;
  replyTo: string | null;
  triage: MailTriage | null;
}

export interface MailStore {
  /** Подключить ящик (пароль уже проверен входом) или заменить пароль у подключённого. */
  connect(input: {
    userId: string;
    provider: MailProvider;
    address: string;
    password: string;
  }): Promise<MailAccount>;
  /** Действующие ящики владельца, в том числе с неверным паролем. */
  accountsOf(userId: string): Promise<MailAccount[]>;
  /** Агент для черновиков (проверен вызывающим). `null` — такого действующего ящика у владельца нет. */
  setAgent(
    userId: string,
    accountId: string,
    solutionId: string | null,
  ): Promise<MailAccount | null>;
  /** Стирает пароль. `false` — такого действующего ящика у владельца нет. */
  disconnect(userId: string, accountId: string): Promise<boolean>;
  /** Сколько писем осталось от отключённых ящиков владельца. */
  leftover(userId: string): Promise<number>;
  /**
   * Стереть письма отключённых ящиков, не дожидаясь срока. От разобранного письма остаётся пустая строка
   * (когда пришло и хеш): она держит счёт обращений тарифа. Сколько писем стёрто.
   */
  eraseLeftover(userId: string): Promise<number>;
  /** Кого обходить: `connected`, давно не тронутые — первыми (сбойный ящик не держит очередь). */
  toPoll(limit: number): Promise<MailAccount[]>;
  /**
   * Подключённые ящики, которые не удалось прочитать ни разу с `before` (для администратора). Дневной
   * предел писем и только что подключённый заново ящик — не сбой.
   */
  unread(before: string): Promise<Array<{ userId: string; code: string | null }>>;
  /** `null` — ящик не подключён или пароль не расшифровать (сменился BETTER_AUTH_SECRET). */
  password(accountId: string): Promise<string | null>;
  /** Ящик прочитан до `cursor`. */
  polled(accountId: string, cursor: MailCursor): Promise<void>;
  /**
   * Обход не удался. `auth` — пароль не подошёл: ящик больше не обходится. `true` — состояние
   * сменилось этим вызовом: владельца предупреждают один раз.
   */
  pollFailed(accountId: string, code: string, auth: boolean): Promise<boolean>;

  /** Сохранить письмо. `false` — уже есть или ящик отключили. */
  add(accountId: string, incoming: IncomingLetter): Promise<boolean>;
  /** Очередь разбора: старые первыми, не больше `perAccount` из ящика — один не займёт всю очередь. */
  queued(limit: number, perAccount: number): Promise<MailMessage[]>;
  /** Сохранить разбор. `true` — ровно один раз на письмо: это и есть обращение тарифа. */
  finish(messageId: string, triage: MailTriage, draft: string | null): Promise<boolean>;
  /** Разобрать не вышло: письмо видно владельцу без разбора, обращением не считается. */
  fail(messageId: string): Promise<boolean>;
  /** «Входящие»: письма с `since`, которые владелец ещё не закрыл, — новые первыми. */
  waiting(userId: string, since: string, limit: number): Promise<WaitingLetter[]>;
  /**
   * Владелец разобрался с письмом: ответил из своей почты (`replied`) или отвечать не будет.
   * `false` — такого письма у него нет или оно уже закрыто.
   */
  close(userId: string, messageId: string, replied: boolean): Promise<boolean>;
  /** У кого есть действующий ящик. */
  owners(): Promise<string[]>;
  /** Сводка писем, пришедших в `[since, until)`; `today` — дата `YYYY-MM-DD` для сроков задач. */
  digest(
    userId: string,
    period: { since: string; until: string; today: string },
    limit: number,
  ): Promise<MailDigestData>;
  /** Обращения тарифа за период: письма, пришедшие в `[since, until)` и разобранные моделью. */
  countTriaged(since: string, until: string, userId?: string): Promise<RequestCount[]>;
  /**
   * Для недельного отчёта: сколько писем разобрала модель (пришли в `[from, to)`) и на сколько писем с
   * черновиком владелец ответил в эти дни. У кого обоих чисел нет — того нет в списке.
   */
  weekCounts(from: string, to: string): Promise<MailWeekCount[]>;
  /** Срок хранения: стереть тексты старше 30 дней, удалить строки старше 180. */
  purge(now: string): Promise<{ bodies: number; rows: number }>;
}

export interface MailWeekCount {
  userId: string;
  triaged: number;
  answered: number;
}

const base32hexId = (prefix: string) => `${prefix}${newDraftId().slice(2)}`;

/** Одинаковый у повторной доставки одного письма. */
export function messageKey(letter: Letter, messageId: string | null): string {
  const id = messageId?.trim();
  return createHash('sha256')
    .update(
      id
        ? `id:${id}`
        : `letter:${JSON.stringify([letter.fromAddress.toLowerCase(), letter.subject ?? '', letter.receivedAt])}`,
    )
    .digest('hex');
}

/** Одна строка без управляющих символов (NUL Postgres не примет), не длиннее `max`; пустая — `null`. */
const line = (value: string | null, max: number): string | null =>
  clip((value ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim(), max) || null;

/** Поля строки письма: то, что пришло снаружи, приведено к ограничениям базы. */
function toRow(incoming: IncomingLetter) {
  const { letter, messageId, triage } = incoming;
  const address = (value: string | null) => {
    const clean = line(value, 1_000);
    return clean && clean.length >= 3 && clean.length <= 320 ? clean : null;
  };
  const header = line(messageId, 2_000);
  return {
    key: messageKey(letter, messageId),
    // Обрезанный Message-ID — чужой: ответ без него лучше.
    headerMessageId: header && header.length <= 998 ? header : null,
    receivedAt: letter.receivedAt,
    fromAddress: address(letter.fromAddress) ?? UNKNOWN_SENDER,
    fromName: line(letter.fromName, 200),
    replyTo: address(incoming.replyTo),
    subject: line(letter.subject, 500),
    // Текст рассылок и уведомлений не храним: он не нужен ни разбору, ни ответу.
    text: triage ? null : cleanLetterText(letter.text),
  };
}

const UNKNOWN_SENDER = 'unknown';

const DAY_MS = 86_400_000;
const daysBefore = (now: string, days: number) =>
  new Date(Date.parse(now) - days * DAY_MS).toISOString();

// ─── Память (тесты, локальный запуск без базы) ────────────────────────────────────────────────

type AccountState = MailAccount & {
  sealed: string | null;
  touched: number;
  createdAt: string;
  updatedAt: string;
};
type MessageState = Omit<MailMessage, 'solutionId'> & {
  key: string;
  status: 'queued' | 'done' | 'skipped' | 'failed';
  triage: MailTriage | null;
  draft: string | null;
  createdAt: string;
  closed: 'replied' | 'dismissed' | null;
  closedAt: string | null;
};

/** Владелец стёр письмо: у разобранного категория есть всегда. */
const isErased = (row: MessageState) => row.status === 'done' && row.triage === null;

export class MemoryMailStore implements MailStore {
  readonly accounts = new Map<string, AccountState>();
  readonly messages = new Map<string, MessageState>();

  private ticks = 0;

  constructor(
    private readonly secret: string,
    private readonly clock: () => number = Date.now,
  ) {}

  private now() {
    return new Date(this.clock()).toISOString();
  }

  private view({
    sealed: _sealed,
    touched: _touched,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...account
  }: AccountState): MailAccount {
    return structuredClone(account);
  }

  async connect(input: Parameters<MailStore['connect']>[0]) {
    const address = input.address.trim();
    const previous = [...this.accounts.values()].find(
      (row) => row.userId === input.userId && row.address.toLowerCase() === address.toLowerCase(),
    );
    const row: AccountState = {
      id: previous?.id ?? base32hexId('ma'),
      userId: input.userId,
      provider: input.provider,
      address,
      status: 'connected',
      lastErrorCode: null,
      solutionId: previous?.solutionId ?? null,
      cursor: previous && previous.status !== 'disconnected' ? previous.cursor : null,
      lastOkAt: previous?.lastOkAt ?? null,
      sealed: sealToken(input.password, this.secret, 'mail-app-password'),
      touched: (this.ticks += 1),
      createdAt: previous?.createdAt ?? this.now(),
      updatedAt: this.now(),
    };
    this.accounts.set(row.id, row);
    return this.view(row);
  }

  async accountsOf(userId: string) {
    return [...this.accounts.values()]
      .filter((row) => row.userId === userId && row.status !== 'disconnected')
      .map((row) => this.view(row));
  }

  async setAgent(userId: string, accountId: string, solutionId: string | null) {
    const row = this.accounts.get(accountId);
    if (!row || row.userId !== userId || row.status === 'disconnected') return null;
    row.solutionId = solutionId;
    return this.view(row);
  }

  async disconnect(userId: string, accountId: string) {
    const row = this.accounts.get(accountId);
    if (!row || row.userId !== userId || row.status === 'disconnected') return false;
    Object.assign(row, { status: 'disconnected', sealed: null, lastErrorCode: null });
    return true;
  }

  private left(userId: string) {
    return [...this.messages.values()].filter(
      (row) =>
        row.userId === userId &&
        this.accounts.get(row.accountId)?.status === 'disconnected' &&
        !isErased(row),
    );
  }

  async leftover(userId: string) {
    return this.left(userId).length;
  }

  async eraseLeftover(userId: string) {
    const rows = this.left(userId);
    for (const row of rows) {
      if (row.status !== 'done') this.messages.delete(row.id);
      else {
        Object.assign(row, {
          headerMessageId: null,
          fromAddress: UNKNOWN_SENDER,
          fromName: null,
          replyTo: null,
          subject: null,
          text: null,
          triage: null,
          draft: null,
          closed: 'dismissed',
        });
      }
    }
    return rows.length;
  }

  async toPoll(limit: number) {
    return [...this.accounts.values()]
      .filter((row) => row.status === 'connected')
      .sort((a, b) => a.touched - b.touched)
      .slice(0, limit)
      .map((row) => this.view(row));
  }

  async unread(before: string) {
    return [...this.accounts.values()]
      .filter(
        (row) =>
          row.status === 'connected' &&
          (row.lastOkAt ?? row.createdAt) < before &&
          (row.lastErrorCode === null
            ? row.updatedAt < before
            : row.lastErrorCode !== DAILY_LIMIT_CODE),
      )
      .map((row) => ({ userId: row.userId, code: row.lastErrorCode }));
  }

  async password(accountId: string) {
    const row = this.accounts.get(accountId);
    const sealed = row?.status === 'connected' ? row.sealed : null;
    return sealed ? (openToken(sealed, this.secret, 'mail-app-password') ?? null) : null;
  }

  async polled(accountId: string, cursor: MailCursor) {
    const row = this.accounts.get(accountId);
    if (row?.status !== 'connected') return;
    Object.assign(row, { cursor: { ...cursor }, lastOkAt: this.now(), lastErrorCode: null });
    row.updatedAt = this.now();
    row.touched = this.ticks += 1;
  }

  async pollFailed(accountId: string, code: string, auth: boolean) {
    const row = this.accounts.get(accountId);
    if (row?.status !== 'connected') return false;
    row.lastErrorCode = clip(code, 64);
    row.updatedAt = this.now();
    row.touched = this.ticks += 1;
    if (auth) row.status = 'auth_failed';
    return auth;
  }

  async add(accountId: string, incoming: IncomingLetter) {
    const account = this.accounts.get(accountId);
    if (!account || account.status === 'disconnected') return false;
    const row = toRow(incoming);
    const exists = [...this.messages.values()].some(
      (item) => item.accountId === accountId && item.key === row.key,
    );
    if (exists) return false;
    const id = base32hexId('em');
    this.messages.set(id, {
      ...row,
      id,
      accountId,
      userId: account.userId,
      status: incoming.triage ? 'skipped' : 'queued',
      triage: incoming.triage,
      draft: null,
      createdAt: this.now(),
      closed: null,
      closedAt: null,
    });
    return true;
  }

  async queued(limit: number, perAccount: number) {
    const taken = new Map<string, number>();
    return [...this.messages.values()]
      .filter((row) => {
        if (row.status !== 'queued') return false;
        if (this.accounts.get(row.accountId)?.status === 'disconnected') return false;
        const count = (taken.get(row.accountId) ?? 0) + 1;
        taken.set(row.accountId, count);
        return count <= perAccount;
      })
      .slice(0, limit)
      .map(
        ({
          key: _k,
          status: _s,
          triage: _t,
          draft: _d,
          createdAt: _c,
          closed: _x,
          closedAt: _at,
          ...message
        }) => ({
          ...structuredClone(message),
          solutionId: this.accounts.get(message.accountId)?.solutionId ?? null,
        }),
      );
  }

  async finish(messageId: string, triage: MailTriage, draft: string | null) {
    const row = this.messages.get(messageId);
    if (row?.status !== 'queued') return false;
    Object.assign(row, { status: 'done', triage, draft: draft || null });
    return true;
  }

  async fail(messageId: string) {
    const row = this.messages.get(messageId);
    if (row?.status !== 'queued') return false;
    row.status = 'failed';
    return true;
  }

  private open(row: MessageState | undefined, userId: string): row is MessageState {
    return (
      row?.userId === userId &&
      row.closed === null &&
      (row.status === 'failed' || (row.status === 'done' && row.triage?.needsReply === true)) &&
      this.accounts.get(row.accountId)?.status !== 'disconnected'
    );
  }

  async waiting(userId: string, since: string, limit: number) {
    return [...this.messages.values()]
      .filter((row) => this.open(row, userId) && row.receivedAt >= since)
      .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt))
      .slice(0, limit)
      .map((row) => ({
        id: row.id,
        account: this.accounts.get(row.accountId)!.address,
        receivedAt: row.receivedAt,
        fromAddress: row.fromAddress,
        fromName: row.fromName,
        replyTo: row.replyTo,
        subject: row.subject,
        text: row.text,
        sorted: row.status === 'done',
        summary: row.triage?.summary ?? null,
        draft: row.draft,
      }));
  }

  async close(userId: string, messageId: string, replied: boolean) {
    const row = this.messages.get(messageId);
    if (!this.open(row, userId)) return false;
    row.closed = replied ? 'replied' : 'dismissed';
    row.closedAt = this.now();
    return true;
  }

  async owners() {
    const live = [...this.accounts.values()].filter((row) => row.status !== 'disconnected');
    return [...new Set(live.map((row) => row.userId))];
  }

  async digest(
    userId: string,
    { since, until, today }: { since: string; until: string; today: string },
    limit: number,
  ): Promise<MailDigestData> {
    const all = [...this.messages.values()]
      .filter(
        (row) =>
          row.userId === userId &&
          this.accounts.get(row.accountId)?.status !== 'disconnected' &&
          !isErased(row),
      )
      .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
    const fresh = all.filter((row) => row.createdAt >= since && row.createdAt < until);
    const counts = new Map<MailCategory | null, number>();
    for (const { triage } of fresh) {
      const category = triage?.category ?? null;
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
    const top = <T>(items: T[]): Top<T> => ({ total: items.length, items: items.slice(0, limit) });
    const from = (row: MessageState) => row.fromName ?? row.fromAddress;
    return {
      counts: [...counts].map(([category, count]) => ({ category, count })),
      toAnswer: top(
        fresh
          .filter((row) => row.status === 'done' && this.open(row, userId))
          .map((row) => ({ from: from(row), about: row.triage?.summary ?? row.subject })),
      ),
      invoices: top(
        fresh
          .filter((row) => row.triage?.category === 'invoice')
          .flatMap((row) => row.triage!.amounts.map((amount) => ({ ...amount, from: from(row) }))),
      ),
      tasks: top(
        all.flatMap((row) =>
          (row.triage?.tasks ?? [])
            .filter((task) => task.due === today)
            .map((task) => ({ text: task.text, from: from(row) })),
        ),
      ),
    };
  }

  async countTriaged(since: string, until: string, userId?: string) {
    const counts = new Map<string, number>();
    for (const row of this.messages.values()) {
      if (row.status !== 'done' || row.createdAt < since || row.createdAt >= until) continue;
      if (userId === undefined || row.userId === userId) {
        counts.set(row.userId, (counts.get(row.userId) ?? 0) + 1);
      }
    }
    return [...counts].map(([id, count]) => ({ userId: id, count }));
  }

  async weekCounts(from: string, to: string) {
    const counts = new Map<string, MailWeekCount>();
    const add = (userId: string, field: 'triaged' | 'answered') => {
      const count = counts.get(userId) ?? { userId, triaged: 0, answered: 0 };
      count[field] += 1;
      counts.set(userId, count);
    };
    for (const row of this.messages.values()) {
      if (row.status === 'done' && row.createdAt >= from && row.createdAt < to) {
        add(row.userId, 'triaged');
      }
      const at = row.closed === 'replied' && row.draft !== null ? row.closedAt : null;
      if (at && at >= from && at < to) add(row.userId, 'answered');
    }
    return [...counts.values()];
  }

  async purge(now: string) {
    const rowLimit = daysBefore(now, MAIL_ROW_DAYS);
    const bodyLimit = daysBefore(now, MAIL_BODY_DAYS);
    let rows = 0;
    let bodies = 0;
    for (const [id, row] of [...this.messages]) {
      if (row.receivedAt < rowLimit && this.messages.delete(id)) rows += 1;
      else if (row.receivedAt < bodyLimit && row.text !== null) {
        row.text = null;
        if (row.status === 'queued') row.status = 'failed';
        bodies += 1;
      }
    }
    return { bodies, rows };
  }
}

// ─── Postgres ───────────────────────────────────────────────────────────────────────────────────

interface AccountRow {
  id: string;
  user_id: string;
  provider: MailProvider;
  address: string;
  status: MailAccountStatus;
  last_error_code: string | null;
  solution_id: string | null;
  imap_uidvalidity: string | number | null;
  imap_last_uid: string | number | null;
  last_ok_at: string | Date | null;
}

interface MessageRow {
  id: string;
  account_id: string;
  user_id: string;
  solution_id: string | null;
  header_message_id: string | null;
  received_at: string | Date;
  from_address: string;
  from_name: string | null;
  reply_to: string | null;
  subject: string | null;
  body_text: string | null;
}

const ACCOUNT_COLUMNS =
  'id, user_id, provider, address, status, last_error_code, solution_id, imap_uidvalidity, imap_last_uid, last_ok_at';
const MESSAGE_COLUMNS =
  'id, account_id, user_id, solution_id, header_message_id, received_at, from_address, from_name, reply_to, subject, body_text';

const toAccount = (row: AccountRow): MailAccount => ({
  id: row.id,
  userId: row.user_id,
  provider: row.provider,
  address: row.address,
  status: row.status,
  lastErrorCode: row.last_error_code,
  solutionId: row.solution_id,
  cursor:
    row.imap_uidvalidity === null || row.imap_last_uid === null
      ? null
      : { uidValidity: Number(row.imap_uidvalidity), lastUid: Number(row.imap_last_uid) },
  lastOkAt: row.last_ok_at === null ? null : new Date(row.last_ok_at).toISOString(),
});

const toMessage = (row: MessageRow): MailMessage => ({
  id: row.id,
  accountId: row.account_id,
  userId: row.user_id,
  solutionId: row.solution_id,
  headerMessageId: row.header_message_id,
  receivedAt: new Date(row.received_at).toISOString(),
  fromAddress: row.from_address,
  fromName: row.from_name,
  replyTo: row.reply_to,
  subject: row.subject,
  text: row.body_text,
});

interface WaitingRow extends MessageRow {
  account: string;
  triage_status: string;
  summary: string | null;
  draft: string | null;
}

/** Ждёт владельца: `m` — письмо, `a` — его ящик. `seen_at` ставится, когда владелец закрыл письмо. */
const WAITING = `m.user_id = $1 AND m.seen_at IS NULL AND a.status <> 'disconnected'
  AND (m.triage_status = 'failed' OR (m.triage_status = 'done' AND m.needs_reply))`;

/** То же, что `isErased`. */
const ERASED = `(m.triage_status = 'done' AND m.category IS NULL)`;
/** Письма отключённых ящиков владельца `$1`, которые ещё не стёрты. */
const LEFTOVER = `m.user_id = $1 AND a.id = m.account_id AND a.user_id = $1
  AND a.status = 'disconnected' AND NOT ${ERASED}`;

export class PostgresMailStore implements MailStore {
  constructor(
    private readonly sql: SqlRunner,
    private readonly secret: string,
  ) {}

  async connect(input: Parameters<MailStore['connect']>[0]) {
    const address = input.address.trim();
    const sealed = sealToken(input.password, this.secret, 'mail-app-password');
    // Прежняя строка этого ящика. Курсор отключённого сбрасывается: иначе после месяца перерыва
    // пришли бы все пропущенные письма, а не последние дни.
    const revived = await this.sql.query<AccountRow>(
      `UPDATE email_accounts SET
              imap_uidvalidity = CASE WHEN status = 'disconnected' THEN NULL ELSE imap_uidvalidity END,
              imap_last_uid = CASE WHEN status = 'disconnected' THEN NULL ELSE imap_last_uid END,
              provider = $3, address = $2, secret_enc = $4, status = 'connected',
              last_error_code = NULL, updated_at = now()
        WHERE id = (SELECT id FROM email_accounts
                     WHERE user_id = $1 AND kind = 'imap' AND lower(address) = lower($2)
                     ORDER BY (status <> 'disconnected') DESC, created_at DESC LIMIT 1)
        RETURNING ${ACCOUNT_COLUMNS}`,
      [input.userId, address, input.provider, sealed],
    );
    if (revived[0]) return toAccount(revived[0]);
    // Две вкладки сразу: вторая попадает в уникальный индекс и обновляет ту же строку.
    const rows = await this.sql.query<AccountRow>(
      `INSERT INTO email_accounts (id, user_id, kind, provider, address, secret_enc, status)
       VALUES ($1, $2, 'imap', $3, $4, $5, 'connected')
       ON CONFLICT (user_id, lower(address)) WHERE kind = 'imap' AND status <> 'disconnected'
       DO UPDATE SET provider = EXCLUDED.provider, secret_enc = EXCLUDED.secret_enc,
                     status = 'connected', last_error_code = NULL, updated_at = now()
       RETURNING ${ACCOUNT_COLUMNS}`,
      [base32hexId('ma'), input.userId, input.provider, address, sealed],
    );
    return toAccount(rows[0]!);
  }

  async accountsOf(userId: string) {
    const rows = await this.sql.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM email_accounts
        WHERE user_id = $1 AND kind = 'imap' AND status <> 'disconnected' ORDER BY created_at, id`,
      [userId],
    );
    return rows.map(toAccount);
  }

  async setAgent(userId: string, accountId: string, solutionId: string | null) {
    const rows = await this.sql.query<AccountRow>(
      `UPDATE email_accounts SET solution_id = $3::text
        WHERE id = $1 AND user_id = $2 AND kind = 'imap' AND status <> 'disconnected'
        RETURNING ${ACCOUNT_COLUMNS}`,
      [accountId, userId, solutionId],
    );
    return rows[0] ? toAccount(rows[0]) : null;
  }

  async disconnect(userId: string, accountId: string) {
    const rows = await this.sql.query(
      `UPDATE email_accounts
          SET status = 'disconnected', secret_enc = NULL, last_error_code = NULL, updated_at = now()
        WHERE id = $1 AND user_id = $2 AND kind = 'imap' AND status <> 'disconnected' RETURNING id`,
      [accountId, userId],
    );
    return rows.length > 0;
  }

  async leftover(userId: string) {
    const rows = await this.sql.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM email_messages m, email_accounts a WHERE ${LEFTOVER}`,
      [userId],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async eraseLeftover(userId: string) {
    // Что из этих писем взяли сценарии. До писем: после стирания их уже не найти.
    const letters = `SELECT 'letter:' || m.id FROM email_messages m, email_accounts a WHERE ${LEFTOVER}`;
    await this.sql.query(`WITH ${forgetEvents(letters)}`, [userId]);
    const deleted = await this.sql.query(
      `DELETE FROM email_messages m USING email_accounts a
        WHERE ${LEFTOVER} AND m.triage_status <> 'done' RETURNING m.id`,
      [userId],
    );
    const emptied = await this.sql.query(
      `UPDATE email_messages m
          SET header_message_id = NULL, from_address = $2, from_name = NULL, reply_to = NULL,
              subject = NULL, body_text = NULL, body_purged_at = now(), category = NULL,
              summary = NULL, tasks = '[]'::jsonb, amounts = '[]'::jsonb, needs_reply = false,
              draft = NULL, reply_status = 'none', replied_at = NULL, seen_at = now(),
              updated_at = now()
         FROM email_accounts a
        WHERE ${LEFTOVER} RETURNING m.id`,
      [userId, UNKNOWN_SENDER],
    );
    return deleted.length + emptied.length;
  }

  async toPoll(limit: number) {
    const rows = await this.sql.query<AccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM email_accounts
        WHERE kind = 'imap' AND status = 'connected'
        ORDER BY updated_at, id LIMIT $1`,
      [limit],
    );
    return rows.map(toAccount);
  }

  async unread(before: string) {
    const rows = await this.sql.query<{ user_id: string; last_error_code: string | null }>(
      `SELECT user_id, last_error_code FROM email_accounts
        WHERE kind = 'imap' AND status = 'connected'
          AND coalesce(last_ok_at, created_at) < $1::timestamptz
          AND CASE WHEN last_error_code IS NULL THEN updated_at < $1::timestamptz
                   ELSE last_error_code <> $2 END`,
      [before, DAILY_LIMIT_CODE],
    );
    return rows.map((row) => ({ userId: row.user_id, code: row.last_error_code }));
  }

  async password(accountId: string) {
    const [row] = await this.sql.query<{ secret_enc: string | null }>(
      `SELECT secret_enc FROM email_accounts WHERE id = $1 AND status = 'connected'`,
      [accountId],
    );
    return row?.secret_enc
      ? (openToken(row.secret_enc, this.secret, 'mail-app-password') ?? null)
      : null;
  }

  async polled(accountId: string, cursor: MailCursor) {
    await this.sql.query(
      `UPDATE email_accounts
          SET imap_uidvalidity = $2::bigint, imap_last_uid = $3::bigint, last_ok_at = now(),
              last_error_code = NULL, updated_at = now()
        WHERE id = $1 AND status = 'connected'`,
      [accountId, String(cursor.uidValidity), String(cursor.lastUid)],
    );
  }

  async pollFailed(accountId: string, code: string, auth: boolean) {
    const rows = await this.sql.query(
      `UPDATE email_accounts SET status = $3, last_error_code = $2, updated_at = now()
        WHERE id = $1 AND status = 'connected' RETURNING id`,
      [accountId, clip(code, 64), auth ? 'auth_failed' : 'connected'],
    );
    return auth && rows.length > 0;
  }

  async add(accountId: string, incoming: IncomingLetter) {
    const row = toRow(incoming);
    const { triage } = incoming;
    const rows = await this.sql.query(
      `INSERT INTO email_messages
         (id, account_id, user_id, message_key, header_message_id, received_at, from_address,
          from_name, reply_to, subject, body_text, triage_status, category)
       SELECT $2, id, user_id, $3, $4::text, $5::timestamptz, $6, $7::text, $8::text, $9::text,
              $10::text, $11, $12::text
         FROM email_accounts WHERE id = $1 AND status <> 'disconnected'
       ON CONFLICT (account_id, message_key) DO NOTHING RETURNING id`,
      [
        accountId,
        base32hexId('em'),
        row.key,
        row.headerMessageId,
        row.receivedAt,
        row.fromAddress,
        row.fromName,
        row.replyTo,
        row.subject,
        row.text,
        triage ? 'skipped' : 'queued',
        triage?.category ?? null,
      ],
    );
    return rows.length > 0;
  }

  async queued(limit: number, perAccount: number) {
    const rows = await this.sql.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM (
         SELECT m.*, a.solution_id,
                row_number() OVER (PARTITION BY m.account_id ORDER BY m.created_at, m.id) AS place
           FROM email_messages m JOIN email_accounts a ON a.id = m.account_id
          WHERE m.triage_status = 'queued' AND a.status <> 'disconnected'
       ) q WHERE place <= $2 ORDER BY created_at, id LIMIT $1`,
      [limit, perAccount],
    );
    return rows.map(toMessage);
  }

  async finish(messageId: string, triage: MailTriage, draft: string | null) {
    const text = draft || null;
    const rows = await this.sql.query(
      `UPDATE email_messages
          SET triage_status = 'done', category = $2, summary = $3::text, tasks = $4::text::jsonb,
              amounts = $5::text::jsonb, needs_reply = $6, draft = $7::text, reply_status = $8,
              updated_at = now()
        WHERE id = $1 AND triage_status = 'queued' RETURNING id`,
      [
        messageId,
        triage.category,
        triage.summary,
        JSON.stringify(triage.tasks),
        JSON.stringify(triage.amounts),
        triage.needsReply,
        text,
        text ? 'pending' : 'none',
      ],
    );
    return rows.length > 0;
  }

  async fail(messageId: string) {
    const rows = await this.sql.query(
      `UPDATE email_messages SET triage_status = 'failed', updated_at = now()
        WHERE id = $1 AND triage_status = 'queued' RETURNING id`,
      [messageId],
    );
    return rows.length > 0;
  }

  async waiting(userId: string, since: string, limit: number) {
    const rows = await this.sql.query<WaitingRow>(
      `SELECT m.*, a.address AS account
         FROM email_messages m JOIN email_accounts a ON a.id = m.account_id
        WHERE ${WAITING} AND m.received_at >= $2::timestamptz
        ORDER BY m.received_at DESC, m.id LIMIT $3`,
      [userId, since, limit],
    );
    return rows.map((row) => ({
      id: row.id,
      account: row.account,
      receivedAt: new Date(row.received_at).toISOString(),
      fromAddress: row.from_address,
      fromName: row.from_name,
      replyTo: row.reply_to,
      subject: row.subject,
      text: row.body_text,
      sorted: row.triage_status === 'done',
      summary: row.summary,
      draft: row.draft,
    }));
  }

  async close(userId: string, messageId: string, replied: boolean) {
    // Письмо без черновика хранит reply_status = 'none' (ограничение таблицы): закрыто — по seen_at.
    const rows = await this.sql.query(
      `UPDATE email_messages m
          SET seen_at = now(), updated_at = now(),
              reply_status = CASE WHEN m.draft IS NULL THEN 'none'
                                  WHEN $3::boolean THEN 'sent' ELSE 'dismissed' END,
              replied_at = CASE WHEN m.draft IS NOT NULL AND $3::boolean THEN now() END
         FROM email_accounts a
        WHERE a.id = m.account_id AND m.id = $2 AND ${WAITING} RETURNING m.id`,
      [userId, messageId, replied],
    );
    return rows.length > 0;
  }

  async owners() {
    const rows = await this.sql.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM email_accounts
        WHERE kind = 'imap' AND status <> 'disconnected' ORDER BY user_id`,
      [],
    );
    return rows.map((row) => row.user_id);
  }

  async digest(
    userId: string,
    { since, until, today }: { since: string; until: string; today: string },
    limit: number,
  ): Promise<MailDigestData> {
    const own = `email_messages m JOIN email_accounts a ON a.id = m.account_id
        WHERE m.user_id = $1 AND a.status <> 'disconnected' AND NOT ${ERASED}`;
    const fresh = `${own} AND m.created_at >= $2::timestamptz AND m.created_at < $3::timestamptz`;
    const from = 'coalesce(m.from_name, m.from_address)';
    const counts = await this.sql.query<{ category: MailCategory | null; count: number }>(
      `SELECT m.category, count(*)::int AS count FROM ${fresh} GROUP BY m.category`,
      [userId, since, until],
    );
    const toAnswer = await this.sql.query<{ total: number; from: string; about: string | null }>(
      `SELECT count(*) OVER ()::int AS total, ${from} AS "from",
              coalesce(m.summary, m.subject) AS about
         FROM ${fresh} AND m.triage_status = 'done' AND m.needs_reply AND m.seen_at IS NULL
        ORDER BY m.received_at DESC, m.id LIMIT $4`,
      [userId, since, until, limit],
    );
    const invoices = await this.sql.query<{ total: number; from: string; amount: MailAmount }>(
      `SELECT count(*) OVER ()::int AS total, q."from", x.amount
         FROM (SELECT m.id, m.received_at, m.amounts, ${from} AS "from"
                 FROM ${fresh} AND m.category = 'invoice') q
        CROSS JOIN LATERAL jsonb_array_elements(q.amounts) WITH ORDINALITY AS x(amount, place)
        ORDER BY q.received_at DESC, q.id, x.place LIMIT $4`,
      [userId, since, until, limit],
    );
    const tasks = await this.sql.query<{ total: number; from: string; text: string }>(
      `SELECT count(*) OVER ()::int AS total, q."from", x.task ->> 'text' AS text
         FROM (SELECT m.id, m.received_at, m.tasks, ${from} AS "from"
                 FROM ${own} AND m.tasks @> jsonb_build_array(jsonb_build_object('due', $2::text))) q
        CROSS JOIN LATERAL jsonb_array_elements(q.tasks) WITH ORDINALITY AS x(task, place)
        WHERE x.task ->> 'due' = $2::text
        ORDER BY q.received_at DESC, q.id, x.place LIMIT $3`,
      [userId, today, limit],
    );
    const top = <R extends { total: number }, T>(rows: R[], item: (row: R) => T): Top<T> => ({
      total: Number(rows[0]?.total ?? 0),
      items: rows.map(item),
    });
    return {
      counts: counts.map((row) => ({ category: row.category, count: Number(row.count) })),
      toAnswer: top(toAnswer, (row) => ({ from: row.from, about: row.about })),
      invoices: top(invoices, (row) => ({ ...row.amount, from: row.from })),
      tasks: top(tasks, (row) => ({ text: row.text, from: row.from })),
    };
  }

  async countTriaged(since: string, until: string, userId?: string) {
    const rows = await this.sql.query<{ user_id: string; count: number }>(
      `SELECT user_id, count(*)::int AS count FROM email_messages
        WHERE triage_status = 'done' AND created_at >= $1::timestamptz
          AND created_at < $2::timestamptz AND ($3::text IS NULL OR user_id = $3::text)
        GROUP BY user_id`,
      [since, until, userId ?? null],
    );
    return rows.map((row) => ({ userId: row.user_id, count: Number(row.count) }));
  }

  async weekCounts(from: string, to: string) {
    const rows = await this.sql.query<{ user_id: string; triaged: number; answered: number }>(
      `SELECT * FROM (
         SELECT user_id,
                (count(*) FILTER (WHERE triage_status = 'done' AND created_at >= $1::timestamptz
                                    AND created_at < $2::timestamptz))::int AS triaged,
                (count(*) FILTER (WHERE replied_at >= $1::timestamptz
                                    AND replied_at < $2::timestamptz))::int AS answered
           FROM email_messages GROUP BY user_id) c
        WHERE triaged > 0 OR answered > 0`,
      [from, to],
    );
    return rows.map((row) => ({
      userId: row.user_id,
      triaged: Number(row.triaged),
      answered: Number(row.answered),
    }));
  }

  async purge(now: string) {
    const rows = await this.sql.query(
      `DELETE FROM email_messages WHERE received_at < $1::timestamptz RETURNING id`,
      [daysBefore(now, MAIL_ROW_DAYS)],
    );
    // Письмо, которое не разобрали за 30 дней, разбирать уже не по чему.
    const bodies = await this.sql.query(
      `UPDATE email_messages
          SET body_text = NULL, body_purged_at = $2::timestamptz,
              triage_status = CASE WHEN triage_status = 'queued' THEN 'failed' ELSE triage_status END
        WHERE received_at < $1::timestamptz AND body_text IS NOT NULL RETURNING id`,
      [daysBefore(now, MAIL_BODY_DAYS), now],
    );
    return { bodies: bodies.length, rows: rows.length };
  }
}
