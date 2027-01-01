/**
 * Хранилища Discovery в процессе.
 *
 * С Postgres (DATABASE_URL) — таблицы миграции `0001_discovery`, подключаются в `initDatabaseSync`
 * после успешных миграций. Если база настроена, но миграции не применились, Discovery недоступен
 * (API отвечает 503), а чат, оплата и Code работают дальше. Без базы (локально, тесты) — память.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import {
  MemoryBusinessConnectionStore,
  PostgresBusinessConnectionStore,
  type BusinessConnectionStore,
} from '../telegram/business-store.js';
import {
  MemoryBusinessChatStore,
  PostgresBusinessChatStore,
  type TelegramBusinessChatStore,
} from '../telegram/business-chat-store.js';
import {
  MemoryFollowupStore,
  PostgresFollowupStore,
  type FollowupStore,
} from '../telegram/followup-store.js';
import { config } from '../config.js';
import { BookingConnectionStore } from '../booking-systems/store.js';
import { VisitStore } from '../booking-systems/visit-store.js';
import { FactStore } from '../knowledge/facts.js';
import { DealStore } from '../skills/deal-store.js';
import { CrmStore } from '../skills/crm-store.js';
import { ExportStore } from '../skills/export-store.js';
import { LedgerStore } from '../skills/ledger-store.js';
import { StaffStore } from '../skills/staff-store.js';
import { CustomerStore } from '../skills/customer-store.js';
import { StockStore } from '../skills/stock-store.js';
import { BusinessFileStore } from '../skills/file-store.js';
import { OutgoingStore } from '../skills/outgoing-store.js';
import { PaperStore } from '../skills/paper-store.js';
import { DebtStore } from '../skills/debt-store.js';
import { ReviewStore } from '../skills/review-store.js';
import { NudgeStore } from '../skills/nudge-store.js';
import { WinbackStore } from '../skills/winback-store.js';
import { FormHookStore } from '../scenarios/form-hooks.js';
import { ScenarioStore } from '../scenarios/store.js';
import { MemoryMailStore, PostgresMailStore, type MailStore } from '../mail/mail-store.js';
import { MemoryBudgetStore, PostgresBudgetStore, type BudgetStore } from './budget.js';
import {
  MemoryDeliveryJournal,
  N8N_DELIVERY,
  type SqlTransaction,
  PostgresDeliveryJournal,
  type DeliveryJournal,
} from '../google/delivery-journal.js';
import { MemoryDiscoveryStore, PostgresDiscoveryStore, type DiscoveryStore } from './store.js';
import { MemoryBuilderStore, PostgresBuilderStore, type BuilderStore } from '../builder/store.js';
import {
  MemoryMaterialStore,
  PostgresMaterialStore,
  type MaterialStore,
} from '../builder/tools/material-store.js';
import { MemoryRunStore, PostgresRunStore, type RunStore } from '../builder/tools/run-store.js';
import {
  MemoryAttemptStore,
  PostgresAttemptStore,
  type AttemptStore,
} from '../builder/tools/attempt-store.js';
import { MemoryPricingStore, PostgresPricingStore, type PricingStore } from '../pricing/store.js';
import {
  MemoryExecutionJournal,
  PostgresExecutionJournal,
  type ExecutionJournal,
} from '../platform/journal.js';
import {
  MemoryBookingStore,
  PostgresBookingStore,
  type BookingStore,
} from '../builder/worker/store.js';
import { BOOKING_REMIND } from '../builder/worker/reminders.js';
import { BOOKING_SYNC } from '../builder/worker/sync.js';
import {
  MemoryCounterStore,
  PostgresCounterStore,
  type CounterStore,
} from '../billing/cost-counters.js';

export interface DiscoveryStores {
  store: DiscoveryStore;
  budget: BudgetStore;
  /** Builder (этап 6): помощники, версии, тесты, чат — миграция `0004_solutions`. */
  builder: BuilderStore;
  /** Материалы инструментов Builder — миграция `0008_solution_materials`. */
  materials: MaterialStore;
  /** Запуски операций инструментов — миграция `0009_solution_runs`. */
  runs: RunStore;
  /** Попытки прохождения вопросов — миграция `0010_solution_attempts`. */
  attempts: AttemptStore;
  /**
   * Сметы, заявки на внедрение, версии цен — миграция `0012_implementation_pricing`. Нет —
   * сметы и заявки недоступны (503), остальной анализ работает.
   */
  pricing?: PricingStore;
  /**
   * Счётчики бесплатного лимита создания и проверки (billing/cost-counters.ts): строки
   * `ketner_docs`, миграции нет. Нет — лимит считается в памяти (тесты).
   */
  counters?: CounterStore;
  /**
   * Журнал исполнений агентов — Slice A (миграции 0013–0015, только в ветке платформы). Нужен пути
   * платформы бота (BOT_PLATFORM_RUNTIME); без него боты отвечают прежним путём.
   */
  journal?: ExecutionJournal;
  /**
   * Доставка заявок в Google Таблицу (этап F, google/delivery-journal.ts): те же таблицы журнала,
   * `kind = 'delivery'` (миграция 0016).
   */
  deliveries?: DeliveryJournal;
  /** Запуски шаблонов n8n (docs/N8N_TEMPLATES.md, 4.2): те же таблицы, своё действие. */
  n8nDeliveries?: DeliveryJournal;
  /**
   * Записи агента-работника (docs/AGENT_WORKER_V1.md) — таблица 0022; в Postgres нужна транзакция
   * (блокировка по решению). Нет — агент-работник недоступен.
   */
  bookings?: BookingStore;
  /** Копия записей в Google Календаре: те же таблицы журнала, `kind = 'booking'`. */
  bookingJournal?: DeliveryJournal;
  /** Напоминания клиентам о записи (раздел 8): те же таблицы, шаги `booking.reminder`. */
  reminderJournal?: DeliveryJournal;
  /** Подключения Telegram Business (docs/PRODUCT_V2.md, 1.3) — таблица 0026. */
  businessConnections?: BusinessConnectionStore;
  /** Чаты клиентов в личном Telegram владельца — таблица 0026. */
  businessChats?: TelegramBusinessChatStore;
  /** Напоминания замолчавшему клиенту — таблица 0027. */
  followups?: FollowupStore;
  /** Почтовые ящики владельцев и письма — таблицы 0028. */
  mail?: MailStore;
  /** Сценарии, запуски и журнал действий — таблицы 0029. Только в Postgres (scenarios/store.ts). */
  scenarios?: ScenarioStore;
  /** Адреса для заявок с форм — таблица 0029. Только в Postgres. */
  formHooks?: FormHookStore;
  /** «Что знает агент» — таблица 0030. Только в Postgres. */
  facts?: FactStore;
  /** Сделки и настройки бизнеса — таблицы 0033. Только в Postgres. */
  deals?: DealStore;
  dealCrm?: CrmStore;
  ledger?: LedgerStore;
  stock?: StockStore;
  customers?: CustomerStore;
  staff?: StaffStore;
  papers?: PaperStore;
  outgoing?: OutgoingStore;
  /** Документы бизнеса — таблица 0036. */
  files?: BusinessFileStore;
  /** Листы умений в Google Таблице (docs/SKILLS_V4.md, 3.5). */
  exports?: ExportStore;
  /** «Кому написать сегодня». Только в Postgres. */
  nudges?: NudgeStore;
  /** «Кто должен»: из сделок, счетов и приходов. Только в Postgres. */
  debts?: DebtStore;
  reviews?: ReviewStore;
  /** Прошлые клиенты, которым можно предложить вернуться. Только в Postgres. */
  winback?: WinbackStore;
  /** Подключения к системам записи бизнеса — таблица 0032. Только в Postgres. */
  bookingConnections?: BookingConnectionStore;
  /** Записи агента в этих системах — таблица 0032. Только в Postgres. */
  visits?: VisitStore;
}

let databaseExpected = false;
let postgres: DiscoveryStores | null = null;
let memory: DiscoveryStores | null = null;
let postgresSql: SqlRunner | null = null;

/** База настроена: Discovery работает только на ней (память в production не используется). */
export function expectDiscoveryDatabase(): void {
  databaseExpected = true;
}

export function attachDiscoveryDriver(runner: SqlRunner, transaction?: SqlTransaction): void {
  postgresSql = runner;
  const deals = new DealStore(runner);
  postgres = {
    store: new PostgresDiscoveryStore(runner),
    budget: new PostgresBudgetStore(runner),
    builder: new PostgresBuilderStore(runner),
    materials: new PostgresMaterialStore(runner),
    runs: new PostgresRunStore(runner),
    attempts: new PostgresAttemptStore(runner),
    pricing: new PostgresPricingStore(runner),
    journal: new PostgresExecutionJournal(runner),
    counters: new PostgresCounterStore(runner),
    deliveries: new PostgresDeliveryJournal(runner),
    businessConnections: new PostgresBusinessConnectionStore(runner),
    businessChats: new PostgresBusinessChatStore(runner),
    followups: new PostgresFollowupStore(runner),
    mail: new PostgresMailStore(runner, config.betterAuthSecret),
    scenarios: new ScenarioStore(runner),
    formHooks: new FormHookStore(runner),
    facts: new FactStore(runner),
    deals,
    nudges: new NudgeStore(runner, deals),
    debts: new DebtStore(runner),
    reviews: new ReviewStore(runner),
    winback: new WinbackStore(runner),
    dealCrm: new CrmStore(runner),
    ledger: new LedgerStore(runner),
    stock: new StockStore(runner),
    customers: new CustomerStore(runner),
    staff: new StaffStore(runner),
    papers: new PaperStore(runner),
    outgoing: new OutgoingStore(runner, config.betterAuthSecret),
    files: new BusinessFileStore(runner),
    exports: new ExportStore(runner),
    n8nDeliveries: new PostgresDeliveryJournal(runner, N8N_DELIVERY, transaction),
    ...(transaction
      ? {
          bookings: new PostgresBookingStore(runner, transaction),
          bookingConnections: new BookingConnectionStore(
            runner,
            transaction,
            config.betterAuthSecret,
          ),
          visits: new VisitStore(runner, transaction, config.betterAuthSecret),
          bookingJournal: new PostgresDeliveryJournal(runner, BOOKING_SYNC),
          reminderJournal: new PostgresDeliveryJournal(runner, BOOKING_REMIND),
        }
      : {}),
  };
}

/**
 * SQL таблиц решений после миграций; `null` — базы нет или миграции не применились. Для очистки
 * решений при удалении аккаунта (builder/erasure.ts): она одним запросом опирается на каскад базы.
 */
export function getDiscoverySql(): SqlRunner | null {
  return postgresSql;
}

/** null — база настроена, но таблицы недоступны (миграции не применились). */
export function getDiscoveryStores(): DiscoveryStores | null {
  if (postgres) return postgres;
  if (databaseExpected) return null;
  if (!memory) {
    const builder = new MemoryBuilderStore();
    const runs = new MemoryRunStore((ownerId, id) => builder.getSolution(ownerId, id));
    const bookingJournal = new MemoryDeliveryJournal(Date.now, BOOKING_SYNC);
    memory = {
      store: new MemoryDiscoveryStore(),
      budget: new MemoryBudgetStore(),
      builder,
      materials: new MemoryMaterialStore((ownerId, id) => builder.getSolution(ownerId, id)),
      runs,
      attempts: new MemoryAttemptStore((ownerId, solutionId, id) =>
        runs.get(ownerId, solutionId, id),
      ),
      pricing: new MemoryPricingStore(),
      journal: new MemoryExecutionJournal(),
      counters: new MemoryCounterStore(),
      deliveries: new MemoryDeliveryJournal(),
      n8nDeliveries: new MemoryDeliveryJournal(Date.now, N8N_DELIVERY),
      bookings: new MemoryBookingStore(
        Date.now,
        (id, op) => bookingJournal.executions.get(`booking:${id}:${op}`)?.status ?? null,
      ),
      bookingJournal,
      reminderJournal: new MemoryDeliveryJournal(Date.now, BOOKING_REMIND),
      businessConnections: new MemoryBusinessConnectionStore(),
      businessChats: new MemoryBusinessChatStore(),
      followups: new MemoryFollowupStore(),
      mail: new MemoryMailStore(config.betterAuthSecret),
    };
  }
  return memory;
}
