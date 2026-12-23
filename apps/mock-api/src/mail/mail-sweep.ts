/**
 * Обход подключённых ящиков раз в 2 минуты (docs/PRODUCT_V2.md, 2.3): новые письма — в базу, в
 * очередь разбора. Модель здесь не вызывается, владельцу ничего не отправляется.
 *
 * - Курсор двигается только по сохранённым письмам: сбой базы — те же письма в следующий обход,
 *   повторов нет (`message_key`).
 * - Дневной потолок ящика — только на письма для модели. Он исчерпан — чтение ждёт следующего дня
 *   (UTC) на том же письме: ничего не теряется.
 * - Неверный пароль — со второго раза подряд: один отказ бывает и у исправного ящика.
 *
 * Выключатель — `MAIL_INBOX_ENABLED` = `on`, по умолчанию выключен. Сроки хранения соблюдаются и при
 * выключенном: письма в базе могли остаться.
 */

import type { CounterStore } from '../billing/cost-counters.js';
import { AUTH_CODE, MailboxError, type Mailbox } from './mailbox.js';
import type { MailAccount, MailStore } from './mail-store.js';
import { parseLetter } from './mime.js';

export const MAIL_SWEEP_MS = 2 * 60_000;
/** Писем ящика в сутки на разбор моделью. */
export const LETTERS_PER_DAY = 200;
/** Код состояния ящика: сегодня письма больше не читаются. */
export const DAILY_LIMIT_CODE = 'daily_limit';
const ACCOUNTS_PER_SWEEP = 200;
const PARALLEL = 4;

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

export interface MailSweepDeps {
  store: () => MailStore | null;
  counters: () => CounterStore | null;
  mailbox: Mailbox;
  enabled: () => boolean;
  /** Почта открыта этому владельцу (mail/switch.ts). */
  allowed?: (userId: string) => boolean;
  /** Пароль перестал подходить; вызывается один раз на подключение. */
  onAuthFailed?: (account: MailAccount) => Promise<void>;
  now?: () => number;
}

export class MailSweep {
  private running = false;

  constructor(private readonly deps: MailSweepDeps) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private dayKey(accountId: string) {
    return `mail-day:${accountId}:${new Date(this.now()).toISOString().slice(0, 10)}`;
  }

  async sweep(): Promise<void> {
    const store = this.deps.store();
    const counters = this.deps.counters();
    if (!store || !counters || this.running) return;
    this.running = true;
    try {
      await this.purge(store, counters);
      if (!this.deps.enabled()) return;
      const allowed = this.deps.allowed ?? (() => true);
      const queue = (await store.toPoll(ACCOUNTS_PER_SWEEP)).filter((account) =>
        allowed(account.userId),
      );
      const worker = async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          await this.readAccount(store, counters, next);
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
    } finally {
      this.running = false;
    }
  }

  /** Сроки хранения: раз в сутки. */
  private async purge(store: MailStore, counters: CounterStore) {
    const at = new Date(this.now()).toISOString();
    const key = `mail-purge:${at.slice(0, 10)}`;
    if (!(await counters.claim(key))) return;
    try {
      const { bodies, rows } = await store.purge(at);
      if (bodies + rows > 0) {
        console.info(`[mail] сроки хранения: стёрто текстов ${bodies}, удалено писем ${rows}`);
      }
    } catch (error) {
      await counters.release(key);
      throw error;
    }
  }

  private async readAccount(store: MailStore, counters: CounterStore, account: MailAccount) {
    const limit = this.dayKey(account.id);
    try {
      // Потолок уже исчерпан — письма не скачиваем.
      if (((await counters.spent([limit]))[limit] ?? 0) >= LETTERS_PER_DAY) {
        await store.pollFailed(account.id, DAILY_LIMIT_CODE, false);
        return;
      }
      const password = await store.password(account.id);
      // Не расшифровать (сменился ключ сервера) — как неверный пароль: ввести его заново.
      if (!password) {
        await this.authFailed(store, account);
        return;
      }
      const batch = await this.deps.mailbox.read(
        { provider: account.provider, address: account.address, password },
        account.cursor,
        this.now(),
      );
      let { lastUid } = batch;
      let limited = false;
      let done = account.cursor?.uidValidity === batch.uidValidity ? account.cursor.lastUid : 0;
      for (const raw of batch.letters) {
        if (!(await this.save(store, counters, account, raw))) {
          lastUid = done;
          limited = true;
          break;
        }
        done = raw.uid;
      }
      // Потолок на первом же письме первого чтения: курсора ещё нет, и ставить его рано.
      if (!limited || lastUid > 0) {
        await store.polled(account.id, { uidValidity: batch.uidValidity, lastUid });
      }
      if (limited) await store.pollFailed(account.id, DAILY_LIMIT_CODE, false);
    } catch (error) {
      const code = error instanceof MailboxError ? error.code : 'store_error';
      console.warn(`[mail] ящик ${account.id} не прочитан: ${code} (${errorName(error)})`);
      try {
        if (code === AUTH_CODE && account.lastErrorCode === AUTH_CODE) {
          await this.authFailed(store, account);
        } else await store.pollFailed(account.id, code, false);
      } catch (failure) {
        console.warn(`[mail] ящик ${account.id}: состояние не сохранено (${errorName(failure)})`);
      }
    }
  }

  private async authFailed(store: MailStore, account: MailAccount) {
    if (await store.pollFailed(account.id, AUTH_CODE, true)) {
      await this.deps.onAuthFailed?.(account);
    }
  }

  /** `false` — дневной потолок: на этом письме чтение останавливается. */
  private async save(
    store: MailStore,
    counters: CounterStore,
    account: MailAccount,
    raw: Parameters<typeof parseLetter>[0],
  ): Promise<boolean> {
    const incoming = await parseLetter(raw).catch((error: unknown) => {
      // Испорченное письмо не должно навсегда остановить ящик.
      console.warn(`[mail] ящик ${account.id}: письмо не разобрано (${errorName(error)})`);
      return null;
    });
    if (!incoming) return true;
    if (incoming.triage) {
      await store.add(account.id, incoming);
      return true;
    }
    const key = this.dayKey(account.id);
    if (!(await counters.reserve([{ key, limitUsd: LETTERS_PER_DAY }], 1))) return false;
    let added = false;
    try {
      added = await store.add(account.id, incoming);
    } finally {
      // Повтор или сбой записи — место в дневном потолке возвращается.
      if (!added) await counters.adjust([key], -1);
    }
    return true;
  }
}

let timer: NodeJS.Timeout | null = null;

/** Один обход на процесс. */
export function startMailSweep(sweep: MailSweep, intervalMs = MAIL_SWEEP_MS): void {
  if (timer) return;
  timer = setInterval(() => {
    void sweep.sweep().catch((error: unknown) => {
      console.error(`[mail] обход упал: ${errorName(error)}`);
    });
  }, intervalMs);
  timer.unref();
}
