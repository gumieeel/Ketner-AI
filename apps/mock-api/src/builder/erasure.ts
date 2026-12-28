/**
 * Очистка решений при удалении аккаунта (docs/AGENT_WORKER_V1.md, 13, п. 8 — условие открытия
 * агента-работника всем). Один запрос `DELETE FROM solutions WHERE user_id = …`, остальное — каскад
 * базы (внешние ключи миграций 0004–0024):
 *
 * - конструктор: solution_versions, solution_version_specs, solution_test_cases, solution_test_runs,
 *   solution_threads → solution_messages, solution_materials, solution_runs → solution_attempts;
 * - боты: bot_conversations → bot_messages, bot_reply_drafts, conversation_followups, telegram_chats,
 *   whatsapp_chats;
 *   bot_leads, agent_bookings → booking_external (0032);
 * - запись в систему бизнеса: booking_connections (0032). Сами записи остаются в Altegio: это данные
 *   бизнеса; ключ формы владелец отзывает там же;
 * - знания агента: business_facts (0030);
 * - каналы и шаблоны: telegram_channels, whatsapp_channels, automation_deployments (их внешние
 *   действия — снятие вебхуков, процессы n8n — делают шаги `telegram_channel`, `whatsapp_channel` и
 *   `n8n`: они зарегистрированы раньше и выполняются до этого шага);
 * - Telegram Business (0026): telegram_business_connections ссылаются на владельца, а не на решение
 *   (агент обнуляется каскадом), — удаляются этим же шагом отдельным запросом; чаты — каскадом;
 * - журнал: agent_deployments. Строки executions остаются (solution_id обнуляется) — это раздел
 *   «Журнал исполнений», у него своя строка в UNREGISTERED_ACCOUNT_DATA.
 *
 * Вне базы решений — отметки виджета на сайтах (`ketner_docs`, пространство `widget_installs`, по
 * адресу бота): их шаг удаляет сам, по адресам удалённых решений.
 *
 * Идущая сборка на сервере не ждётся (скрипт поддержки её и не видит): её запись в удалённое решение
 * отвергнет внешний ключ.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type { AccountErasure, ErasureItem } from '../platform/account-erasure.js';
import type { DocStore } from '../store/doc-store.js';
import type { WidgetInstall } from '../store/widget-install-store.js';

export const SOLUTION_ERASURE_STEP = 'solutions';

export interface SolutionErasureDeps {
  /**
   * SQL базы решений. Функция: сервер подключает базу после миграций (db/sync.ts), а шаг
   * регистрируется при загрузке. `null` — базы нет: шаг падает с ошибкой, отчёт неполный.
   */
  sql: () => SqlRunner | null;
  /** Отметки виджета (store/widget-install-store.ts), уже связанные с `ketner_docs`. */
  widgetInstalls: DocStore<WidgetInstall>;
}

/** Что считается в сводке: таблица, подпись, условие по решениям аккаунта. */
const COUNTS: ReadonlyArray<{ table: string; what: string }> = [
  {
    table: 'solutions',
    what: 'решения (solutions; версии, проверки, чат конструктора, материалы, запуски — каскадом)',
  },
  { table: 'bot_conversations', what: 'диалоги клиентов (bot_conversations)' },
  { table: 'bot_messages', what: 'сообщения диалогов (bot_messages)' },
  { table: 'bot_leads', what: 'заявки (bot_leads)' },
  { table: 'agent_bookings', what: 'записи клиентов (agent_bookings)' },
  {
    table: 'booking_connections',
    what: 'подключения к системам записи (booking_connections)',
  },
  {
    table: 'booking_external',
    what: 'номера записей в системах бизнеса (booking_external)',
  },
  { table: 'business_facts', what: 'факты и правила агентов (business_facts)' },
  { table: 'bot_reply_drafts', what: 'черновики ответов (bot_reply_drafts)' },
  { table: 'agent_deployments', what: 'включения агентов в журнале (agent_deployments)' },
  {
    table: 'telegram_business_connections',
    what: 'подключения Telegram Business (telegram_business_connections; чаты — каскадом)',
  },
];

/** Считаются по `user_id`: колонки `solution_id` нет или она бывает пустой. */
const BY_USER = new Set(['solutions', 'business_facts', 'telegram_business_connections']);

const WIDGET_ITEM = 'отметки виджета на сайтах (ketner_docs: widget_installs)';

export function registerSolutionErasure(registry: AccountErasure, deps: SolutionErasureDeps): void {
  const sqlOrThrow = (): SqlRunner => {
    const sql = deps.sql();
    if (!sql) throw new Error('база решений не подключена — решения не удалены');
    return sql;
  };

  const slugsOf = async (sql: SqlRunner, userId: string): Promise<string[]> =>
    (
      await sql.query<{ slug: string }>(
        'SELECT slug FROM solutions WHERE user_id = $1 AND slug IS NOT NULL',
        [userId],
      )
    ).map((row) => row.slug);

  const counts = async (sql: SqlRunner, userId: string): Promise<ErasureItem[]> => {
    const items: ErasureItem[] = [];
    for (const { table, what } of COUNTS) {
      // Таблицы нет (миграция ещё не применена) — и удалять в ней нечего.
      const [exists] = await sql.query<{ ok: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS ok',
        [table],
      );
      if (!exists?.ok) {
        items.push({ what, count: 0 });
        continue;
      }
      const where = BY_USER.has(table)
        ? 'user_id = $1'
        : 'solution_id IN (SELECT id FROM solutions WHERE user_id = $1)';
      const [row] = await sql.query<{ n: number | string }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
        [userId],
      );
      items.push({ what, count: Number(row?.n ?? 0) });
    }
    return items;
  };

  registry.register({
    name: SOLUTION_ERASURE_STEP,

    async preview(userId) {
      const sql = sqlOrThrow();
      const slugs = await slugsOf(sql, userId);
      return [
        ...(await counts(sql, userId)),
        {
          what: WIDGET_ITEM,
          count: slugs.filter((slug) => deps.widgetInstalls.get(slug)).length,
        },
      ];
    },

    async erase(userId) {
      const sql = sqlOrThrow();
      // Счётчики — до удаления: каскад не возвращает удалённые строки.
      const items = await counts(sql, userId);
      const removed = await sql.query<{ id: string; slug: string | null }>(
        'DELETE FROM solutions WHERE user_id = $1 RETURNING id, slug',
        [userId],
      );
      items[0] = { what: items[0]!.what, count: removed.length };
      // Подключения Telegram Business ссылаются на владельца, а не на решение (агент обнуляется
      // каскадом): удаляются здесь, чаты клиентов — каскадом базы.
      const business = items.findIndex((item) =>
        item.what.startsWith('подключения Telegram Business'),
      );
      const [table] = await sql.query<{ ok: boolean }>(
        "SELECT to_regclass('telegram_business_connections') IS NOT NULL AS ok",
        [],
      );
      if (table?.ok && business >= 0) {
        const gone = await sql.query(
          'DELETE FROM telegram_business_connections WHERE user_id = $1 RETURNING id',
          [userId],
        );
        items[business] = { what: items[business]!.what, count: gone.length };
      }
      const notes: string[] = [];
      let widgets = 0;
      for (const { slug } of removed) {
        if (!slug) continue;
        try {
          if (await deps.widgetInstalls.removeDurable(slug)) widgets += 1;
        } catch {
          notes.push(`отметки виджета бота ${slug} не удалены — удалить вручную`);
        }
      }
      items.push({ what: WIDGET_ITEM, count: widgets });
      return { items, notes };
    },
  });
}
