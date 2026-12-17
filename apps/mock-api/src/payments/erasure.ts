/**
 * Подписки при удалении аккаунта (решение владельца 17.12.2026, docs/PAYMENTS_CORE.md, раздел 12,
 * вопрос 2): `payment_subscriptions` и `payment_checkouts` аккаунта удаляются, у `payment_events`
 * стирается `user_id` — события без личных данных остаются для сверки с провайдером; срок их
 * хранения — `PAYMENT_EVENTS_RETENTION_DAYS` (payments/config.ts).
 *
 * Подписки, по которым ещё будут списания (`active`, `past_due`, `on_hold`, `paused`), сначала
 * отменяются у провайдера (`cancelAtProvider`). Не вышло (Dodo не ответил) — шаг падает до удаления:
 * строки остаются, отчёт неполный, удаление повторяют. Отменить нечем (оплата выключена, режим
 * подписки другой, скрипт поддержки без ключей) — строки удаляются, в отчёте заметка «отменить
 * вручную в кабинете Dodo».
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { AccountErasure, ErasureItem } from '../platform/account-erasure.js';
import type { ProviderMode } from './config.js';
import { countPaymentRows, erasePaymentRows, type ErasureCounts } from './store.js';
import type { PaymentSubscriptions } from './subscriptions.js';

export const PAYMENT_ERASURE_STEP = 'payments';

export interface PaymentErasureDeps {
  /** SQL базы после миграций; `null` — базы нет: шаг падает, отчёт неполный. */
  sql: () => SqlRunner | null;
  /** Подписки в памяти процесса (на сервере); у скрипта поддержки их нет. */
  subscriptions?: PaymentSubscriptions;
  /**
   * Отменить подписку у провайдера: true — отменена, false — отменить нечем (выключено, другой
   * режим); ошибка — провайдер не ответил. Нет — у всех подписок заметка «вручную».
   */
  cancelAtProvider?: (sub: { id: string; mode: ProviderMode }) => Promise<boolean>;
}

/** Статусы, по которым провайдер ещё будет списывать. */
const CHARGEABLE = ['active', 'past_due', 'on_hold', 'paused'];

const TABLES = ['payment_subscriptions', 'payment_checkouts', 'payment_events'];

function items(counts: ErasureCounts): ErasureItem[] {
  return [
    { what: 'подписки на тариф (payment_subscriptions)', count: counts.subscriptions },
    { what: 'выданные ссылки на оплату (payment_checkouts)', count: counts.checkouts },
    {
      what: 'события оплаты — стирается только привязка к аккаунту (payment_events.user_id)',
      count: counts.events,
    },
  ];
}

export function registerPaymentErasure(registry: AccountErasure, deps: PaymentErasureDeps): void {
  const sqlOrThrow = (): SqlRunner => {
    const sql = deps.sql();
    if (!sql) throw new Error('база не подключена — подписки не удалены');
    return sql;
  };
  // Миграция 0025 ещё не применена — удалять нечего.
  const migrated = async (sql: SqlRunner): Promise<boolean> => {
    const [row] = await sql.query<{ ok: boolean }>(
      `SELECT ${TABLES.map((name) => `to_regclass('${name}') IS NOT NULL`).join(' AND ')} AS ok`,
    );
    return row?.ok === true;
  };
  const empty: ErasureCounts = { subscriptions: 0, checkouts: 0, events: 0 };

  registry.register({
    name: PAYMENT_ERASURE_STEP,
    async preview(userId) {
      const sql = sqlOrThrow();
      return items((await migrated(sql)) ? await countPaymentRows(sql, userId) : empty);
    },
    async erase(userId) {
      const sql = sqlOrThrow();
      if (!(await migrated(sql))) return { items: items(empty) };
      // Сначала отмена у провайдера: иначе после удаления строк списания шли бы дальше.
      const chargeable = await sql.query<{ id: string; mode: ProviderMode }>(
        `SELECT id, mode FROM payment_subscriptions
          WHERE user_id = $1 AND status = ANY($2::text[]) ORDER BY id`,
        [userId, CHARGEABLE],
      );
      let cancelled = 0;
      const manual: string[] = [];
      for (const sub of chargeable) {
        const done = await Promise.resolve(
          deps.cancelAtProvider?.({ id: sub.id, mode: sub.mode }) ?? false,
        ).catch(() => {
          throw new Error(
            `Dodo не отменил подписку ${sub.id} — подписки не удалены, повторите удаление`,
          );
        });
        if (done) cancelled += 1;
        else manual.push(sub.id);
      }
      const counts = await erasePaymentRows(sql, userId);
      deps.subscriptions?.forget(userId);
      const notes: string[] = [];
      if (cancelled > 0) notes.push(`подписок отменено у провайдера оплаты (Dodo): ${cancelled}`);
      if (manual.length > 0) {
        notes.push(
          `подписок со списаниями: ${manual.length} (${manual.join(', ')}) — отменить у провайдера оплаты вручную (кабинет Dodo)`,
        );
      }
      return { items: items(counts), notes };
    },
  });
}
