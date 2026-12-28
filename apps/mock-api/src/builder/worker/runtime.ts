/**
 * Агент-работник в процессе (docs/AGENT_WORKER_V1.md): инструменты записи в ответе бота, настройки
 * и записи для владельца, копия в Google Календаре и обход раз в минуту.
 *
 * Инструменты появляются в разговоре, только когда всё сразу: агент-работник включён владельцем;
 * доступ аккаунта (worker-switch.ts: пилот или тариф с записью) и 0022 в списке миграций; бот на пути платформы
 * (`BOT_PLATFORM_RUNTIME`); подключён Google шаблонов с разрешением Календаря; есть «Записи Ketner».
 * Иначе бот отвечает как раньше: записи остаются, новые не создаются.
 */

import { randomUUID } from 'node:crypto';
import type { LoopTool } from '../../agent-core/types.js';
import {
  bookingInstructions,
  bookingTools,
  ownBookingLines,
} from '../../booking-systems/agent-tools.js';
import type { BookingCatalog } from '../../booking-systems/catalog.js';
import type { VisitResult, Visits } from '../../booking-systems/visits.js';
import type { TierId } from '../../services/tiers.js';
import type { DeliveryJournal } from '../../google/delivery-journal.js';
import { RateLimiter } from '../../middleware/rate-limit.js';
import type { IntegrationConnectionStore } from '../../n8n/connection-store.js';
import { DeploymentError, withGoogleToken, type GoogleTokenSource } from '../../n8n/deployments.js';
import {
  CALENDAR_ID,
  createLeadCalendar,
  GoogleApiError,
  leadCalendarExists,
} from '../../n8n/google-calendar-api.js';
import { grantsOf } from '../../n8n/google-oauth.js';
import type { ApprovalPolicy } from '../../platform/risk.js';
import type { Language } from '../../types.js';
import { SALES_FROM } from '../sales-stage.js';
import type { BuilderStore } from '../store.js';
import { isToolConfig, type BotConversation, type Solution } from '../types.js';
import { CatalogError, CatalogReader, findItems, type CatalogFailure } from './catalog.js';
import { bookingCalendarName, ownerBusy } from './google.js';
import {
  customerOutcomeText,
  ownerCancelText,
  settledVisitText,
  type DecisionRequest,
  type OwnerSendsReason,
  type OwnerSendsRequest,
} from './notices.js';
import type { CancelQuestions } from './cancel-guard.js';
import { WORKER_ACTIONS, workerApprovalPolicy } from './policy.js';
import { BookingReminders, reminderRuleOf } from './reminders.js';
import {
  defaultWorkerSettings,
  hasWorkingHours,
  catalogFileIdSchema,
  catalogSettingsSchema,
  readWorkerSettings,
  workerSettingsBodySchema,
  type WorkerSettings,
} from './settings.js';
import { freeSlots, type Busy } from './slots.js';
import type { Booking, BookingChannel, BookingStore, Decided, VisitOutcome } from './store.js';
import { BookingSync, type BookingNotice, type CalendarState, type ResyncResult } from './sync.js';
import { businessDayStart, formatDay, wallTime, zoneFor } from './time.js';
import {
  CATALOG_RULE,
  catalogTool,
  ownVisitLines,
  ownVisitsRule,
  workerInstructions,
  workerTools,
} from './tools.js';
import {
  agentWorkerAccess,
  agentWorkerServiceOn,
  type AgentWorkerAccess,
} from './worker-switch.js';

const HOUR = 3_600_000;
/** Кэш занятости из Google на решение (5.1): 60 секунд. */
const BUSY_CACHE_MS = 60_000;
/** Срок хранения записей: 180 дней после визита (решение владельца, раздел 14). */
export const BOOKING_RETENTION_DAYS = 180;

export type WorkerNotice =
  | BookingNotice
  | 'daily_cap'
  | 'catalog_unavailable'
  /** Предел автозаписей в системе бизнеса: остальным клиентам — форма контакта. */
  | 'daily_cap_outside'
  /** Система бизнеса перестала принимать ключ. */
  | 'booking_key_rejected';

/**
 * Итог доставки сообщения клиенту: `sent` — ушло в мессенджер; `in_chat` — сайт, строка в разговоре
 * (клиент увидит при следующем открытии); `outside_window` — WhatsApp, окно 24 часа закрыто (строка
 * в разговоре осталась); `blocked`/`stopped` — клиент заблокировал бота или написал «стоп»;
 * `owner_sends` — личный Telegram владельца: агент сам не отправил, готовый текст ушёл владельцу;
 * `ignored` — личный чат исключён; `no_channel` — канал отключён; `no_conversation` — разговор удалён владельцем; иначе — код сбоя.
 */
export type CustomerDelivery =
  | 'sent'
  | 'in_chat'
  | 'outside_window'
  | 'blocked'
  | 'stopped'
  | 'owner_sends'
  | 'ignored'
  | 'no_channel'
  | 'no_conversation'
  | (string & {});

/**
 * Отправка клиенту в мессенджер (telegram-channel, whatsapp-channel, личный Telegram владельца):
 * `visitorId` разговора. `automatic` — без решения владельца по этому сообщению: в личном чате оно
 * уходит только в режиме «Сам», иначе `needs_owner`.
 */
export type CustomerSender = (
  channel: 'telegram' | 'whatsapp' | 'telegram_business',
  solutionId: string,
  visitorId: string,
  text: string,
  /** `check` — только узнать, можно ли (`can_send`): ничего не отправляется. */
  options?: { automatic?: boolean; check?: boolean },
) => Promise<CustomerDelivery>;

export interface WorkerRuntimeDeps {
  bookings: () => BookingStore | null;
  /** Журнал исполнений `booking` (google/delivery-journal.ts с формой BOOKING_SYNC). */
  journal: () => DeliveryJournal | null;
  /** Журнал напоминаний (форма BOOKING_REMIND, reminders.ts); нет — напоминания не отправляются. */
  reminderJournal?: () => DeliveryJournal | null;
  solutions: () => Pick<
    BuilderStore,
    | 'getSolution'
    | 'updateSolution'
    | 'getVersion'
    | 'getConversation'
    | 'addBotMessage'
    | 'setSalesStage'
  > | null;
  connections: IntegrationConnectionStore;
  google: () => GoogleTokenSource | null;
  /** Бот решения на пути платформы (BOT_PLATFORM_RUNTIME). */
  platformEnabled: (solutionId: string) => boolean;
  /** Подмена доступа в тестах (новые записи и уже созданные); по умолчанию — worker-switch.ts. */
  enabledFor?: (userId: string) => boolean;
  /** Тариф аккаунта (billing/account-tiers.ts): в какие тарифы входит запись — services/tiers.ts. */
  tierOf?: (userId: string) => TierId | null;
  /** Часовой пояс владельца по умолчанию для новых настроек. */
  timeZoneOf?: (userId: string) => string | null;
  /** Уведомление владельцу (письмо и Telegram). */
  notify?: (userId: string, notice: WorkerNotice) => Promise<void>;
  /** Решение владельца (6.1): письмо со ссылкой на «Записи» и Telegram с кнопками. */
  notifyDecision?: (userId: string, request: DecisionRequest) => Promise<void>;
  /** Запись изменилась: сценарии «клиент записался» (scenarios/business-events.ts). Не бросает. */
  onBooked?: (booking: Booking) => Promise<void>;
  /** Владелец отметил, что клиент не пришёл: сценарии «не пришёл». Не бросает. */
  onMissed?: (booking: Booking) => Promise<void>;
  /** Сообщение клиенту в Telegram или WhatsApp; нет — только строка в разговоре. */
  customers?: CustomerSender;
  /** Записи в системе бизнеса (docs/ONLINE_BOOKING.md); нет — агент пишет только в календарь Ketner. */
  visits?: () => Visits | null;
  /** Услуги и свободное время системы бизнеса; `open` — кому она сейчас доступна. */
  bookingCatalog?: () => BookingCatalog | null;
  bookingSystemOpen?: (userId: string) => boolean;
  /** Личный чат: готовый текст клиенту — владельцу в бот Ketner. Не ушло — исключение. */
  ownerSends?: (userId: string, request: OwnerSendsRequest) => Promise<void>;
  /**
   * Access-токен подключения Google Таблицы (`drive.file`) для таблицы цен (5.4); нет — выбрать
   * таблицу цен нельзя, инструмента `catalog_lookup` нет.
   */
  catalogToken?: (userId: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

/** Инструменты записи для одного ответа бота. */
export interface WorkerTurn {
  tools: LoopTool[];
  instructions: string;
  policy: ApprovalPolicy;
  actions: readonly string[];
}

export interface WorkerTurnInput {
  userId: string;
  solutionId: string;
  bot: Solution['bot'];
  language: Language;
  conversationId: string;
  visitorId: string;
  /** Сообщение клиента, на которое отвечает агент. */
  message: string;
  /** IP посетителя сайта (routes/bots.ts → clientIp); только для лимита, нигде не хранится. */
  ip?: string | null;
}

export type EnableProblem =
  | 'not_available'
  /** Запись клиентов входит в тарифы (все от Start), а у аккаунта такого тарифа нет. */
  | 'tier_required'
  | 'not_platform'
  | 'google_not_connected'
  | 'google_reconnect'
  | 'no_services'
  | 'no_hours';

export type GoogleState = 'connected' | 'not_connected' | 'reconnect_required' | 'scope_missing';

export interface WorkerView {
  /** Можно включить новые записи (`access === 'open'`). */
  available: boolean;
  /** `tier_required` — карточка показывает «входит в тарифы …» и уже созданные записи. */
  access: AgentWorkerAccess;
  platform: boolean;
  google: GoogleState;
  settings: WorkerSettings;
  /** Что мешает включить; пусто — можно. */
  problems: EnableProblem[];
  /** Таблицу цен можно выбрать (есть токен Таблицы в окружении); Picker проверяет кабинет. */
  prices: boolean;
}

export type OwnerResult<T> =
  | ({ ok: true } & T)
  | { ok: false; status: number; code: string; message: string; problems?: EnableProblem[] };

const text = (language: Language, ru: string, en: string) => (language === 'en' ? en : ru);

/** Код доставки в личный чат → почему отправляет владелец; прочее — `error`. */
const OWNER_SENDS_REASON: Partial<Record<string, OwnerSendsReason>> = {
  needs_owner: 'needs_owner',
  outside_window: 'outside_window',
  no_rights: 'no_rights',
  no_channel: 'off',
};

export function channelOf(visitorId: string): BookingChannel {
  if (visitorId.startsWith('tg:')) return 'telegram';
  if (visitorId.startsWith('wa:')) return 'whatsapp';
  if (visitorId.startsWith('tgb:')) return 'telegram_business';
  return 'web';
}

/**
 * Запись для владельца: его данные целиком, разговор (для строки в окне удаления разговора) или
 * «разговор удалён», и копия в Google (`null` — у записи нет действия в Google).
 */
export function ownerBooking(booking: Booking, calendar: CalendarState | null = null) {
  return {
    id: booking.id,
    conversationId: booking.conversationId,
    serviceKey: booking.serviceKey,
    serviceName: booking.serviceName,
    startsAt: booking.startsAt,
    endsAt: booking.endsAt,
    customerName: booking.customerName,
    customerContact: booking.customerContact,
    channel: booking.channel,
    status: booking.status,
    confirmedBy: booking.confirmedBy,
    rescheduledFrom: booking.rescheduledFrom,
    pendingChange: booking.pendingChange,
    decisionUntil: booking.decisionUntil,
    reminder: booking.reminderStatus,
    remindAt: booking.remindAt,
    visitOutcome: booking.visitOutcome,
    calendarSynced: booking.calendarSynced,
    conversationDeleted: booking.conversationId === null,
    calendar,
    createdAt: booking.createdAt,
    /** Запись — в системе бизнеса, а не в календаре Ketner. */
    external: booking.external === true,
  };
}

export class WorkerRuntime {
  readonly sync: BookingSync;
  readonly reminders: BookingReminders;
  /** Таблица цен (5.4); null — токена Таблицы нет в окружении. */
  readonly catalog: CatalogReader | null;
  /** Агенты, чья таблица цен сломана и владелец уже знает (одно уведомление за поломку). */
  private readonly catalogBroken = new Set<string>();
  private readonly ipLimiter: RateLimiter;
  private readonly conversationLimiter: RateLimiter;
  private readonly busyCache = new Map<string, { at: number; busy: Busy[] }>();
  private readonly capNoticed = new Set<string>();
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly fetchImpl: typeof fetch;
  private lastPurge = 0;

  constructor(private readonly deps: WorkerRuntimeDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message) => console.warn(message));
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.ipLimiter = new RateLimiter(HOUR, 3, this.now);
    this.conversationLimiter = new RateLimiter(HOUR, 3, this.now);
    this.sync = new BookingSync({
      bookings: deps.bookings,
      journal: deps.journal,
      connections: deps.connections,
      google: deps.google,
      settingsOf: async (userId, solutionId) => {
        const solution = await deps.solutions()?.getSolution(userId, solutionId);
        return readWorkerSettings(solution?.bot?.worker);
      },
      ...(deps.notify ? { notify: deps.notify } : {}),
      fetchImpl: this.fetchImpl,
      now: this.now,
      log: this.log,
    });
    this.reminders = new BookingReminders({
      bookings: deps.bookings,
      journal: () => deps.reminderJournal?.() ?? null,
      contextOf: async (booking) => {
        const solution = await deps.solutions()?.getSolution(booking.userId, booking.solutionId);
        const settings = readWorkerSettings(solution?.bot?.worker);
        return solution && settings
          ? { settings, language: await this.languageOf(solution) }
          : null;
      },
      // Напоминание по уже созданной записи — и без тарифа (тариф кончился): клиент на неё рассчитывает.
      enabledFor: (userId) => this.serviceOn(userId),
      send: (booking, message) => this.remindCustomer(booking, message),
      now: this.now,
      log: this.log,
    });
    this.catalog = deps.catalogToken
      ? new CatalogReader({ token: deps.catalogToken, fetchImpl: this.fetchImpl, now: this.now })
      : null;
  }

  /** Настройки агента этой записи. С системой бизнеса их могли и не заполнять — тогда обычные. */
  private settingsFor(
    booking: Booking,
    solution: Solution | null | undefined,
  ): WorkerSettings | null {
    const saved = readWorkerSettings(solution?.bot?.worker);
    if (saved || !booking.external) return saved;
    return defaultWorkerSettings(this.deps.timeZoneOf?.(booking.userId) ?? undefined);
  }

  /** Настройка напоминаний решения (для срока напоминания подтверждённой владельцем записи). */
  private async reminderRule(userId: string, solutionId: string) {
    const solution = await this.deps.solutions()?.getSolution(userId, solutionId);
    return reminderRuleOf(readWorkerSettings(solution?.bot?.worker));
  }

  private access(userId: string): AgentWorkerAccess {
    if (this.deps.enabledFor) return this.deps.enabledFor(userId) ? 'open' : 'off';
    return agentWorkerAccess(userId, this.deps.tierOf ?? (() => null));
  }

  /** Новые записи: инструменты записи в разговоре, включение, таблица цен. */
  private enabledFor(userId: string): boolean {
    return this.access(userId) === 'open';
  }

  /** Уже созданные записи (напоминания): без проверки тарифа, но с `AGENT_WORKER=off`. */
  private serviceOn(userId: string): boolean {
    return this.deps.enabledFor ? this.deps.enabledFor(userId) : agentWorkerServiceOn();
  }

  private googleState(userId: string): { state: GoogleState; connectionId: string | null } {
    const connection = this.deps.connections.activeOf(userId, 'google');
    if (!connection) return { state: 'not_connected', connectionId: null };
    if (connection.status !== 'connected')
      return { state: 'reconnect_required', connectionId: connection.id };
    if (!grantsOf(connection.scopes).calendar)
      return { state: 'scope_missing', connectionId: connection.id };
    return { state: 'connected', connectionId: connection.id };
  }

  // ─── Разговор ────────────────────────────────────────────────────────────────────────────

  /** Инструменты записи для ответа; null — агент-работник здесь не работает. */
  async turn(input: WorkerTurnInput): Promise<WorkerTurn | null> {
    const outside = this.deps.bookingCatalog?.();
    if (outside) {
      try {
        if (await outside.connected(input.userId, input.solutionId)) {
          return await this.outsideTurn(outside, input);
        }
      } catch (error) {
        // Где бизнес ведёт записи, неизвестно: в календарь Ketner наугад не пишем.
        this.log(`[booking] агент ${input.solutionId}: ход без записи (${errorCode(error)})`);
        return null;
      }
    }
    const turn = this.calendarTurn(input);
    const bookings = this.deps.bookings();
    if (!turn || !bookings) return turn;
    try {
      const lines = await ownVisitLines({
        bookings,
        solutionId: input.solutionId,
        visitorId: input.visitorId,
        now: this.now,
        settings: readWorkerSettings(input.bot?.worker)!,
        language: input.language,
      });
      turn.instructions += ownVisitsRule(lines, input.language);
    } catch (error) {
      // Без этого списка агент отвечает как раньше: записи есть в my_bookings.
      this.log(`[booking] агент ${input.solutionId}: записи клиента (${errorCode(error)})`);
    }
    return turn;
  }

  /** Запись в календарь Ketner. */
  calendarTurn(input: WorkerTurnInput): WorkerTurn | null {
    const settings = readWorkerSettings(input.bot?.worker);
    if (!settings?.enabled || !settings.calendar?.id) return null;
    if (!this.enabledFor(input.userId) || !this.deps.platformEnabled(input.solutionId)) return null;
    const bookings = this.deps.bookings();
    const google = this.googleState(input.userId);
    if (!bookings || google.state !== 'connected' || !google.connectionId) return null;
    const channel = channelOf(input.visitorId);
    const calendarId = settings.calendar.id;
    const connectionId = google.connectionId;
    const catalog = settings.catalog && this.catalog ? settings.catalog : null;
    const tools = workerTools({
      settings,
      userId: input.userId,
      solutionId: input.solutionId,
      conversationId: input.conversationId,
      visitorId: input.visitorId,
      channel,
      ip: channel === 'web' ? (input.ip ?? null) : null,
      language: input.language,
      now: this.now,
      bookings,
      ownerBusy: (from, to, fresh) =>
        this.ownerBusy(connectionId, calendarId, settings.timeZone, from, to, fresh),
      limits: { ip: this.ipLimiter, conversation: this.conversationLimiter },
      cancelAsked: this.cancelAsked,
      message: input.message,
      changed: (booking) => {
        this.sync.kick(booking);
        void this.deps.onBooked?.(booking);
        if (channel === 'telegram_business') this.noteBooked(booking);
      },
      dailyCapReached: () => this.dailyCap(input.userId, input.solutionId, settings),
      requested: (booking, previous) => this.requested(booking, previous, settings),
      ...(catalog
        ? {
            catalog: (query: string) =>
              this.lookupCatalog(input.userId, input.solutionId, catalog, query),
          }
        : {}),
    });
    return {
      tools,
      instructions: workerInstructions(settings, input.language, this.now(), catalog !== null),
      policy: workerApprovalPolicy(settings),
      actions: WORKER_ACTIONS,
    };
  }

  /**
   * Агент, у которого подключена система бизнеса: пишет только в неё, включена ли запись в календарь
   * Ketner — неважно. Система закрыта или не отвечает — без инструментов: клиент оставит контакт.
   */
  private async outsideTurn(
    catalog: BookingCatalog,
    input: WorkerTurnInput,
  ): Promise<WorkerTurn | null> {
    const { userId, solutionId, conversationId, visitorId, language } = input;
    const bookings = this.deps.bookings();
    const visits = this.deps.visits?.();
    if (!bookings || !visits || !this.deps.platformEnabled(solutionId)) return null;
    if (!this.enabledFor(userId) || !this.deps.bookingSystemOpen?.(userId)) return null;
    const offer = await catalog.offer(userId, solutionId);
    if (!offer) return null;
    const channel = channelOf(visitorId);
    // Копия: часовой пояс филиала станет известен из первого же ответа о свободном времени.
    const settings = {
      ...(readWorkerSettings(input.bot?.worker) ??
        defaultWorkerSettings(this.deps.timeZoneOf?.(userId) ?? undefined)),
    };
    const own = await ownBookingLines({
      bookings,
      visits,
      solutionId,
      visitorId,
      now: this.now,
      settings,
      language,
    });
    const prices = settings.catalog && this.catalog ? settings.catalog : null;
    const tools = bookingTools({
      offer,
      catalog,
      visits,
      bookings,
      settings,
      userId,
      solutionId,
      conversationId,
      visitorId,
      channel,
      ip: channel === 'web' ? (input.ip ?? null) : null,
      language,
      now: this.now,
      limits: { ip: this.ipLimiter, conversation: this.conversationLimiter },
      cancelAsked: this.cancelAsked,
      message: input.message,
      sawTime: async (datetime) => {
        const zone = zoneFor(datetime, [settings.timeZone, this.deps.timeZoneOf?.(userId)]);
        if (!zone || zone === settings.timeZone) return;
        settings.timeZone = zone;
        await this.keepTimeZone(userId, solutionId, zone);
      },
      booked: (booking) => {
        void this.deps.onBooked?.(booking);
        if (channel === 'telegram_business') this.noteBooked(booking);
      },
      unclear: (booking) => this.requested(booking, null, settings),
      late: (kind, booking) =>
        this.background(
          this.tellCustomer(
            booking,
            settledVisitText(kind, booking, settings.timeZone, language),
            true,
          ),
          `[booking] итог по ${booking.id} клиенту не отправлен`,
        ),
      dailyCapReached: () => this.dailyCap(userId, solutionId, settings, 'daily_cap_outside'),
    });
    if (prices) {
      tools.push(
        catalogTool(
          (query) => this.lookupCatalog(userId, solutionId, prices, query),
          () => settings.timeZone,
        ),
      );
    }
    return {
      tools,
      instructions: [
        bookingInstructions(offer, settings, language, this.now(), own),
        ...(prices ? [CATALOG_RULE[language === 'en' ? 'en' : 'ru']] : []),
      ].join('\n'),
      policy: workerApprovalPolicy(settings),
      actions: WORKER_ACTIONS,
    };
  }

  /** Часовой пояс филиала — в настройки записи: по нему владельцу и клиенту называют время. */
  private async keepTimeZone(userId: string, solutionId: string, timeZone: string): Promise<void> {
    try {
      const kept = await this.writeWorker(userId, solutionId, 'ru', (current) => ({
        ...current,
        timeZone,
      }));
      if (kept.ok) this.log(`[booking] агент ${solutionId}: часовой пояс филиала — ${timeZone}`);
    } catch (error) {
      this.log(`[booking] агент ${solutionId}: часовой пояс не сохранён (${errorCode(error)})`);
    }
  }

  /** Запись из личного чата владельца — этап продажи `booked` (builder/sales-stage.ts). */
  private noteBooked(booking: Booking): void {
    if (!booking.conversationId) return;
    if (booking.status !== 'confirmed' && booking.status !== 'awaiting_owner') return;
    const at = new Date(this.now()).toISOString();
    void this.deps
      .solutions()
      ?.setSalesStage(booking.solutionId, booking.conversationId, 'booked', SALES_FROM.booked, at)
      .catch((error: unknown) => {
        this.log(`[booking] этап разговора не записан: ${errorCode(error)}`);
      });
  }

  /**
   * События владельца в «Записях Ketner» (5.1). Кэш 60 секунд; `fresh` — без кэша. Google не
   * ответил — последний известный ответ для того же окна, иначе пусто: клиента всё равно можно
   * записать (время держит строка в Ketner), а сбой — в лог.
   */
  private async ownerBusy(
    connectionId: string,
    calendarId: string,
    timeZone: string,
    from: number,
    to: number,
    fresh: boolean,
  ): Promise<Busy[]> {
    const key = `${calendarId}|${from}|${to}`;
    const cached = this.busyCache.get(key);
    if (!fresh && cached && this.now() - cached.at < BUSY_CACHE_MS) return cached.busy;
    const google = this.deps.google();
    try {
      if (!google) throw new DeploymentError('google_unavailable');
      const busy = await withGoogleToken(this.deps, google, connectionId, (token) =>
        ownerBusy(token, calendarId, from, to, timeZone, this.fetchImpl),
      );
      if (this.busyCache.size > 2_000) this.busyCache.clear();
      this.busyCache.set(key, { at: this.now(), busy });
      return busy;
    } catch (error) {
      this.log(
        `[booking] занятость в Google не прочитана (${errorCode(error)}): только записи Ketner`,
      );
      return cached?.busy ?? [];
    }
  }

  /**
   * Строки таблицы цен по запросу клиента (5.4). Таблица недоступна — null: агент скажет «цены
   * сейчас недоступны». Отозван доступ, файла или листа нет — владельцу одно уведомление за поломку;
   * Google просто не ответил — только лог.
   */
  private async lookupCatalog(
    userId: string,
    solutionId: string,
    catalog: NonNullable<WorkerSettings['catalog']>,
    query: string,
  ): Promise<{ items: ReturnType<typeof findItems>; at: number } | null> {
    if (!this.catalog) return null;
    try {
      const { items, at } = await this.catalog.items(userId, solutionId, catalog);
      this.catalogBroken.delete(solutionId);
      return { items: findItems(items, query), at };
    } catch (error) {
      const code: CatalogFailure = error instanceof CatalogError ? error.code : 'unavailable';
      this.log(`[catalog] таблица цен агента ${solutionId} не прочитана: ${code}`);
      if (code !== 'unavailable' && !this.catalogBroken.has(solutionId)) {
        if (this.catalogBroken.size > 5_000) this.catalogBroken.clear();
        this.catalogBroken.add(solutionId);
        void this.deps.notify?.(userId, 'catalog_unavailable').catch((failure: unknown) => {
          this.log(`[catalog] уведомление владельцу не отправлено: ${errorCode(failure)}`);
        });
      }
      return null;
    }
  }

  /** Дневной предел автозаписей: уведомление владельцу — одно в день бизнеса. */
  private dailyCap(
    userId: string,
    solutionId: string,
    settings: WorkerSettings,
    notice: 'daily_cap' | 'daily_cap_outside' = 'daily_cap',
  ): void {
    const key = `${solutionId}:${businessDayStart(this.now(), settings.timeZone)}`;
    if (this.capNoticed.has(key)) return;
    if (this.capNoticed.size > 5_000) this.capNoticed.clear();
    this.capNoticed.add(key);
    this.log(`[booking] агент ${solutionId}: дневной предел автозаписей исчерпан`);
    void this.deps.notify?.(userId, notice).catch((error: unknown) => {
      this.log(`[booking] уведомление о пределе не отправлено: ${errorCode(error)}`);
    });
  }

  /** Изменение ждёт владельца: уведомление с кнопками в фоне (ответ клиенту его не ждёт). */
  private requested(booking: Booking, previous: Booking | null, settings: WorkerSettings): void {
    if (!this.deps.notifyDecision || !booking.pendingChange || !booking.decisionUntil) return;
    const request: DecisionRequest = {
      bookingId: booking.id,
      solutionId: booking.solutionId,
      change: booking.pendingChange,
      serviceName: booking.serviceName,
      customerName: booking.customerName,
      channel: booking.channel,
      startsAt: booking.startsAt,
      previousStartsAt: previous?.startsAt ?? null,
      decisionUntil: booking.decisionUntil,
      timeZone: settings.timeZone,
      ...(booking.external ? { external: true } : {}),
    };
    this.background(
      this.deps.notifyDecision(booking.userId, request),
      `[booking] уведомление о решении по ${booking.id} не отправлено`,
    );
  }

  private readonly cancelAsked: CancelQuestions = new Map();
  private readonly pending = new Set<Promise<unknown>>();

  /** Фоновая работа (уведомления, сообщения клиенту): сбой — в лог, тесты ждут `drain`. */
  private background(work: Promise<unknown>, failure: string): void {
    const run = work.catch((error: unknown) => this.log(`${failure}: ${errorCode(error)}`));
    this.pending.add(run);
    void run.finally(() => this.pending.delete(run));
  }

  /** Тесты: дождаться уведомлений, сообщений клиенту и копии в Google. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
    await this.sync.drain();
  }

  /** Язык клиента: язык действующей версии бота. */
  private async languageOf(solution: Solution): Promise<Language> {
    if (solution.activeVersion === null) return 'ru';
    const version = await this.deps
      .solutions()
      ?.getVersion(solution.ownerId, solution.id, solution.activeVersion);
    return version && !isToolConfig(version.config) ? version.config.language : 'ru';
  }

  /**
   * Сообщение клиенту (6.1, пункт 5): строка в разговоре всегда (на сайте клиент увидит её при
   * следующем открытии), в Telegram — сразу, в WhatsApp — если открыто окно 24 часа. Разговор удалён
   * владельцем — сообщить нечем. Личный Telegram владельца — `personal`. `automatic` — владелец это
   * сообщение не решал (срок вышел).
   */
  private async tellCustomer(
    booking: Booking,
    text: string,
    automatic = false,
  ): Promise<CustomerDelivery> {
    const store = this.deps.solutions();
    if (!booking.conversationId || !store) return 'no_conversation';
    const conversation = await store.getConversation(booking.solutionId, booking.conversationId);
    if (!conversation) return 'no_conversation';
    if (booking.channel === 'telegram_business') {
      return this.personal(booking, conversation, text, automatic);
    }
    await this.saveLine(booking, conversation.id, text);
    if (booking.channel === 'web') return 'in_chat';
    if (!this.deps.customers) return 'no_channel';
    return this.deps.customers(booking.channel, booking.solutionId, conversation.visitorId, text);
  }

  /** Строка агента в разговоре с клиентом. */
  private async saveLine(booking: Booking, conversationId: string, text: string): Promise<void> {
    await this.deps.solutions()!.addBotMessage({
      id: randomUUID(),
      conversationId,
      solutionId: booking.solutionId,
      ownerId: booking.userId,
      role: 'assistant',
      content: text,
      model: null,
      offerContact: false,
      creditsUsd: 0,
      status: 'complete',
      createdAt: new Date(this.now()).toISOString(),
    });
  }

  /**
   * Клиенту в личный чат владельца (docs/PRODUCT_V2.md, 1.5): от его имени через подключение
   * Telegram Business. Не ушло (окно 24 часа, режим «Черновик», нет права) — готовый текст получает
   * владелец (`owner_sends`) и отправляет сам. Строка в разговоре — только про ушедшее: иначе
   * кабинет и модель считали бы, что клиент это прочитал. Повторов нет.
   */
  private async personal(
    booking: Booking,
    conversation: BotConversation,
    text: string,
    automatic: boolean,
  ): Promise<CustomerDelivery> {
    // Клиент просил не писать — сам агент первым не пишет, решает владелец.
    const delivery =
      automatic && conversation.followupsOptOutAt
        ? 'needs_owner'
        : ((await this.deps.customers?.(
            'telegram_business',
            booking.solutionId,
            conversation.visitorId,
            text,
            { automatic },
          )) ?? 'no_channel');
    if (delivery === 'sent') {
      await this.saveLine(booking, conversation.id, text);
      return 'sent';
    }
    // Чат исключён владельцем или как личный: ни клиенту, ни владельцу.
    if (delivery === 'ignored') return 'ignored';
    const chatId = /^tgb:(\d{1,20})$/.exec(conversation.visitorId)?.[1];
    if (!chatId || !this.deps.ownerSends) return 'error';
    const reason = OWNER_SENDS_REASON[delivery] ?? 'error';
    try {
      await this.deps.ownerSends(booking.userId, {
        solutionId: booking.solutionId,
        conversationId: conversation.id,
        chatId: Number(chatId),
        customerName: booking.customerName,
        text,
        reason,
      });
    } catch (error) {
      this.log(`[booking] текст клиенту по ${booking.id} владельцу не ушёл: ${errorCode(error)}`);
      return 'error';
    }
    return reason === 'error' ? 'error' : 'owner_sends';
  }

  /**
   * Напоминание (раздел 8): только в мессенджер, без строки заранее — строка в разговоре появляется,
   * когда сообщение ушло (в WhatsApp вне окна его не будет вовсе). Сайт — `web`: каналов нет.
   */
  private async remindCustomer(
    booking: Booking,
    text: string,
    { automatic = true } = {},
  ): Promise<CustomerDelivery> {
    const store = this.deps.solutions();
    if (!booking.conversationId || !store) return 'no_conversation';
    if (booking.channel === 'web') return 'web';
    const conversation = await store.getConversation(booking.solutionId, booking.conversationId);
    if (!conversation) return 'no_conversation';
    if (booking.channel === 'telegram_business') {
      // «Не пишите» — напоминания нет ни от агента, ни через владельца.
      if (conversation.followupsOptOutAt) return 'stopped';
      return this.personal(booking, conversation, text, automatic);
    }
    if (!this.deps.customers) return 'no_channel';
    const delivery = await this.deps.customers(
      booking.channel,
      booking.solutionId,
      conversation.visitorId,
      text,
    );
    if (delivery === 'sent') await this.saveLine(booking, conversation.id, text);
    return delivery;
  }

  /** Сообщение клиенту по команде владельца (owner-commands/visit-messages.ts): решил он, а не агент. */
  writeCustomer(booking: Booking, text: string): Promise<CustomerDelivery> {
    return this.remindCustomer(booking, text, { automatic: false });
  }

  /** Дойдёт ли сообщение: `can_send` или почему нет. Ничего не отправляет. */
  async canWrite(booking: Booking): Promise<CustomerDelivery> {
    const store = this.deps.solutions();
    if (!booking.conversationId || !store) return 'no_conversation';
    if (booking.channel === 'web') return 'web';
    const conversation = await store.getConversation(booking.solutionId, booking.conversationId);
    if (!conversation) return 'no_conversation';
    if (conversation.followupsOptOutAt) return 'stopped';
    if (!this.deps.customers) return 'no_channel';
    const { visitorId } = conversation;
    return this.deps.customers(booking.channel, booking.solutionId, visitorId, '', { check: true });
  }

  /** Язык, на котором агент пишет клиентам. */
  async customerLanguage(userId: string, solutionId: string): Promise<Language> {
    const solution = await this.deps.solutions()?.getSolution(userId, solutionId);
    return solution ? this.languageOf(solution) : 'ru';
  }

  /** Ближайшее свободное время той же услуги (сообщение клиенту после отказа в записи). */
  private async freeSoon(booking: Booking, settings: WorkerSettings): Promise<number[]> {
    const bookings = this.deps.bookings();
    if (!bookings) return [];
    const service = settings.services.find((item) => item.key === booking.serviceKey);
    const minutes =
      service?.minutes ??
      Math.round((Date.parse(booking.endsAt) - Date.parse(booking.startsAt)) / 60_000);
    const now = this.now();
    const from = businessDayStart(now, settings.timeZone);
    const to = from + 7 * 24 * HOUR;
    const busy = [
      ...(await bookings.busyBetween(booking.solutionId, from, to, settings.bufferMinutes, now)),
      ...(await this.googleBusy(booking.userId, settings, from, to)),
    ];
    const result = freeSlots({
      settings,
      minutes,
      fromDay: formatDay(wallTime(now, settings.timeZone)),
      toDay: formatDay(wallTime(now + 6 * 24 * HOUR, settings.timeZone)),
      busy,
      now,
      limit: 3,
    });
    return result.ok ? result.slots : [];
  }

  /** Занятость владельца из Google для сообщения клиенту; нет подключения — только записи Ketner. */
  private async googleBusy(
    userId: string,
    settings: WorkerSettings,
    from: number,
    to: number,
  ): Promise<Busy[]> {
    const google = this.googleState(userId);
    if (google.state !== 'connected' || !google.connectionId || !settings.calendar?.id) return [];
    return this.ownerBusy(
      google.connectionId,
      settings.calendar.id,
      settings.timeZone,
      from,
      to,
      false,
    );
  }

  /**
   * Итог ожидающего изменения: копия в Google (с `owner_approval:<id>`) и сообщение клиенту. Строку
   * закрыл ровно один процесс (решение или обход), поэтому и сообщение уходит один раз.
   */
  private async finish(decided: Decided): Promise<CustomerDelivery> {
    const { booking, previous, change, outcome } = decided;
    if (outcome === 'confirmed') {
      const approval = `owner_approval:${booking.id}`;
      this.sync.kick(booking, approval);
      if (change === 'create') void this.deps.onBooked?.(booking);
      if (change === 'reschedule' && previous) this.sync.kick(previous, approval);
    }
    const solution = await this.deps.solutions()?.getSolution(booking.userId, booking.solutionId);
    const settings = this.settingsFor(booking, solution);
    if (!solution || !settings) return 'no_conversation';
    // Срок здесь — начало визита: «не подтвердили» в эту минуту может быть неправдой.
    if (booking.external && outcome === 'expired') return 'no_conversation';
    const language = await this.languageOf(solution);
    // Свободное время системы бизнеса агент назовёт сам, когда клиент ответит.
    const free =
      change === 'create' && outcome !== 'confirmed' && !booking.external
        ? await this.freeSoon(booking, settings)
        : [];
    const delivery = await this.tellCustomer(
      booking,
      customerOutcomeText(decided, settings.timeZone, language, free),
      outcome === 'expired',
    );
    this.log(`[booking] итог ${change}/${outcome} по ${booking.id}: клиенту — ${delivery}`);
    return delivery;
  }

  /**
   * Записи в системе бизнеса, на которые она сразу не ответила: клиенту — чем кончилось, а если
   * неизвестно, создалась ли запись, решает владелец.
   */
  private async settleVisits(): Promise<void> {
    const visits = this.deps.visits?.();
    if (!visits) return;
    for (const { kind, booking } of await visits.sweep(async () => null)) {
      const solution = await this.deps.solutions()?.getSolution(booking.userId, booking.solutionId);
      const settings = this.settingsFor(booking, solution);
      if (!solution || !settings) continue;
      this.log(`[booking] ${booking.id} в системе бизнеса: ${kind}`);
      if (kind === 'create_unknown') {
        this.requested(booking, null, settings);
        continue;
      }
      const language = await this.languageOf(solution);
      const message = settledVisitText(kind, booking, settings.timeZone, language);
      this.background(
        this.tellCustomer(booking, message, true),
        `[booking] итог по ${booking.id} клиенту не отправлен`,
      );
    }
  }

  // ─── Владелец ────────────────────────────────────────────────────────────────────────────

  private async ownBot(userId: string, solutionId: string): Promise<Solution | null> {
    const solution = await this.deps.solutions()?.getSolution(userId, solutionId);
    return solution && solution.type === 'customer_bot' && solution.bot ? solution : null;
  }

  private problemsOf(
    userId: string,
    solutionId: string,
    settings: WorkerSettings,
    google: GoogleState,
  ): EnableProblem[] {
    const problems: EnableProblem[] = [];
    const access = this.access(userId);
    if (access === 'tier_required') problems.push('tier_required');
    else if (access !== 'open' || !this.deps.bookings()) problems.push('not_available');
    if (!this.deps.platformEnabled(solutionId)) problems.push('not_platform');
    if (google === 'not_connected') problems.push('google_not_connected');
    if (google === 'reconnect_required' || google === 'scope_missing')
      problems.push('google_reconnect');
    if (settings.services.length === 0) problems.push('no_services');
    if (!hasWorkingHours(settings)) problems.push('no_hours');
    return problems;
  }

  async view(userId: string, solutionId: string): Promise<WorkerView | null> {
    const solution = await this.ownBot(userId, solutionId);
    if (!solution) return null;
    const settings =
      readWorkerSettings(solution.bot!.worker) ??
      defaultWorkerSettings(this.deps.timeZoneOf?.(userId) ?? undefined);
    const google = this.googleState(userId).state;
    return {
      available: this.enabledFor(userId),
      access: this.access(userId),
      platform: this.deps.platformEnabled(solutionId),
      google,
      settings,
      problems: this.problemsOf(userId, solutionId, settings, google),
      prices: this.catalog !== null,
    };
  }

  async save(
    userId: string,
    solutionId: string,
    body: unknown,
    language: Language,
  ): Promise<OwnerResult<{ view: WorkerView }>> {
    const parsed = workerSettingsBodySchema.safeParse(body);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: 'validation_failed',
        message: text(language, 'Проверьте настройки записи.', 'Check the booking settings.'),
      };
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const solution = await this.ownBot(userId, solutionId);
      if (!solution)
        return {
          ok: false,
          status: 404,
          code: 'not_found',
          message: text(language, 'Агент не найден', 'Agent not found'),
        };
      const previous = readWorkerSettings(solution.bot!.worker);
      const next: WorkerSettings = {
        ...parsed.data,
        ...(previous?.calendar ? { calendar: previous.calendar } : {}),
        ...(previous?.catalog ? { catalog: previous.catalog } : {}),
      };
      if (next.enabled) {
        const google = this.googleState(userId);
        const problems = this.problemsOf(userId, solutionId, next, google.state);
        if (problems.length > 0) {
          return {
            ok: false,
            status: 409,
            code: 'cannot_enable',
            message: text(
              language,
              'Агента-работника пока нельзя включить.',
              'The booking agent cannot be turned on yet.',
            ),
            problems,
          };
        }
        const calendar = await this.ensureCalendar(
          google.connectionId!,
          next.calendar?.id,
          next.timeZone,
          language,
        );
        if (!calendar.ok) return calendar;
        next.calendar = { id: calendar.id };
      }
      const store = this.deps.solutions();
      if (!store)
        return {
          ok: false,
          status: 503,
          code: 'unavailable',
          message: text(language, 'Сервис временно недоступен.', 'Service unavailable.'),
        };
      const updated = await store.updateSolution(
        {
          ...solution,
          bot: { ...solution.bot!, worker: next },
          updatedAt: new Date(this.now()).toISOString(),
        },
        solution.version,
      );
      if (updated) {
        await this.rescheduleReminders(solutionId, previous, next);
        const view = await this.view(userId, solutionId);
        return { ok: true, view: view! };
      }
    }
    return {
      ok: false,
      status: 409,
      code: 'conflict',
      message: text(
        language,
        'Агент только что изменился. Обновите страницу.',
        'The agent has just changed. Reload the page.',
      ),
    };
  }

  /**
   * Сменились час или пояс напоминаний, или их включили снова — пересчитать срок уже запланированных
   * (раздел 13.3). Выключение строки не трогает: напоминание снимается в момент отправки, а при
   * повторном включении срок снова пересчитается. Сбой не мешает сохранению — только лог.
   */
  private async rescheduleReminders(
    solutionId: string,
    previous: WorkerSettings | null,
    next: WorkerSettings,
  ): Promise<void> {
    const rule = reminderRuleOf(next);
    const before = reminderRuleOf(previous);
    const bookings = this.deps.bookings();
    if (!rule?.enabled || !bookings) return;
    if (before?.enabled && before.hour === rule.hour && before.timeZone === rule.timeZone) {
      return;
    }
    try {
      const count = await bookings.rescheduleReminders(solutionId, rule, this.now());
      if (count > 0)
        this.log(`[booking] агент ${solutionId}: срок напоминаний пересчитан (${count})`);
    } catch (error) {
      this.log(
        `[booking] срок напоминаний агента ${solutionId} не пересчитан: ${errorCode(error)}`,
      );
    }
  }

  /** «Записи Ketner»: прежний календарь, если он есть в Google, иначе новый (calendar.create_calendar). */
  private async ensureCalendar(
    connectionId: string,
    current: string | undefined,
    timeZone: string,
    language: Language,
  ): Promise<
    { ok: true; id: string } | { ok: false; status: number; code: string; message: string }
  > {
    const google = this.deps.google();
    try {
      if (!google) throw new DeploymentError('google_unavailable');
      const id = await withGoogleToken(this.deps, google, connectionId, async (token) => {
        if (
          current &&
          CALENDAR_ID.test(current) &&
          (await leadCalendarExists(token, current, this.fetchImpl))
        ) {
          return current;
        }
        return createLeadCalendar(
          token,
          bookingCalendarName(language === 'en' ? 'en' : 'ru'),
          timeZone,
          this.fetchImpl,
        );
      });
      if (id !== current)
        this.log(`[booking] создан календарь записей подключения ${connectionId}`);
      return { ok: true, id };
    } catch (error) {
      const reconnect =
        (error instanceof DeploymentError && error.code === 'reconnect_required') ||
        (error instanceof GoogleApiError && error.code === 'insufficient_scope');
      return reconnect
        ? {
            ok: false,
            status: 409,
            code: 'google_reconnect',
            message: text(
              language,
              'Подключите Google снова: доступ к Календарю отозван.',
              'Connect Google again: Calendar access was revoked.',
            ),
          }
        : {
            ok: false,
            status: 502,
            code: 'google_unavailable',
            message: text(
              language,
              'Google Календарь сейчас не отвечает. Попробуйте ещё раз.',
              'Google Calendar is not responding. Try again.',
            ),
          };
    }
  }

  // ─── Таблица цен (5.4) ───────────────────────────────────────────────────────────────────

  private catalogRefusal(
    code: CatalogFailure,
    language: Language,
  ): { ok: false; status: number; code: string; message: string } {
    switch (code) {
      case 'reconnect':
        return {
          ok: false,
          status: 409,
          code: 'sheets_reconnect',
          message: text(
            language,
            'Подключите Google Таблицу в кабинете: без неё Ketner не может прочитать таблицу цен.',
            'Connect Google Sheets in your account: without it Ketner cannot read the price list.',
          ),
        };
      case 'no_access':
        return {
          ok: false,
          status: 409,
          code: 'catalog_no_access',
          message: text(
            language,
            'Нет доступа к этой таблице. Выберите её снова через «Выбрать таблицу».',
            'No access to this spreadsheet. Choose it again with “Choose a spreadsheet”.',
          ),
        };
      case 'no_sheet':
        return {
          ok: false,
          status: 409,
          code: 'catalog_no_sheet',
          message: text(
            language,
            'В таблице нет такого листа. Выберите лист снова.',
            'The spreadsheet has no such sheet. Choose the sheet again.',
          ),
        };
      case 'unavailable':
        return {
          ok: false,
          status: 502,
          code: 'google_unavailable',
          message: text(
            language,
            'Google Таблицы сейчас не отвечают. Попробуйте ещё раз.',
            'Google Sheets is not responding. Try again.',
          ),
        };
    }
  }

  /** Таблицу цен можно трогать: свой бот, пилот, токен Таблицы в окружении. */
  private async catalogOwner(
    userId: string,
    solutionId: string,
    language: Language,
  ): Promise<
    | { ok: true; reader: CatalogReader; settings: WorkerSettings | null }
    | { ok: false; status: number; code: string; message: string }
  > {
    const solution = await this.ownBot(userId, solutionId);
    if (!solution)
      return {
        ok: false,
        status: 404,
        code: 'not_found',
        message: text(language, 'Агент не найден', 'Agent not found'),
      };
    if (!this.catalog || !this.enabledFor(userId))
      return {
        ok: false,
        status: 409,
        code: 'not_available',
        message: text(
          language,
          'Таблица цен пока недоступна.',
          'The price list is not available yet.',
        ),
      };
    return { ok: true, reader: this.catalog, settings: readWorkerSettings(solution.bot!.worker) };
  }

  /** Файл из Google Picker: название, листы и их первые строки — для выбора листа и колонок. */
  async catalogPreview(
    userId: string,
    solutionId: string,
    body: unknown,
    language: Language,
  ): Promise<OwnerResult<{ title: string; sheets: { title: string; headers: string[] }[] }>> {
    const owner = await this.catalogOwner(userId, solutionId, language);
    if (!owner.ok) return owner;
    const fileId = catalogFileIdSchema.safeParse((body as { fileId?: unknown } | null)?.fileId);
    if (!fileId.success)
      return {
        ok: false,
        status: 400,
        code: 'validation_failed',
        message: text(language, 'Выберите таблицу.', 'Choose a spreadsheet.'),
      };
    try {
      const preview = await owner.reader.preview(userId, fileId.data);
      return { ok: true, ...preview };
    } catch (error) {
      return this.catalogRefusal(
        error instanceof CatalogError ? error.code : 'unavailable',
        language,
      );
    }
  }

  /** Выбранные таблица, лист и колонки: сервер проверяет доступ и лист, потом сохраняет. */
  async saveCatalog(
    userId: string,
    solutionId: string,
    body: unknown,
    language: Language,
  ): Promise<OwnerResult<{ view: WorkerView }>> {
    const owner = await this.catalogOwner(userId, solutionId, language);
    if (!owner.ok) return owner;
    const parsed = catalogSettingsSchema.safeParse(body);
    if (!parsed.success)
      return {
        ok: false,
        status: 400,
        code: 'validation_failed',
        message: text(
          language,
          'Выберите лист и колонку с названием.',
          'Choose the sheet and the name column.',
        ),
      };
    let title: string;
    try {
      const preview = await owner.reader.preview(userId, parsed.data.fileId);
      if (!preview.sheets.some((sheet) => sheet.title === parsed.data.sheet))
        return this.catalogRefusal('no_sheet', language);
      title = preview.title;
    } catch (error) {
      return this.catalogRefusal(
        error instanceof CatalogError ? error.code : 'unavailable',
        language,
      );
    }
    const saved = await this.writeWorker(userId, solutionId, language, (current) => ({
      ...current,
      catalog: { ...parsed.data, title },
    }));
    if (saved.ok) {
      owner.reader.forget(solutionId);
      this.catalogBroken.delete(solutionId);
      this.log(`[catalog] агент ${solutionId}: выбрана таблица цен`);
    }
    return saved;
  }

  /** «Отключить»: агент больше не читает таблицу; сам файл в Google не трогается. */
  async removeCatalog(
    userId: string,
    solutionId: string,
    language: Language,
  ): Promise<OwnerResult<{ view: WorkerView }>> {
    const solution = await this.ownBot(userId, solutionId);
    if (!solution)
      return {
        ok: false,
        status: 404,
        code: 'not_found',
        message: text(language, 'Агент не найден', 'Agent not found'),
      };
    const saved = await this.writeWorker(userId, solutionId, language, (current) => {
      const { catalog: _removed, ...rest } = current;
      return rest;
    });
    if (saved.ok) {
      this.catalog?.forget(solutionId);
      this.catalogBroken.delete(solutionId);
    }
    return saved;
  }

  /** «Обновить сейчас»: кэш сбрасывается, таблица читается заново. */
  async refreshCatalog(
    userId: string,
    solutionId: string,
    language: Language,
  ): Promise<OwnerResult<{ rows: number; readAt: string }>> {
    const owner = await this.catalogOwner(userId, solutionId, language);
    if (!owner.ok) return owner;
    const catalog = owner.settings?.catalog;
    if (!catalog)
      return {
        ok: false,
        status: 409,
        code: 'no_catalog',
        message: text(language, 'Таблица цен не выбрана.', 'No price list is chosen.'),
      };
    try {
      const { items, at } = await owner.reader.items(userId, solutionId, catalog, true);
      this.catalogBroken.delete(solutionId);
      return { ok: true, rows: items.length, readAt: new Date(at).toISOString() };
    } catch (error) {
      return this.catalogRefusal(
        error instanceof CatalogError ? error.code : 'unavailable',
        language,
      );
    }
  }

  /** Изменить сохранённые настройки агента-работника (без настроек — от настроек по умолчанию). */
  private async writeWorker(
    userId: string,
    solutionId: string,
    language: Language,
    change: (current: WorkerSettings) => WorkerSettings,
  ): Promise<OwnerResult<{ view: WorkerView }>> {
    const store = this.deps.solutions();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const solution = await this.ownBot(userId, solutionId);
      if (!solution)
        return {
          ok: false,
          status: 404,
          code: 'not_found',
          message: text(language, 'Агент не найден', 'Agent not found'),
        };
      if (!store)
        return {
          ok: false,
          status: 503,
          code: 'unavailable',
          message: text(language, 'Сервис временно недоступен.', 'Service unavailable.'),
        };
      const current =
        readWorkerSettings(solution.bot!.worker) ??
        defaultWorkerSettings(this.deps.timeZoneOf?.(userId) ?? undefined);
      const updated = await store.updateSolution(
        {
          ...solution,
          bot: { ...solution.bot!, worker: change(current) },
          updatedAt: new Date(this.now()).toISOString(),
        },
        solution.version,
      );
      if (updated) {
        const view = await this.view(userId, solutionId);
        return { ok: true, view: view! };
      }
    }
    return {
      ok: false,
      status: 409,
      code: 'conflict',
      message: text(
        language,
        'Агент только что изменился. Обновите страницу.',
        'The agent has just changed. Reload the page.',
      ),
    };
  }

  async list(
    userId: string,
    solutionId: string,
  ): Promise<{ bookings: Booking[]; calendar: Record<string, CalendarState> } | null> {
    const solution = await this.ownBot(userId, solutionId);
    const bookings = this.deps.bookings();
    if (!solution || !bookings) return null;
    const items = await bookings.listForOwner(userId, solutionId, this.now(), 200);
    return { bookings: items, calendar: await this.sync.states(userId, items) };
  }

  /** «Записать в календарь»: копия в Google не удалась — повторить сейчас. */
  async resync(
    userId: string,
    solutionId: string,
    bookingId: string,
    language: Language,
  ): Promise<
    OwnerResult<{ result: ResyncResult; booking: Booking; calendar: CalendarState | null }>
  > {
    const bookings = this.deps.bookings();
    const booking = bookings ? await bookings.get(solutionId, bookingId) : null;
    if (!bookings || !booking || booking.userId !== userId) {
      return {
        ok: false,
        status: 404,
        code: 'not_found',
        message: text(language, 'Запись не найдена', 'Booking not found'),
      };
    }
    if (this.googleState(userId).state !== 'connected') {
      return {
        ok: false,
        status: 409,
        code: 'google_reconnect',
        message: text(
          language,
          'Сначала подключите Google снова (Автоматизации → Google), затем повторите.',
          'Connect Google again first (Automations → Google), then try again.',
        ),
      };
    }
    const result = await this.sync.resync(booking);
    if (result === 'unavailable') {
      return {
        ok: false,
        status: 503,
        code: 'unavailable',
        message: text(language, 'Сервис временно недоступен.', 'Service unavailable.'),
      };
    }
    const fresh = (await bookings.get(solutionId, bookingId)) ?? booking;
    const states = await this.sync.states(userId, [fresh]);
    return { ok: true, result, booking: fresh, calendar: states[fresh.id] ?? null };
  }

  /**
   * Решение владельца (кнопки Telegram или «Записи»): подтвердить или отклонить ожидающее изменение.
   * `solutionId` — null из Telegram (там известен только владелец). Срок истёк — изменение закрыто
   * как `expired`: «срок истёк — изменение не применено».
   */
  async decide(
    userId: string,
    solutionId: string | null,
    bookingId: string,
    approve: boolean,
    language: Language,
  ): Promise<
    OwnerResult<{
      booking: Booking;
      outcome: Decided['outcome'];
      delivery: CustomerDelivery;
      message: string;
    }>
  > {
    const bookings = this.deps.bookings();
    if (!bookings || !BOOKING_ID_PATTERN.test(bookingId)) {
      return {
        ok: false,
        status: 404,
        code: 'not_found',
        message: text(language, 'Запись не найдена', 'Booking not found'),
      };
    }
    const visit = await this.deps.visits?.()?.ofOwner(userId, bookingId);
    if (visit?.state === 'creating') {
      return {
        ok: false,
        status: 409,
        code: 'still_sending',
        message: text(
          language,
          'Altegio ещё отвечает на эту запись. Вернитесь к ней через несколько минут.',
          'Altegio is still answering about this booking. Come back to it in a few minutes.',
        ),
      };
    }
    const result = await bookings.decide(userId, solutionId, bookingId, approve, this.now(), (id) =>
      this.reminderRule(userId, id),
    );
    if (!result.ok) {
      if (result.code === 'not_found') {
        return {
          ok: false,
          status: 404,
          code: 'not_found',
          message: text(language, 'Запись не найдена', 'Booking not found'),
        };
      }
      return {
        ok: false,
        status: 409,
        code: 'not_pending',
        message: text(
          language,
          `Решение уже принято: ${statusName(result.booking, 'ru')}.`,
          `Already decided: ${statusName(result.booking, 'en')}.`,
        ),
      };
    }
    const decided = result.decided;
    const delivery = await this.finish(decided);
    return {
      ok: true,
      booking: decided.booking,
      outcome: decided.outcome,
      delivery,
      message: decisionMessage(decided, approve, delivery, language),
    };
  }

  /** Отметка «был / не был» (docs/CORE_V3.md, 5.2). `null` — такой прошедшей записи у владельца нет. */
  async markVisit(
    userId: string,
    solutionId: string | null,
    bookingId: string,
    outcome: VisitOutcome | null,
  ): Promise<Booking | null> {
    const bookings = this.deps.bookings();
    if (!bookings || !BOOKING_ID_PATTERN.test(bookingId)) return null;
    const marked = await bookings.markVisit(userId, solutionId, bookingId, outcome, this.now());
    if (marked && outcome === 'no_show') void this.deps.onMissed?.(marked);
    return marked;
  }

  /** Отмена владельцем: событие в Google — `cancelled`, клиенту — сообщение (6.1, пункт 5). */
  async cancel(
    userId: string,
    solutionId: string,
    bookingId: string,
    language: Language,
  ): Promise<OwnerResult<{ booking: Booking; delivery: CustomerDelivery; message?: string }>> {
    const bookings = this.deps.bookings();
    const booking = bookings ? await bookings.get(solutionId, bookingId) : null;
    if (!bookings || !booking || booking.userId !== userId) {
      return {
        ok: false,
        status: 404,
        code: 'not_found',
        message: text(language, 'Запись не найдена', 'Booking not found'),
      };
    }
    const visits = booking.external ? this.deps.visits?.() : null;
    const outside = visits ? await visits.cancelByOwner(booking) : null;
    if (outside && outside.status !== 'ok' && outside.status !== 'by_hand') {
      return outsideRefusal(outside, language);
    }
    const cancelled = outside?.status === 'ok' ? outside.booking : await bookings.cancel(booking);
    if (!cancelled) {
      return {
        ok: false,
        status: 409,
        code: 'not_cancellable',
        message: text(
          language,
          'Отменить можно только подтверждённую запись без ожидающих изменений. Если клиент просит отмену — подтвердите её.',
          'Only a confirmed booking without pending changes can be cancelled. If the customer asked to cancel, confirm that request.',
        ),
      };
    }
    this.sync.kick(cancelled);
    const solution = await this.ownBot(userId, solutionId);
    const settings = this.settingsFor(booking, solution);
    const delivery =
      solution && settings
        ? await this.tellCustomer(
            cancelled,
            ownerCancelText(cancelled, settings.timeZone, await this.languageOf(solution)),
          )
        : 'no_conversation';
    return {
      ok: true,
      booking: cancelled,
      delivery,
      ...(outside?.status === 'by_hand'
        ? {
            message: text(
              language,
              'Отменено в Ketner. В Altegio эту запись уберите сами: у Ketner нет к ней доступа.',
              'Cancelled in Ketner. Remove this booking in Altegio yourself: Ketner has no access to it.',
            ),
          }
        : {}),
    };
  }

  /**
   * Удаление владельцем (раздел 10). Пока по записи или её переносу ждёт решение — сначала решить
   * (клиент ждёт ответа); будущую подтверждённую — сначала отменить. Любой отказ — понятное
   * сообщение, не ошибка 500. `declinedReschedule` — всегда false: поле осталось для кабинета.
   */
  async remove(
    userId: string,
    solutionId: string,
    bookingId: string,
    language: Language,
  ): Promise<OwnerResult<{ declinedReschedule: boolean; message: string }>> {
    const bookings = this.deps.bookings();
    if (!bookings || !(await this.ownBot(userId, solutionId))) {
      return {
        ok: false,
        status: 404,
        code: 'not_found',
        message: text(language, 'Запись не найдена', 'Booking not found'),
      };
    }
    const result = await bookings.deleteByOwner(userId, solutionId, bookingId, this.now());
    if (result.ok) {
      return {
        ok: true,
        declinedReschedule: false,
        message: text(language, 'Запись удалена.', 'Booking deleted.'),
      };
    }
    switch (result.code) {
      case 'not_found':
        return {
          ok: false,
          status: 404,
          code: 'not_found',
          message: text(language, 'Запись не найдена', 'Booking not found'),
        };
      case 'decide_first':
        return {
          ok: false,
          status: 409,
          code: 'decide_first',
          message: text(
            language,
            'По этой записи клиент ждёт вашего решения. Сначала подтвердите или отклоните — клиенту придёт ответ, — затем удалите.',
            'The customer is waiting for your decision on this booking. Confirm or decline it first (the customer gets the answer), then delete it.',
          ),
        };
      case 'cancel_first':
        return {
          ok: false,
          status: 409,
          code: 'cancel_first',
          message: text(
            language,
            'Это предстоящая подтверждённая запись. Сначала отмените её — в календаре она тоже отменится, — затем удалите.',
            'This is an upcoming confirmed booking. Cancel it first (it is cancelled in the calendar too), then delete it.',
          ),
        };
      case 'calendar_pending':
        return {
          ok: false,
          status: 409,
          code: 'calendar_pending',
          message: text(
            language,
            'Отмена ещё записывается в Google Календарь. Попробуйте удалить через минуту.',
            'The cancellation is still being written to Google Calendar. Try again in a minute.',
          ),
        };
      case 'conflict':
        return {
          ok: false,
          status: 409,
          code: 'conflict',
          message: text(
            language,
            'Запись только что изменилась. Обновите страницу и попробуйте снова.',
            'The booking has just changed. Reload the page and try again.',
          ),
        };
    }
  }

  /**
   * Обход раз в минуту: истёкшие сроки решений (6.2), копия в Google, напоминания (8); раз в сутки —
   * срок хранения.
   */
  async sweep(): Promise<void> {
    const bookings = this.deps.bookings();
    if (bookings) {
      for (const decided of await bookings.expireDue(this.now(), 50)) {
        await this.finish(decided).catch((error: unknown) => {
          this.log(
            `[booking] итог по ${decided.booking.id} клиенту не отправлен: ${errorCode(error)}`,
          );
        });
      }
    }
    await this.settleVisits();
    await this.sync.sweep();
    await this.reminders.sweep();
    const now = this.now();
    if (now - this.lastPurge < 24 * HOUR) return;
    this.lastPurge = now;
    if (!bookings) return;
    const removed = await bookings.purgeOlderThan(now - BOOKING_RETENTION_DAYS * 24 * HOUR, 500);
    if (removed > 0) this.log(`[booking] срок хранения: удалено записей ${removed}`);
  }
}

/** Система бизнеса запись не отменила: что делать владельцу. */
function outsideRefusal(
  result: Exclude<VisitResult, { status: 'ok' }>,
  language: Language,
): { ok: false; status: number; code: string; message: string } {
  const refusal = (status: number, code: string, ru: string, en: string) => ({
    ok: false as const,
    status,
    code,
    message: text(language, ru, en),
  });
  if (result.status === 'unclear' || result.code === 'not_changeable') {
    return refusal(
      409,
      'still_sending',
      'Altegio ещё не ответил. Ketner проверит сам: посмотрите на запись через несколько минут.',
      'Altegio has not answered yet. Ketner will check it: look at the booking in a few minutes.',
    );
  }
  if (result.code === 'busy' || result.code === 'unavailable' || result.code === 'bad_response') {
    return refusal(
      502,
      'booking_system_unavailable',
      'Altegio не ответил, запись не отменена. Попробуйте через несколько минут.',
      'Altegio did not answer, the booking is not cancelled. Try again in a few minutes.',
    );
  }
  return refusal(
    409,
    'cancel_in_system',
    'Altegio не разрешил отменить отсюда. Отмените запись в журнале Altegio, затем нажмите «Отменить» здесь ещё раз — клиент получит сообщение.',
    'Altegio did not allow cancelling from here. Cancel the booking in Altegio, then press “Cancel” here again: the customer gets a message.',
  );
}

const BOOKING_ID_PATTERN = /^bk[0-9a-v]{24}$/;

/** Состояние записи словами (решение уже принято). */
function statusName(booking: Booking | undefined, language: 'ru' | 'en'): string {
  const names: Record<Booking['status'], [string, string]> = {
    awaiting_owner: ['ждёт решения', 'waiting for a decision'],
    confirmed: ['запись подтверждена', 'the booking is confirmed'],
    declined: ['отклонено', 'declined'],
    expired: ['не подтверждено вовремя', 'not confirmed in time'],
    cancelled: ['запись отменена', 'the booking is cancelled'],
    rescheduled: ['запись перенесена', 'the booking was moved'],
  };
  const pair = booking ? names[booking.status] : names.declined;
  return language === 'en' ? pair[1] : pair[0];
}

/** Ответ владельцу после решения: что сделано и дошло ли сообщение клиенту. */
function decisionMessage(
  decided: Decided,
  approve: boolean,
  delivery: CustomerDelivery,
  language: Language,
): string {
  const en = language === 'en';
  if (decided.outcome === 'expired') {
    return en
      ? 'The decision time has expired — the change was not applied.'
      : 'Срок истёк — изменение не применено.';
  }
  if (decided.previousGone) {
    return en
      ? 'The previous booking is already cancelled — the reschedule was not applied.'
      : 'Прежняя запись уже отменена — перенос не применён.';
  }
  const done = approve ? (en ? 'Confirmed.' : 'Подтверждено.') : en ? 'Declined.' : 'Отклонено.';
  const told: Record<string, [string, string]> = {
    sent: ['Клиенту отправлено сообщение.', 'The customer got a message.'],
    in_chat: [
      'Клиент увидит ответ в чате на сайте, когда откроет его.',
      'The customer will see the answer when they open the website chat.',
    ],
    outside_window: [
      'Сообщение в WhatsApp не отправлено: клиент не писал больше суток (правило WhatsApp). Ответ сохранён в диалоге.',
      'The WhatsApp message was not sent: the customer has not written for over 24 hours (WhatsApp rule). The answer is saved in the conversation.',
    ],
    owner_sends: [
      'Клиенту напишите сами: готовый текст — в боте Ketner.',
      'Message the customer yourself: the text is ready in the Ketner bot.',
    ],
    no_conversation: [
      'Диалог с клиентом удалён — сообщить ему некуда.',
      'The conversation was deleted — there is nowhere to tell the customer.',
    ],
  };
  const line = told[delivery] ?? [
    'Сообщение клиенту не доставлено — свяжитесь с ним сами.',
    'The message to the customer was not delivered — contact them yourself.',
  ];
  return `${done} ${en ? line[1] : line[0]}`;
}

function errorCode(error: unknown): string {
  if (error instanceof GoogleApiError || error instanceof DeploymentError) return error.code;
  return error instanceof Error ? error.name : 'error';
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Обход раз в минуту (тесты вызывают `sweep()` сами). */
export function startWorkerSweep(
  runtime: WorkerRuntime,
  active: () => boolean,
  intervalMs = 60_000,
): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    if (!active()) return;
    runtime.sweep().catch((error: unknown) => {
      console.error(
        '[booking] обход записей не выполнен:',
        error instanceof Error ? error.name : 'ошибка',
      );
    });
  }, intervalMs);
  sweepTimer.unref();
}
