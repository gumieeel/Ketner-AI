/**
 * Подписки при удалении аккаунта (решение владельца 17.12.2026, docs/PAYMENTS_CORE.md, раздел 12,
 * вопрос 2): `payment_subscriptions` и `payment_checkouts` аккаунта удаляются, у `payment_events`
 * стирается `user_id` — события без личных данных остаются для сверки с провайдером; срок их
 * хранения — `PAYMENT_EVENTS_RETENTION_DAYS` (payments/config.ts).
 *
 * Отмена подписки у провайдера — шаг 2 (адаптер Dodo). До него шаг пишет заметку, если у аккаунта
 * была подписка, которая ещё даёт доступ: её отменяют вручную в кабинете провайдера.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { AccountErasure, ErasureItem } from '../platform/account-erasure.js';
import { countPaymentRows, erasePaymentRows, type ErasureCounts } from './store.js';
import type { PaymentSubscriptions } from './subscriptions.js';

export const PAYMENT_ERASURE_STEP = 'payments';

export interface PaymentErasureDeps {
  /** SQL базы после миграций; `null` — базы нет: шаг падает, отчёт неполный. */
  sql: () => SqlRunner | null;
  /** Подписки в памяти процесса (на сервере); у скрипта поддержки их нет. */
  subscriptions?: PaymentSubscriptions;
}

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
      // Подписки с доступом — до удаления: про них заметка (отмена у провайдера — шаг 2).
      const [paying] = await sql.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM payment_subscriptions
          WHERE user_id = $1
            AND (status = 'active'
              OR (status IN ('past_due', 'on_hold') AND grace_until > now())
              OR (status = 'cancelled' AND current_period_end > now()))`,
        [userId],
      );
      const counts = await erasePaymentRows(sql, userId);
      deps.subscriptions?.forget(userId);
      const notes =
        Number(paying?.n ?? 0) > 0
          ? [
              `подписок с доступом: ${paying!.n} — отменить у провайдера оплаты вручную (кабинет Dodo); автоматическая отмена — шаг 2 платежей`,
            ]
          : [];
      return { items: items(counts), notes };
    },
  });
}
