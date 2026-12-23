/**
 * Чтение ящика по IMAP (docs/PRODUCT_V2.md, 2.3): новые письма «Входящих» с последнего обхода.
 *
 * - Папка открывается только для чтения (`EXAMINE`), письма — через `BODY.PEEK[]`: отметка
 *   «прочитано» у владельца не меняется.
 * - Серверы — из списка, владелец адрес сервера не задаёт: подключиться к чужому узлу нельзя.
 * - В ошибке — только код: ответ почтового сервера может содержать адрес ящика.
 */

import { ImapFlow } from 'imapflow';
import type { MailCursor, MailProvider } from './mail-store.js';
import type { RawLetter } from './mime.js';

export const IMAP_HOSTS: Readonly<Record<MailProvider, string>> = {
  gmail: 'imap.gmail.com',
  // Справка Яндекса: `imap.ya.ru` — если подключаетесь не из России. Сервер Ketner — не в России.
  yandex: 'imap.ya.ru',
  mailru: 'imap.mail.ru',
};

/** Справка Яндекса: у ящика вида login@yandex.ru логин — часть до «@»; у своего домена — весь адрес. */
export function imapUser({
  provider,
  address,
}: Pick<MailboxLogin, 'provider' | 'address'>): string {
  return provider === 'yandex' ? address.replace(/@(ya\.ru|yandex\.[a-z.]+)$/i, '') : address;
}

/** Первое чтение ящика — письма за последние дни. */
export const FIRST_READ_DAYS = 3;
/** Писем за один обход ящика; остальные — следующим. */
export const LETTERS_PER_READ = 25;
/** Начало письма: текст идёт раньше вложений. */
const SOURCE_MAX = 256 * 1024;
const READ_TIMEOUT_MS = 60_000;

/** Пароль приложения не подошёл или IMAP выключен в настройках почты. */
export const AUTH_CODE = 'auth';

export class MailboxError extends Error {
  constructor(readonly code: string) {
    super(`ящик не прочитан: ${code}`);
    this.name = 'MailboxError';
  }
}

export interface MailboxLogin {
  provider: MailProvider;
  address: string;
  password: string;
}

export interface MailboxLetter extends RawLetter {
  uid: number;
}

export interface MailboxBatch {
  /** По возрастанию UID. */
  letters: MailboxLetter[];
  uidValidity: number;
  /** Курсор, когда сохранены все `letters`. */
  lastUid: number;
}

export interface Mailbox {
  /** Подходит ли пароль. Ошибка — `MailboxError`. */
  check(login: MailboxLogin): Promise<void>;
  read(login: MailboxLogin, cursor: MailCursor | null, now: number): Promise<MailboxBatch>;
}

/** Временный отказ при входе (слишком много подключений, сбой) — пароль ни при чём. */
const TEMPORARY = new Set(['UNAVAILABLE', 'INUSE', 'LIMIT', 'SERVERBUG', 'OVERQUOTA']);

function codeOf(error: unknown): string {
  if (error instanceof MailboxError) return error.code;
  const { authenticationFailed, serverResponseCode, code } = (error ?? {}) as {
    authenticationFailed?: boolean;
    serverResponseCode?: string;
    code?: unknown;
  };
  if (authenticationFailed) {
    return TEMPORARY.has(serverResponseCode?.toUpperCase() ?? '') ? 'login_unavailable' : AUTH_CODE;
  }
  return typeof code === 'string' && /^\w{1,64}$/u.test(code) ? code : 'imap_error';
}

export class ImapMailbox implements Mailbox {
  constructor(
    private readonly options: {
      /** Только для тестов: поддельный сервер. */
      server?: { host: string; port: number; secure: boolean };
      timeoutMs?: number;
    } = {},
  ) {}

  async check(login: MailboxLogin) {
    await this.session(login, async (client) => {
      await client.mailboxOpen('INBOX', { readOnly: true });
    });
  }

  read(login: MailboxLogin, cursor: MailCursor | null, now: number) {
    return this.session(login, async (client): Promise<MailboxBatch> => {
      const box = await client.mailboxOpen('INBOX', { readOnly: true });
      const uidValidity = Number(box.uidValidity);
      // Ящик пересоздан — номера писем другие: снова последние дни, повторы отсечёт ключ письма.
      const after = cursor?.uidValidity === uidValidity ? cursor.lastUid : null;
      const newest = Math.max(after ?? 0, (box.uidNext || 1) - 1);
      if (box.exists === 0 || (after !== null && box.uidNext && box.uidNext <= after + 1)) {
        return { letters: [], uidValidity, lastUid: newest };
      }
      const found = await client.search(
        after === null
          ? { since: new Date(now - FIRST_READ_DAYS * 86_400_000) }
          : { uid: `${after + 1}:*` },
        { uid: true, strict: true },
      );
      if (!found) throw new MailboxError('search_failed');
      // «N:*» всегда включает последнее письмо, даже если его номер меньше N.
      const uids = found.filter((uid) => uid > (after ?? 0)).sort((a, b) => a - b);
      const batch = uids.slice(0, LETTERS_PER_READ);
      const letters: MailboxLetter[] = [];
      if (batch.length > 0) {
        for await (const message of client.fetch(
          batch,
          { uid: true, internalDate: true, source: { start: 0, maxLength: SOURCE_MAX } },
          { uid: true },
        )) {
          if (!message.source) continue;
          const received = new Date(message.internalDate ?? now);
          letters.push({
            uid: message.uid,
            source: message.source,
            receivedAt: new Date(
              Number.isFinite(received.getTime()) ? received : now,
            ).toISOString(),
          });
        }
      }
      return {
        letters: letters.sort((a, b) => a.uid - b.uid),
        uidValidity,
        lastUid: uids.length > batch.length ? batch.at(-1)! : Math.max(newest, batch.at(-1) ?? 0),
      };
    });
  }

  private async session<T>(login: MailboxLogin, work: (client: ImapFlow) => Promise<T>) {
    const client = new ImapFlow({
      ...(this.options.server ?? { host: IMAP_HOSTS[login.provider], port: 993, secure: true }),
      auth: { user: imapUser(login), pass: login.password },
      logger: false,
      disableAutoIdle: true,
      clientInfo: { name: 'Ketner' },
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      maxLiteralSize: 2 * SOURCE_MAX,
      maxResponseSize: 4 * SOURCE_MAX,
      maxLineLength: 1024 * 1024,
    });
    // Обрыв приходит и событием: без слушателя он уронил бы процесс. Сам обрыв вернёт команда.
    client.on('error', () => {});
    let timer: NodeJS.Timeout | undefined;
    const running = (async () => {
      await client.connect();
      const result = await work(client);
      await client.logout().catch(() => {});
      return result;
    })();
    try {
      return await Promise.race([
        running,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new MailboxError('timeout')),
            this.options.timeoutMs ?? READ_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      throw new MailboxError(codeOf(error));
    } finally {
      clearTimeout(timer);
      running.catch(() => {});
      client.close();
    }
  }
}
