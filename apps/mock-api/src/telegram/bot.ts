import { isAdminUser } from '../services/vip.js';
import { SPEECH_BYTES, SPEECH_SECONDS } from '../ai/speech.js';
import { STAFF_CHAT_BUTTON, type StaffCommands } from '../skills/staff-commands.js';
import { STAFF_START } from '../skills/staff.js';
import { PDF_BYTES } from '../skills/pdf-text.js';
import { COMMAND_PREFIX, type CommandReply, type OwnerCommands } from '../owner-commands/run.js';
import { productSwitch } from '../product-switches.js';
import { config } from '../config.js';
import { LEGACY_PLANS, PLANS } from '../routes/billing.js';
import type { InvoiceStore } from '../store/invoice-store.js';
import type { SubscriptionStore } from '../store/subscription-store.js';
import type { UserStore } from '../store/user-store.js';
import type { RefundDesk } from './support-bot.js';
import {
  invoiceStore as defaultInvoiceStore,
  subscriptionStore as defaultSubscriptionStore,
  userStore as defaultUserStore,
} from '../store/index.js';
import type { PlanId, PlanItem, Subscription, User } from '../types.js';
import { findCreditPack } from '../services/pricing.js';
import { toCredits } from '../services/credits.js';
import { TIERS } from '../services/tiers.js';
import {
  BillingError,
  paymentRef,
  REFUND_POLICY,
  type BillingService,
  type PaymentRecord,
  type TelegramPaymentsPort,
} from '../billing/billing-service.js';
import { billingService as defaultBillingService } from '../billing/index.js';
import {
  isTelegramAccountEmail,
  telegramAuthRequests,
  type TelegramAuthRequests,
} from './auth-requests.js';
import { telegramLinkCodes, type TelegramLinkCodes } from './link-codes.js';
import {
  botAllowedUpdates,
  isBusinessUpdate,
  TelegramBusinessObserver,
  telegramBusinessEnabled,
  type TelegramBusinessConnection,
  type TelegramBusinessUpdate,
} from './business-observer.js';
import { BUSINESS_AGENT_CALLBACK, type BusinessConnections } from './business-connections.js';
import type { BusinessFollowups } from './business-followups.js';
import type { BusinessReplies } from './business-replies.js';
import {
  FOLLOWUP_CALLBACK,
  FOLLOWUP_CALLBACK_DATA,
  followupAnswer,
  followupButtons,
  type FollowupAction,
  type FollowupNotice,
} from './followup-notice.js';

/** Ответ в боте и в окне оплаты: оплата звёздами закрыта (product-switches.ts). */
const STARS_CLOSED_TEXT =
  'Оплата звёздами Telegram больше не принимается. Возвраты по прежним платежам — в кабинете, раздел «Платежи».';

/** Тарифы, которые продаются за звёзды. */
export const STARS_PLANS = ['plus', 'pro', 'ultra'] as const satisfies readonly PlanId[];

/**
 * Пополнение баланса звёзд самого бота администратором (/topup). Ничего не продаётся: тариф и
 * кредиты не меняются, поэтому работает и при закрытой оплате звёздами (product-switches.ts).
 */
/**
 * Администратор в боте — как на сайте (middleware/auth.ts): флаг в базе или адрес из ADMIN_EMAILS.
 */
export function isBotAdmin<T extends Pick<User, 'isAdmin' | 'email'>>(
  user: T | null | undefined,
): user is T {
  return isAdminUser(user);
}
const ADMIN_ONLY_TEXT = 'Команда доступна только администраторам.';
const ADMIN_UNLINKED_TEXT =
  'Этот Telegram не привязан к аккаунту Ketner. Привяжите его в кабинете Ketner и повторите команду.';

export const TOPUP_DEFAULT_STARS = 950;
export const TOPUP_MAX_STARS = 10_000;
const TOPUP_PREFIX = 'topup|v1|';

export function encodeTopupPayload(stars: number, adminUserId: string): string {
  return `${TOPUP_PREFIX}${stars}|${adminUserId}`;
}

export function decodeTopupPayload(raw: string): { stars: number; adminUserId: string } | null {
  if (!raw.startsWith(TOPUP_PREFIX)) return null;
  const [stars, adminUserId, extra] = raw.slice(TOPUP_PREFIX.length).split('|');
  const amount = Number(stars);
  if (extra !== undefined || !adminUserId) return null;
  if (!Number.isInteger(amount) || amount < 1 || amount > TOPUP_MAX_STARS) return null;
  return { stars: amount, adminUserId };
}

/** «/topup», «/topup 950» → число звёзд или null, если число неверное. */
export function parseTopupAmount(arg: string): number | null {
  const raw = arg.trim();
  if (!raw) return TOPUP_DEFAULT_STARS;
  if (!/^\d{1,5}$/.test(raw)) return null;
  const amount = Number(raw);
  return amount >= 1 && amount <= TOPUP_MAX_STARS ? amount : null;
}

const PLAN_TITLES: Record<string, string> = {
  free: 'Free',
  plus: 'Plus',
  pro: 'Pro',
  ultra: 'Ultra',
};

export function planTitle(planId: string): string {
  return PLAN_TITLES[planId] ?? planId.toUpperCase();
}

/** Кредиты числом с пробелами между тысячами: «2 300». */
export function formatCredits(credits: number): string {
  return credits.toLocaleString('ru-RU').replace(/\u00a0/g, ' ');
}

/** За что платёж в сообщениях: пакет кредитов или (у прежних платежей) подписка. */
export function paymentTitle(payment: Pick<PaymentRecord, 'planId' | 'packId'>): string {
  const pack = payment.packId ? findCreditPack(payment.packId) : undefined;
  return pack ? `${formatCredits(pack.credits)} кредитов` : planTitle(payment.planId);
}

export function getPlanItem(planId: string): PlanItem | undefined {
  return PLANS.find((p) => p.id === planId) ?? LEGACY_PLANS.find((p) => p.id === planId);
}

/** Как называть аккаунт в сообщениях: почта или «аккаунт Telegram». */
export function accountLabel(user: Pick<User, 'email'> | null | undefined): string {
  if (!user) return 'аккаунт Ketner';
  return isTelegramAccountEmail(user.email) ? 'аккаунт Telegram' : user.email;
}

export interface TelegramBotDeps {
  subscriptionStore: SubscriptionStore;
  userStore: UserStore;
  invoiceStore: InvoiceStore;
  botToken?: string;
  botUsername?: string;
  linkCodes?: TelegramLinkCodes;
  authRequests?: TelegramAuthRequests;
  billingService?: BillingService;
  /** Адрес сайта: из него строится ссылка мини-приложения (`<сайт>/tg`). */
  webAppUrl?: string;
}

interface TelegramFrom {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

interface SuccessfulPayment {
  currency: string;
  total_amount: number;
  invoice_payload: string;
  telegram_payment_charge_id: string;
  provider_payment_charge_id?: string;
  subscription_expiration_date?: number;
  is_recurring?: boolean;
  is_first_recurring?: boolean;
}

/** Фото читаем не крупнее (docs/WORKFLOW.md, Э-1); Telegram сам держит копию поменьше. */
const PHOTO_SIDE = 1_024;
const PHOTO_BYTES = 3 * 1024 * 1024;
const sideOf = ({ width, height }: { width: number; height: number }) => Math.max(width, height);
function photoToRead(sizes: ReadonlyArray<{ file_id: string; width: number; height: number }>) {
  const bySide = [...sizes].sort((a, b) => sideOf(a) - sideOf(b));
  return (bySide.findLast((item) => sideOf(item) <= PHOTO_SIDE) ?? bySide[0]!).file_id;
}

export interface TelegramUpdate extends TelegramBusinessUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: TelegramFrom;
    chat: { id: number | string; type: string; first_name?: string; username?: string };
    text?: string;
    caption?: string;
    photo?: Array<{ file_id: string; file_size?: number; width: number; height: number }>;
    document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    voice?: { file_id: string; duration: number };
    video?: { file_id: string; duration: number };
    sticker?: { file_id: string };
    date: number;
    reply_to_message?: { message_id: number; from?: TelegramFrom; text?: string; caption?: string };
    /** Переслано: слова чужие, поручением не считаются. */
    forward_origin?: unknown;
    successful_payment?: SuccessfulPayment;
    refunded_payment?: {
      currency: string;
      total_amount: number;
      invoice_payload: string;
      telegram_payment_charge_id: string;
    };
  };
  callback_query?: {
    id: string;
    from: TelegramFrom;
    message?: { message_id: number; chat: { id: number | string }; text?: string };
    data?: string;
  };
  pre_checkout_query?: {
    id: string;
    from: TelegramFrom;
    currency: string;
    total_amount: number;
    invoice_payload: string;
  };
}

/** Данные, зашитые в счёт. Их задаёт только бот, поэтому им можно доверять при оплате. */
export interface StarsPayload {
  /** Тариф счёта (для пакета премиум-квоты не передаётся). */
  planId?: PlanId;
  /** Пакет кредитов вместо тарифа (services/pricing.ts → CREDIT_PACKS). */
  packId?: string;
  stars: number;
  invoiceId: string;
  userId: string;
  /** Счёт на подписку с автопродлением. */
  recurring?: boolean;
}

export function encodePayload(payload: StarsPayload): string {
  const item = payload.packId ? `pack:${payload.packId}` : payload.planId;
  const parts = ['v1', item, payload.stars, payload.invoiceId, payload.userId];
  if (payload.recurring) parts.push('r');
  return parts.join('|');
}

/** Ответ бота, когда на сайт пытаются войти Telegram'ом без привязанного аккаунта. */
const UNLINKED_LOGIN_TEXT =
  '🔐 <b>Этот Telegram не привязан к аккаунту Ketner</b>\n\nВойти им пока нельзя. Привяжите его один раз: откройте кабинет кнопкой ниже, введите почту своего аккаунта и код из письма. После этого вход на сайт через Telegram заработает в одно касание.\n\nЕщё нет аккаунта? Зарегистрируйтесь на ketner.org — по почте или через Google.';

export function decodePayload(raw: string): StarsPayload | null {
  const [version, planId, stars, invoiceId, userId, flag] = raw.split('|');
  const amount = Number(stars);
  if (
    version !== 'v1' ||
    !planId ||
    !invoiceId ||
    !userId ||
    !Number.isInteger(amount) ||
    amount <= 0
  )
    return null;
  if (planId.startsWith('pack:')) {
    const packId = planId.slice('pack:'.length);
    if (!findCreditPack(packId) || flag === 'r') return null;
    return { packId, stars: amount, invoiceId, userId };
  }
  if (!(STARS_PLANS as readonly string[]).includes(planId)) return null;
  return {
    planId: planId as PlanId,
    stars: amount,
    invoiceId,
    userId,
    ...(flag === 'r' ? { recurring: true } : {}),
  };
}

/** «Исправить» черновика: вопрос с `force_reply`; ответ владельца на него уходит клиенту. */
const DRAFT_EDIT_PROMPT_START = 'Напишите ответ клиенту';
const DRAFT_EDIT_PROMPT = `${DRAFT_EDIT_PROMPT_START} ответом на это сообщение (до 1000 символов). Он уйдёт клиенту вместо черновика.`;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

/** Короткая ссылка на платёж для кнопок (callback_data — не больше 64 байт). */

const DAY_MS = 24 * 3600 * 1000;
const REMINDER_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Бот Ketner AI (@Robo_kassa_bot). Всё управление — в мини-приложении («Кабинет»); бот отвечает
 * за вход и привязку подтверждением, оплату звёздами, автопродление, возвраты и уведомления.
 */

/** Заголовок уведомления администратору по теме обращения с сайта. */
const CONTACT_TOPIC_TITLES: Record<string, string> = {
  bug: '🐞 <b>Ошибка — сообщение с сайта</b>',
  idea: '💡 <b>Идея — сообщение с сайта</b>',
  payment: '💳 <b>Оплата — обращение с сайта</b>',
  other: '✉️ <b>Обращение с сайта</b>',
};

/** Решение владельца кнопкой: `message` — итог словами, дописывается в сообщение. */
export interface DecisionPort {
  decide(userId: string, id: string, approve: boolean): Promise<{ ok: boolean; message: string }>;
}

export class TelegramBotService implements TelegramPaymentsPort {
  private token: string;
  private username: string;
  private deps: TelegramBotDeps;
  private linkCodes: TelegramLinkCodes;
  private auth: TelegramAuthRequests;
  readonly billing: BillingService;
  private isPolling = false;
  private reminderTimer: NodeJS.Timeout | null = null;
  /** Отправленные напоминания: пользователь, дата окончания и вид напоминания. */
  private remindersSent = new Set<string>();
  /** Telegram Business, шаг 1a: только наблюдение (docs/PRODUCT_V2.md, 1.9). */
  readonly business: TelegramBusinessObserver;

  constructor(deps: TelegramBotDeps) {
    this.deps = deps;
    this.token = deps.botToken ?? config.telegramBotToken ?? '';
    this.username = (deps.botUsername || config.telegramBotUsername || 'Robo_kassa_bot').replace(
      /^@/,
      '',
    );
    this.linkCodes = deps.linkCodes ?? telegramLinkCodes;
    this.auth = deps.authRequests ?? telegramAuthRequests;
    this.billing = deps.billingService ?? defaultBillingService;
    this.billing.telegram = this;
    this.business = new TelegramBusinessObserver({
      send: (chatId, html, keyboard) =>
        this.sendMessage(
          chatId,
          html,
          keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {},
        ),
      connections: () => (telegramBusinessEnabled() ? this.businessConnections : null),
      messages: () => (telegramBusinessEnabled() ? this.businessReplies : null),
      // Ответ Telegram проверяется: не подключение (сбой, чужой формат) — как будто его нет.
      getConnection: async (id) => {
        const found = await this.callApi<TelegramBusinessConnection>('getBusinessConnection', {
          business_connection_id: id,
        });
        return found && typeof found === 'object' && typeof found.user?.id === 'number'
          ? found
          : null;
      },
      hasKetnerAccount: (telegramUserId) => Boolean(this.resolveUser(telegramUserId)),
      botUsername: () => this.username,
    });
  }

  get botUsername(): string {
    return this.username;
  }

  get isConfigured(): boolean {
    return Boolean(this.token && this.token.length > 10);
  }

  /** Токен нужен мини-приложению для проверки подписи initData. */
  get botToken(): string {
    return this.token;
  }

  get authRequests(): TelegramAuthRequests {
    return this.auth;
  }

  /**
   * Адрес сайта для кнопок. Telegram принимает только https, поэтому локальный адрес
   * разработки (WEB_APP_URL по умолчанию — localhost) заменяется на ketner.org.
   */
  get siteUrl(): string {
    const candidate = this.deps.webAppUrl || config.webAppUrl || '';
    return (candidate.startsWith('https://') ? candidate : 'https://ketner.org').replace(
      /\/+$/,
      '',
    );
  }

  get miniAppUrl(): string {
    return `${this.siteUrl}/tg`;
  }

  /** Аккаунт сайта, к которому привязан этот Telegram (в личном чате chat_id = id пользователя). */
  resolveUser(chatId: number | string): User | null {
    return this.deps.userStore.findByTelegramChatId(chatId);
  }

  // ───────────── запуск ─────────────

  async initRuntime(publicBaseUrl?: string): Promise<void> {
    if (!this.isConfigured) {
      console.log('🤖 [TelegramBot] Бот не сконфигурирован (нет токена), режим заглушки');
      return;
    }
    try {
      const me = await this.callApi<{ id: number; username: string }>('getMe', {});
      if (me?.username) {
        this.username = me.username;
        console.log(`🤖 [TelegramBot] Авторизован бот: @${this.username}`);
      }
      // Пакеты кредитов не продаются (задача 0b): ни баланса, ни покупки в описании бота.
      const packs = productSwitch('packs');
      await this.callApi('setMyCommands', {
        commands: [
          { command: 'start', description: 'Открыть кабинет Ketner' },
          { command: 'status', description: packs ? 'Мой баланс кредитов' : 'Мой аккаунт' },
          { command: 'paysupport', description: 'Помощь с оплатой и возвраты' },
          { command: 'terms', description: 'Условия оплаты и возврата' },
        ],
      });
      await this.callApi('setMyShortDescription', {
        short_description: packs
          ? 'Ketner AI: кредиты, оплата звёздами, возвраты и вход на сайт без пароля.'
          : 'Ketner AI: боты и агенты для бизнеса. Платежи, возвраты и вход на сайт без пароля.',
      });
      await this.callApi('setMyDescription', {
        description: packs
          ? 'Официальный бот Ketner AI.\n\nНажмите «Начать», затем «Открыть Ketner»: там баланс кредитов, покупка пакетов звёздами, история платежей и возвраты. Аккаунт создаётся или привязывается в одно касание.'
          : 'Официальный бот Ketner AI.\n\nНажмите «Начать», затем «Открыть Ketner»: там история платежей и возвраты. Тарифы на работающие решения — на ketner.org/pricing.',
      });
      await this.callApi('setChatMenuButton', {
        menu_button: { type: 'web_app', text: 'Кабинет', web_app: { url: this.miniAppUrl } },
      });

      const baseUrl =
        config.telegramWebhookUrl ||
        process.env.RENDER_EXTERNAL_URL ||
        publicBaseUrl ||
        config.betterAuthUrl;
      if (baseUrl && baseUrl.startsWith('https://')) {
        const webhookUrl = `${baseUrl.replace(/\/$/, '')}/api/telegram/webhook`;
        await this.callApi('setWebhook', {
          url: webhookUrl,
          secret_token: config.telegramWebhookSecret,
          allowed_updates: botAllowedUpdates(telegramBusinessEnabled()),
          drop_pending_updates: false,
        });
        console.log(`✅ [TelegramBot] Webhook зарегистрирован на: ${webhookUrl}`);
      } else {
        console.log('⚡ [TelegramBot] Локальное окружение: long-polling');
        await this.callApi('deleteWebhook', { drop_pending_updates: false });
        this.startPolling();
      }
      this.startReminders();
      void this.stopLegacyAutoRenewals();
    } catch (error) {
      console.error('⚠️ [TelegramBot] Ошибка инициализации бота:', error);
    }
  }

  /**
   * Подписки сняты с продажи: автопродление звёздами у прежних подписчиков отключается (оплаченный
   * срок доживает). Если Telegram не принял часть подписок, это повторится при следующем запуске.
   */
  async stopLegacyAutoRenewals(): Promise<void> {
    try {
      const { canceled, failed } = await this.billing.cancelAllStarsAutoRenew();
      if (canceled > 0 || failed > 0) {
        console.log(
          `🔕 [TelegramBot] Автопродление звёздами отключено: ${canceled}, не получилось: ${failed}`,
        );
      }
    } catch (error) {
      console.error('⚠️ [TelegramBot] Не удалось отключить автопродление:', error);
    }
  }

  startPolling(): void {
    if (this.isPolling) return;
    this.isPolling = true;
    void (async () => {
      let offset = 0;
      while (this.isPolling) {
        try {
          const updates = await this.callApi<TelegramUpdate[]>('getUpdates', {
            offset,
            timeout: 20,
            allowed_updates: botAllowedUpdates(telegramBusinessEnabled()),
          });
          // Ошибка API (например, неверный токен) — пауза, а не частые повторы.
          if (!updates) await new Promise((resolve) => setTimeout(resolve, 5000));
          for (const update of updates ?? []) {
            offset = update.update_id + 1;
            await this.processUpdate(update);
          }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
      }
    })();
  }

  stopPolling(): void {
    this.isPolling = false;
  }

  startReminders(): void {
    if (this.reminderTimer) return;
    this.reminderTimer = setInterval(
      () =>
        void this.sendRenewalReminders().catch((error: unknown) => {
          console.error('[TelegramBot] напоминания о подписке не разосланы', error);
        }),
      REMINDER_INTERVAL_MS,
    );
    this.reminderTimer.unref?.();
  }

  stopReminders(): void {
    if (this.reminderTimer) clearInterval(this.reminderTimer);
    this.reminderTimer = null;
  }

  async callApi<T = unknown>(
    method: string,
    body: Record<string, unknown> | FormData,
  ): Promise<T | null> {
    const form = body instanceof FormData;
    if (!this.isConfigured) {
      console.log(`[TelegramBot:mock] ${method}:`, form ? 'файл' : JSON.stringify(body));
      return { ok: true, result: {} } as unknown as T;
    }
    try {
      const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        // Границу формы fetch пишет сам.
        ...(form
          ? { body }
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(form ? 30_000 : 15_000),
      });
      const data = (await response.json()) as { ok: boolean; result?: T; description?: string };
      if (!data.ok) {
        console.error(`[TelegramBot] Error in ${method}:`, data.description);
        return null;
      }
      return data.result as T;
    } catch (error) {
      console.error(`[TelegramBot] Network error in ${method}:`, error);
      return null;
    }
  }

  async sendMessage(
    chatId: number | string,
    text: string,
    extra: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.callApi('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...extra,
    });
  }

  async answerCallbackQuery(
    callbackQueryId: string,
    text?: string,
    showAlert = false,
  ): Promise<unknown> {
    return this.callApi('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text,
      show_alert: showAlert,
    });
  }

  private async editMessage(
    chatId: number | string,
    messageId: number,
    text: string,
    keyboard?: unknown[][],
  ): Promise<void> {
    await this.callApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  }

  // ───────────── TelegramPaymentsPort ─────────────

  async refundStars(telegramUserId: number, chargeId: string): Promise<boolean> {
    const result = await this.callApi<boolean>('refundStarPayment', {
      user_id: telegramUserId,
      telegram_payment_charge_id: chargeId,
    });
    return result === true;
  }

  async setStarsSubscriptionCanceled(
    telegramUserId: number,
    chargeId: string,
    canceled: boolean,
  ): Promise<boolean> {
    const result = await this.callApi<boolean>('editUserStarSubscription', {
      user_id: telegramUserId,
      telegram_payment_charge_id: chargeId,
      is_canceled: canceled,
    });
    return result === true;
  }

  async notifyUser(
    userId: string,
    text: string,
    kind: 'receipt' | 'refund' | 'reminder' | 'system',
  ): Promise<void> {
    const user = this.deps.userStore.findById(userId);
    if (!user?.telegramChatId) return;
    const prefs = this.billing.prefsOf(userId);
    if ((kind === 'receipt' && !prefs.receipts) || (kind === 'reminder' && !prefs.reminders))
      return;
    await this.sendMessage(user.telegramChatId, text, {
      reply_markup: { inline_keyboard: [[this.openAppButton()]] },
    });
  }

  /** Можно ли написать владельцу аккаунта: бот настроен и Telegram привязан. */
  canNotifyUser(userId: string): boolean {
    return this.isConfigured && Boolean(this.deps.userStore.findById(userId)?.telegramChatId);
  }

  /**
   * Служебное сообщение владельцу (предупреждение об объёме тарифа). В отличие от notifyUser — без
   * настроек квитанций и напоминаний, а сбой — исключение: вызывающий повторит позже.
   */
  async notifyOwner(userId: string, text: string): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('Telegram не привязан');
    const sent = await this.sendMessage(chatId, text, {
      reply_markup: { inline_keyboard: [[this.openAppButton()]] },
    });
    if (sent === null) throw new Error('Telegram не принял сообщение');
  }

  /** Утренняя сводка по почте (mail/digest.ts): `html` уже экранирован, кнопка — «Входящие» Mini App. */
  async notifyMailDigest(userId: string, html: string): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('Telegram не привязан');
    const button = this.inboxButton();
    const sent = await this.sendMessage(chatId, html, {
      ...(button ? { reply_markup: { inline_keyboard: [[button]] } } : {}),
    });
    if (sent === null) throw new Error('Telegram не принял сообщение');
  }

  /**
   * Решение по записи агента-работника (docs/AGENT_WORKER_V1.md, 6.1): кнопки «Подтвердить» и
   * «Отклонить». В `callback_data` — только id записи (`bk:y:<id>`, 31 байт); кто нажал, проверяет
   * `handleOwnerDecision` (владелец этой записи), срок — сама запись (`decision_until`).
   */
  async notifyOwnerDecision(userId: string, text: string, bookingId: string): Promise<void> {
    await this.askOwner(userId, text, 'bk', bookingId);
  }

  /** Готовый ответ клиенту: кнопки открывают чат с ним. `html` уже экранирован. */
  async notifyWithLinks(
    userId: string,
    html: string,
    buttons: ReadonlyArray<{ text: string; url: string }>,
  ): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('Telegram не привязан');
    const sent = await this.sendMessage(chatId, html, {
      ...(buttons.length > 0 ? { reply_markup: { inline_keyboard: [buttons] } } : {}),
    });
    if (sent === null) throw new Error('Telegram не принял сообщение');
  }

  /** «Запомнить?» (docs/CORE_V3.md, раздел 4): `bf:y:<id>`, 31 байт. `html` уже экранирован. */
  async notifyFactProposal(
    userId: string,
    html: string,
    factId: string,
    { remember, link }: { remember: boolean; link: { text: string; url: string } },
  ): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('Telegram не привязан');
    const no = { text: 'Нет', callback_data: `bf:n:${factId}` };
    // Кнопка-ссылка только на https: localhost Telegram не принимает.
    const open = /^https:\/\//.test(link.url) ? [link] : [];
    const rows = remember
      ? [[{ text: '✅ Запомнить', callback_data: `bf:y:${factId}` }, no], open]
      : [open, [no]];
    const sent = await this.sendMessage(chatId, html, {
      reply_markup: { inline_keyboard: rows.filter((row) => row.length > 0) },
    });
    if (sent === null) throw new Error('Telegram не принял сообщение');
  }

  /** Действие сценария ждёт согласия (docs/CORE_V3.md, 2.5): `ac:y:<id>`. `html` уже экранирован. */
  async notifyScenarioDecision(userId: string, html: string, actionId: string): Promise<void> {
    await this.askOwner(userId, html, 'ac', actionId);
  }

  private async askOwner(
    userId: string,
    text: string,
    prefix: 'bk' | 'ac',
    id: string,
  ): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('Telegram не привязан');
    const sent = await this.sendMessage(chatId, text, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Подтвердить', callback_data: `${prefix}:y:${id}` },
            { text: '✖️ Отклонить', callback_data: `${prefix}:n:${id}` },
          ],
          [this.openAppButton()],
        ],
      },
    });
    if (sent === null) throw new Error('Telegram не принял сообщение');
  }

  /**
   * «Черновик» (docs/DRAFT_MODE.md, раздел 5): черновик ответа агента с кнопками «Отправить» и
   * «Исправить» (`dr:s:<id>`, `dr:e:<id>` — 31 байт), ссылкой на разговор и кнопкой «Все входящие»
   * — вкладка Mini App (docs/PRODUCT_V2.md, 3.3; в собственном чате бота `web_app` разрешён). `html`
   * уже экранирован (builder/draft-mode.ts). Возвращает сообщение — снять кнопки после решения или срока.
   */
  async notifyDraft(
    userId: string,
    html: string,
    draftId: string,
    link: string,
  ): Promise<{ chatId: number; messageId: number } | null> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) return null;
    const sent = await this.sendMessage(chatId, html, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Отправить', callback_data: `dr:s:${draftId}` },
            { text: '✏️ Исправить', callback_data: `dr:e:${draftId}` },
          ],
          ...this.linkRow(link, this.inboxButton()),
        ],
      },
    });
    const messageId = (sent as { message_id?: unknown } | null)?.message_id;
    return typeof messageId === 'number' ? { chatId: Number(chatId), messageId } : null;
  }

  /**
   * «Ответить самому» (docs/OWNER_TAKEOVER.md, раздел 13): клиент написал в разговор, который ведёт
   * владелец. `html` уже экранирован (builder/owner-takeover.ts). Кнопки без id: разговор — по ссылке
   * в тексте самого сообщения (`tk:r` — ответить, `tk:b` — вернуть агенту); ответ на это сообщение
   * тоже уходит клиенту.
   */
  async notifyTakeover(userId: string, html: string, link: string): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('Telegram не привязан');
    const sent = await this.sendMessage(chatId, html, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✍️ Ответить клиенту', callback_data: 'tk:r' },
            { text: '↩️ Вернуть агенту', callback_data: 'tk:b' },
          ],
          ...this.linkRow(link),
        ],
      },
    });
    if (sent === null) throw new Error('Telegram не принял сообщение');
  }

  /** Итог решения по черновику в том же сообщении: кнопки решения сняты, ссылка остаётся. */
  async closeDraft(chatId: number, messageId: number, html: string, link: string): Promise<void> {
    await this.editMessage(chatId, messageId, html, this.linkRow(link));
  }

  /**
   * «Открыть в Ketner»: кнопка-ссылка только на https (Telegram не принимает localhost); `extra` —
   * ещё кнопки в той же строке.
   */
  private linkRow(link: string, ...extra: Array<Record<string, unknown> | null>): unknown[][] {
    const row = [
      ...(/^https:\/\//.test(link) ? [{ text: 'Открыть в Ketner', url: link }] : []),
      ...extra.filter((button) => button !== null),
    ];
    return row.length > 0 ? [row] : [];
  }

  /** «Все входящие» — вкладка Mini App; Telegram открывает `web_app` только по https. */
  private inboxButton(): Record<string, unknown> | null {
    return /^https:\/\//.test(this.miniAppUrl)
      ? this.openAppButton('📥 Все входящие', 'inbox')
      : null;
  }

  /** Решения по черновикам (кнопки `dr:`, ответ на «Исправить»): подключает routes/index.ts. */
  private draftDecisions: {
    send(userId: string, draftId: string): Promise<{ ok: boolean; message: string }>;
    /** Можно ли ещё исправить (ждёт, срок не вышел). */
    editable(userId: string, draftId: string): Promise<{ ok: boolean; message: string }>;
    rememberPrompt(userId: string, draftId: string, promptMessageId: number): Promise<boolean>;
    /** Ответ на вопрос «Исправить»; `null` — это не он. */
    edit(
      userId: string,
      chatId: number,
      promptMessageId: number,
      text: string,
    ): Promise<{ ok: boolean; message: string } | null>;
    /** Владелец нажал «Исправить», черновик ещё ждёт (подсказка, если написал не ответом). */
    awaitingEdit(userId: string): Promise<boolean>;
  } | null = null;

  attachDraftDecisions(port: NonNullable<TelegramBotService['draftDecisions']>): void {
    this.draftDecisions = port;
  }

  /** Подключения Telegram Business в базе (шаг 1c-1): подключает routes/index.ts. */
  private businessConnections: BusinessConnections | null = null;

  attachBusinessConnections(service: BusinessConnections | null): void {
    this.businessConnections = service;
  }

  /** Ответы в личных чатах владельца (шаг 1c-2a): подключает routes/index.ts. */
  private businessReplies: BusinessReplies | null = null;

  attachBusinessReplies(service: BusinessReplies | null): void {
    this.businessReplies = service;
  }

  /** Сообщение клиенту от имени владельца (Telegram Business), простой текст. */
  async sendBusinessMessage(connectionId: string, chatId: number, text: string): Promise<boolean> {
    const sent = await this.callApi('sendMessage', {
      business_connection_id: connectionId,
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
    });
    return sent !== null;
  }

  /**
   * Ответ клиенту из Telegram (кнопки `tk:`, ответ на уведомление или на вопрос «Ответить
   * клиенту»): подключает routes/index.ts. `botText` — текст сообщения бота; `null` — не про это.
   */
  private takeoverReplies: {
    prompt(
      userId: string,
      botText: string | undefined,
    ): Promise<{ ok: true; html: string } | { ok: false; message: string } | null>;
    reply(
      userId: string,
      botText: string | undefined,
      content: string | undefined,
      key: { chatId: number | string; messageId: number },
    ): Promise<{ ok: boolean; message: string } | null>;
    release(
      userId: string,
      botText: string | undefined,
    ): Promise<{ ok: boolean; message: string } | null>;
  } | null = null;

  attachTakeoverReplies(port: NonNullable<TelegramBotService['takeoverReplies']>): void {
    this.takeoverReplies = port;
  }

  /** Напоминания замолчавшему клиенту (кнопки `fu:`): подключает routes/index.ts. */
  private followups: Pick<BusinessFollowups, 'send' | 'ownerSent' | 'dismiss'> | null = null;

  attachFollowups(service: NonNullable<TelegramBotService['followups']>): void {
    this.followups = service;
  }

  /**
   * Готовое напоминание — владельцу с кнопками решения (telegram/followup-notice.ts; `html` уже
   * экранирован). Не ушло — исключение.
   */
  async notifyFollowup(userId: string, notice: FollowupNotice, link: string): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('Telegram не привязан');
    const sent = await this.sendMessage(chatId, notice.html, {
      reply_markup: {
        inline_keyboard: [followupButtons(notice.id, notice.delivery), ...this.linkRow(link)],
      },
    });
    if (sent === null) throw new Error('Telegram не принял сообщение');
  }

  /**
   * Готовый текст клиенту из личного чата, который отправляет сам владелец (`html` уже экранирован,
   * builder/worker/notices.ts). Не ушло — исключение.
   */
  async notifyOwnerSends(userId: string, html: string, link: string): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('Telegram не привязан');
    const sent = await this.sendMessage(chatId, html, {
      reply_markup: { inline_keyboard: this.linkRow(link) },
    });
    if (sent === null) throw new Error('Telegram не принял сообщение');
  }

  /** Решения по записям агента-работника (кнопки `bk:`): подключает routes/index.ts. */
  private bookingDecisions: DecisionPort | null = null;
  /** Решения по действиям сценариев (кнопки `ac:`). */
  private scenarioDecisions: DecisionPort | null = null;

  /** «Запомнить» и «Нет» (кнопки `bf:`). */
  private factDecisions: DecisionPort | null = null;

  attachFactDecisions(port: DecisionPort): void {
    this.factDecisions = port;
  }

  /** Поручения владельца текстом и их кнопки `cm:` (owner-commands/run.ts). */
  private ownerCommands:
    | (Pick<OwnerCommands, 'text' | 'button'> &
        Partial<
          Pick<OwnerCommands, 'asked' | 'answered' | 'papersOpen' | 'paper' | 'voiceOpen' | 'voice'>
        >)
    | null = null;

  /** Сотрудники бизнеса (skills/staff-commands.ts): аккаунта у них нет, решает номер чата. */
  private staffChats: Pick<StaffCommands, 'join' | 'message' | 'answer'> | null = null;

  attachStaff(port: NonNullable<TelegramBotService['staffChats']>): void {
    this.staffChats = port;
  }

  /** Сотруднику; `false` — не дошло: бот остановлен или чата больше нет. */
  async sendToStaff(chatId: string, reply: CommandReply): Promise<boolean> {
    return (await this.sendCommandReply(chatId, reply)) !== null;
  }

  attachOwnerCommands(port: NonNullable<TelegramBotService['ownerCommands']>): void {
    this.ownerCommands = port;
  }

  /** Вопрос владельцу с кнопками поручений. Сбой — исключение: вызывающий повторит позже. */
  async sendOwnerQuestion(userId: string, reply: CommandReply): Promise<void> {
    const chatId = this.deps.userStore.findById(userId)?.telegramChatId;
    if (!chatId) throw new Error('telegram is not linked');
    if (!(await this.sendCommandReply(chatId, reply))) {
      throw new Error('telegram did not accept the message');
    }
  }

  attachScenarioDecisions(port: DecisionPort): void {
    this.scenarioDecisions = port;
  }

  attachBookingDecisions(port: DecisionPort): void {
    this.bookingDecisions = port;
  }

  async notifyAdminsAboutContact(message: {
    topic?: string;
    name: string;
    email: string;
    message: string;
  }): Promise<void> {
    const admins = this.deps.userStore
      .list()
      .filter((candidate) => candidate.isAdmin && candidate.telegramChatId);
    const text = [
      `${CONTACT_TOPIC_TITLES[message.topic ?? 'other'] ?? CONTACT_TOPIC_TITLES.other}`,
      '',
      `От: ${escapeHtml(message.name)} · ${escapeHtml(message.email)}`,
      '',
      escapeHtml(message.message),
      '',
      'Ответьте клиенту на почту.',
    ].join('\n');
    if (await this.adminInbox?.notifyAdmins(text)) return;
    for (const admin of admins) await this.sendMessage(admin.telegramChatId!, text);
  }

  /**
   * Служебный сигнал администраторам (бюджет бесплатного создания и подобное): в бот поддержки,
   * без него — в Telegram администраторам, привязавшим аккаунт.
   */
  async notifyAdminsText(text: string): Promise<void> {
    if (await this.adminInbox?.notifyAdmins(text)) return;
    const admins = this.deps.userStore
      .list()
      .filter((candidate) => candidate.isAdmin && candidate.telegramChatId);
    for (const admin of admins) await this.sendMessage(admin.telegramChatId!, text);
  }

  /** Чат администратора в боте поддержки: туда идут заявки на возврат, оттуда — ответы. */
  private adminInbox: {
    postRefundNotice(ref: string, text: string, actionable: boolean): Promise<boolean>;
    notifyAdmins(text: string): Promise<boolean>;
  } | null = null;

  /** Новая оплата — администратору в бот поддержки. */
  async notifyAdminsAboutPayment(payment: PaymentRecord, user: User | null): Promise<void> {
    if (!this.adminInbox) return;
    const amount = payment.currency === 'XTR' ? `${payment.amount} ⭐` : `$${payment.amount}`;
    const head =
      payment.recurring && payment.before.plan === payment.planId
        ? '🔄 <b>Автопродление оплачено</b>'
        : '💰 <b>Новая оплата</b>';
    const until = payment.packId ? null : payment.after.renewsAt;
    await this.adminInbox.notifyAdmins(
      [
        head,
        '',
        ...this.refundCard(payment, user),
        until ? `Тариф до: ${formatDate(until)}` : '',
        payment.bonusDays > 0 ? `Пересчёт прежнего тарифа: +${payment.bonusDays} дн.` : '',
      ]
        .filter(Boolean)
        .join('\n')
        .replace(
          `Платёж: ${paymentTitle(payment)} · ${amount}`,
          `Платёж: <b>${paymentTitle(payment)} · ${amount}</b>`,
        ),
    );
  }

  attachAdminInbox(inbox: NonNullable<TelegramBotService['adminInbox']>): void {
    this.adminInbox = inbox;
  }

  private refundCard(payment: PaymentRecord, user: User | null): string[] {
    const amount = payment.currency === 'XTR' ? `${payment.amount} ⭐` : `$${payment.amount}`;
    const customer = user
      ? `${user.name} · ${accountLabel(user)}${user.telegramUsername ? ` · @${user.telegramUsername}` : ''}`
      : payment.userId;
    return [
      `Клиент: ${escapeHtml(customer)}`,
      `Платёж: ${paymentTitle(payment)} · ${amount} · ${payment.method === 'stars' ? 'звёзды' : 'криптовалюта'}`,
      `Оплачен: ${formatDate(payment.paidAt)}`,
    ];
  }

  /**
   * Заявка на возврат (или сообщение об автоматическом возврате) администраторам: в бот поддержки,
   * как обращения. Если чат поддержки недоступен — администраторам в этот бот, как раньше.
   */
  async notifyAdminsAboutRefund(payment: PaymentRecord, user: User | null): Promise<void> {
    const ref = paymentRef(payment.id);
    const actionable = payment.status === 'refund_requested';
    const head = actionable
      ? `↩️ <b>Заявка на возврат</b> · <code>R-${ref}</code>`
      : `↩️ <b>Возврат оформлен автоматически</b> · <code>R-${ref}</code>`;
    const text = [
      head,
      '',
      ...this.refundCard(payment, user),
      payment.refund?.reason ? `Причина: ${escapeHtml(payment.refund.reason)}` : '',
      payment.refund?.comment ? `Комментарий: ${escapeHtml(payment.refund.comment)}` : '',
      actionable
        ? `Запросов к моделям после оплаты: ${this.billing.requestsSince(payment.userId, payment.paidAt)}`
        : 'Звёзды вернулись клиенту, срок тарифа откатан. Решение не нужно.',
      actionable && payment.method === 'crypto'
        ? '\nКриптовалюту возвращаете вручную на кошелёк клиента.'
        : '',
      '',
      '✍️ <i>Ответьте на это сообщение (Reply) — ответ придёт клиенту в бот оплаты и в кабинет.</i>',
    ]
      .filter((line, index, lines) => line !== '' || (index > 0 && lines[index - 1] !== ''))
      .join('\n');
    if (await this.adminInbox?.postRefundNotice(ref, text, actionable)) return;
    if (!actionable) return;

    const admins = this.deps.userStore
      .list()
      .filter((candidate) => candidate.isAdmin && candidate.telegramChatId);
    for (const admin of admins) {
      await this.sendMessage(admin.telegramChatId!, text.split('\n\n✍️')[0]!, {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: payment.method === 'stars' ? '✅ Вернуть звёзды' : '✅ Одобрить',
                callback_data: `rf:y:${ref}`,
              },
              { text: '✖️ Отказать', callback_data: `rf:n:${ref}` },
            ],
            [
              {
                text: '📱 Все заявки в кабинете',
                web_app: { url: `${this.miniAppUrl}?tab=admin` },
              },
            ],
          ],
        },
      });
    }
  }

  /** Клиент написал по заявке из кабинета — пересылаем в чат поддержки. */
  async notifyAdminsAboutRefundMessage(
    payment: PaymentRecord,
    user: User | null,
    message: string,
  ): Promise<void> {
    const ref = paymentRef(payment.id);
    const text = [
      `💬 <b>Клиент пишет по заявке на возврат</b> · <code>R-${ref}</code>`,
      '',
      ...this.refundCard(payment, user),
      '',
      `«${escapeHtml(message)}»`,
      '',
      '✍️ <i>Ответьте на это сообщение (Reply), чтобы написать клиенту.</i>',
    ].join('\n');
    if (await this.adminInbox?.postRefundNotice(ref, text, false)) return;
    const admins = this.deps.userStore
      .list()
      .filter((candidate) => candidate.isAdmin && candidate.telegramChatId);
    for (const admin of admins) {
      await this.sendMessage(admin.telegramChatId!, text.split('\n\n✍️')[0]!, {
        reply_markup: {
          inline_keyboard: [[this.openAppButton('📱 Заявки в кабинете', 'admin')]],
        },
      });
    }
  }

  /** Заявки на возврат для бота поддержки: решения кнопками и ответы клиенту. */
  refundDesk(): RefundDesk {
    const amountOf = (payment: PaymentRecord) =>
      payment.currency === 'XTR' ? `${payment.amount} ⭐` : `$${payment.amount}`;
    return {
      decide: async (ref, approve) => {
        const payment = this.billing.findRefundByRef(ref);
        if (!payment || payment.status !== 'refund_requested') {
          throw new Error('Заявка уже обработана');
        }
        try {
          await this.billing.decideRefund(payment.id, approve);
        } catch (error) {
          throw new Error(error instanceof BillingError ? error.message : 'Не получилось', {
            cause: error,
          });
        }
        return `${approve ? '✅ Возврат оформлен' : '✖️ В возврате отказано'}: ${paymentTitle(payment)} · ${amountOf(payment)}`;
      },
      reply: async (ref, text) => {
        const payment = this.billing.findRefundByRef(ref);
        if (!payment) throw new Error('Заявка не найдена');
        try {
          this.billing.addRefundMessage(payment.id, 'admin', text);
        } catch (error) {
          throw new Error(error instanceof BillingError ? error.message : 'Не получилось', {
            cause: error,
          });
        }
        const user = this.deps.userStore.findById(payment.userId);
        if (user?.telegramChatId) {
          await this.sendMessage(
            user.telegramChatId,
            [
              `💬 <b>Поддержка ответила по заявке на возврат</b> за ${paymentTitle(payment)} · ${amountOf(payment)}`,
              '',
              escapeHtml(text),
            ].join('\n'),
            {
              reply_markup: {
                inline_keyboard: [[this.openAppButton('📄 Открыть заявку', 'payments')]],
              },
            },
          );
        }
        if (!user) return payment.userId;
        return user.telegramUsername ? `@${user.telegramUsername}` : accountLabel(user);
      },
      pendingSummary: () => {
        const pending = this.billing.pendingRefunds();
        if (pending.length === 0) return '✅ Открытых заявок на возврат нет.';
        const lines = pending.map((payment) => {
          const user = this.deps.userStore.findById(payment.userId);
          const who = user
            ? user.telegramUsername
              ? `@${user.telegramUsername}`
              : accountLabel(user)
            : payment.userId;
          return `🔹 <code>R-${paymentRef(payment.id)}</code> · ${escapeHtml(who)} · ${paymentTitle(payment)} · ${amountOf(payment)} · с ${formatDate(payment.refund?.requestedAt)}`;
        });
        return [`↩️ <b>Заявки на возврат (${pending.length}):</b>`, '', ...lines].join('\n');
      },
    };
  }

  /** Проверка перед списанием: счёт наш, сумма и валюта совпадают, аккаунт существует. */
  validatePayment(
    currency: string,
    totalAmount: number,
    rawPayload: string,
  ): { ok: true; payload: StarsPayload } | { ok: false; reason: string } {
    const payload = decodePayload(rawPayload);
    if (!payload) return { ok: false, reason: 'unknown_invoice' };
    if (currency !== 'XTR') return { ok: false, reason: 'invalid_currency' };
    if (totalAmount !== payload.stars) return { ok: false, reason: 'amount_mismatch' };
    if (!this.deps.userStore.findById(payload.userId)) return { ok: false, reason: 'unknown_user' };
    const invoice = this.deps.invoiceStore.getTelegramStarsInvoice(payload.invoiceId);
    const sameItem = payload.packId
      ? invoice?.packId === payload.packId
      : invoice?.planId === payload.planId && !invoice?.packId;
    if (invoice && (invoice.userId !== payload.userId || !sameItem)) {
      return { ok: false, reason: 'invoice_mismatch' };
    }
    if (invoice?.status === 'paid' && !payload.recurring)
      return { ok: false, reason: 'already_paid' };
    return { ok: true, payload };
  }

  /** Оплата звёздами (первая, разовая или очередное автопродление). Повтор того же платежа — без изменений. */
  async handleStarsPayment(
    chatId: number | string,
    from: TelegramFrom | undefined,
    pay: SuccessfulPayment,
    now = Date.now(),
  ): Promise<{ status: 'activated' | 'duplicate' | 'rejected'; subscription?: Subscription }> {
    const payload = decodePayload(pay.invoice_payload);
    if (
      !payload ||
      pay.currency !== 'XTR' ||
      pay.total_amount !== payload.stars ||
      !this.deps.userStore.findById(payload.userId)
    ) {
      console.warn(`[TelegramBot] Платёж ${pay.telegram_payment_charge_id} не распознан`);
      await this.sendMessage(
        chatId,
        `⚠️ Платёж получен, но тариф не включился автоматически. Напишите в поддержку @ketner_support_bot и укажите номер: <code>${escapeHtml(pay.telegram_payment_charge_id)}</code> — вернём звёзды или включим тариф вручную.`,
      );
      return { status: 'rejected' };
    }
    const telegramUserId = from?.id ?? Number(chatId);
    if (payload.packId) {
      return this.handlePackPayment(chatId, telegramUserId, payload.packId, payload, pay, now);
    }
    if (!payload.planId) return { status: 'rejected' };
    const planId = payload.planId;
    const recurring = Boolean(pay.is_recurring || payload.recurring);
    const renewal = Boolean(pay.is_recurring && !pay.is_first_recurring);
    const result = this.billing.grant(
      payload.userId,
      planId,
      {
        id: `stars:${pay.telegram_payment_charge_id}`,
        method: 'stars',
        amount: pay.total_amount,
        currency: 'XTR',
        invoiceId: payload.invoiceId,
        chargeId: pay.telegram_payment_charge_id,
        telegramUserId,
        recurring,
      },
      now,
    );
    if (result.duplicate) return { status: 'duplicate' };
    this.deps.invoiceStore.markTelegramStarsPaid(payload.invoiceId, pay.telegram_payment_charge_id);

    const nextChargeAt = pay.subscription_expiration_date
      ? new Date(pay.subscription_expiration_date * 1000).toISOString()
      : result.subscription.renewsAt;
    if (recurring && !renewal) {
      await this.billing.startStarsSubscription(
        {
          userId: payload.userId,
          planId: planId,
          telegramUserId,
          chargeId: pay.telegram_payment_charge_id,
          invoiceId: payload.invoiceId,
          stars: pay.total_amount,
          nextChargeAt,
        },
        now,
      );
    } else if (renewal) {
      this.billing.renewStarsSubscription(payload.userId, nextChargeAt);
    }

    // Платил из незнакомого Telegram за аккаунт без Telegram — привязываем, чтобы приходили чеки.
    const account = result.user;
    if (account && !account.telegramChatId && !this.resolveUser(chatId)) {
      this.linkTelegram(account.id, chatId, from?.username);
    }

    const until = formatDate(result.subscription.renewsAt);
    const lines = renewal
      ? [
          `🔄 <b>Автопродление прошло</b>`,
          '',
          `Списано ${pay.total_amount} ⭐. Тариф <b>${planTitle(planId)}</b> действует до <b>${until}</b>.`,
        ]
      : [
          '🎉 <b>Оплата прошла!</b>',
          '',
          `Тариф <b>${planTitle(planId)}</b> действует до <b>${until}</b>.`,
          result.payment.bonusDays > 0
            ? `За неиспользованные дни прежнего тарифа добавили ${result.payment.bonusDays} дн.`
            : '',
          recurring
            ? 'Автопродление включено: через 30 дней спишем столько же звёзд. Отключить можно в кабинете.'
            : '',
        ];
    const payerIsAccountOwner = String(account?.telegramChatId ?? '') === String(chatId);
    if (payerIsAccountOwner && !this.billing.prefsOf(payload.userId).receipts && renewal) {
      return { status: 'activated', subscription: result.subscription };
    }
    await this.sendMessage(chatId, lines.filter(Boolean).join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🚀 Открыть Ketner AI', url: `${this.siteUrl}${this.siteHomePath()}` }],
          [this.openAppButton('📱 Кабинет')],
        ],
      },
    });
    return { status: 'activated', subscription: result.subscription };
  }

  /** Оплата пакета кредитов звёздами: кредиты на год, подписка (если есть) не меняется. */
  private async handlePackPayment(
    chatId: number | string,
    telegramUserId: number,
    packId: string,
    payload: StarsPayload,
    pay: SuccessfulPayment,
    now: number,
  ): Promise<{ status: 'activated' | 'duplicate' | 'rejected'; subscription?: Subscription }> {
    const result = this.billing.grantPack(
      payload.userId,
      packId,
      {
        id: `stars:${pay.telegram_payment_charge_id}`,
        method: 'stars',
        amount: pay.total_amount,
        currency: 'XTR',
        invoiceId: payload.invoiceId,
        chargeId: pay.telegram_payment_charge_id,
        telegramUserId,
      },
      now,
    );
    if (result.duplicate) return { status: 'duplicate' };
    this.deps.invoiceStore.markTelegramStarsPaid(payload.invoiceId, pay.telegram_payment_charge_id);
    await this.sendMessage(
      chatId,
      [
        '🎉 <b>Оплата прошла!</b>',
        '',
        `Начислили <b>${formatCredits(Math.round(result.credit.amountUsd * 1000))}</b> кредитов, они действуют до <b>${formatDate(result.credit.expiresAt)}</b>. Все модели, картинки и Ketner Code открыты. Раньше тратятся кредиты с более близким сроком.`,
      ].join('\n'),
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🚀 Открыть Ketner AI', url: `${this.siteUrl}${this.siteHomePath()}` }],
          ],
        },
      },
    );
    return { status: 'activated' };
  }

  // ───────────── тексты и кнопки ─────────────

  /**
   * «Купить кредиты»: звёздами в кабинете — пока Stars открыты; иначе — пакет на сайте (крипта).
   * Пакеты не продаются (задача 0b) — «Тарифы» на сайте.
   */
  private buyCreditsButton(): Record<string, unknown> {
    if (!productSwitch('packs')) return { text: '💼 Тарифы', url: `${this.siteUrl}/pricing` };
    return productSwitch('stars')
      ? this.openAppButton('⭐ Купить кредиты', 'plans')
      : { text: '💳 Пополнить на сайте', url: `${this.siteUrl}/pricing` };
  }

  /** Куда ведёт «Открыть Ketner AI»: чат закрыт (product-switches.ts) — к своим решениям. */
  private siteHomePath(): string {
    return productSwitch('chat') ? '/chat' : '/solutions';
  }

  private openAppButton(text = '📱 Открыть Ketner', tab?: string): Record<string, unknown> {
    return { text, web_app: { url: tab ? `${this.miniAppUrl}?tab=${tab}` : this.miniAppUrl } };
  }

  private statusLine(user: User): string {
    const sub = this.deps.subscriptionStore.get(user.id);
    const end = sub.renewsAt ? Date.parse(sub.renewsAt) : NaN;
    const running = sub.plan !== 'free' && Number.isFinite(end) && end > Date.now();
    const plan: PlanId = user.isVip ? 'ultra' : running ? sub.plan : 'free';
    if (!productSwitch('packs')) {
      // Задача 0b: баланс кредитов не показывается — платно теперь тариф на работающие решения.
      const lines = [`Аккаунт: <b>${escapeHtml(accountLabel(user))}</b>.`];
      if (running && !user.isVip)
        lines.push(
          `Прежняя подписка <b>${planTitle(sub.plan)}</b> действует до <b>${formatDate(sub.renewsAt)}</b>.`,
        );
      lines.push('Тарифы на работающие решения — на сайте.');
      return lines.join('\n');
    }
    const balance = toCredits(this.billing.credits.balance(user.id, plan).remainingUsd);
    const lines = [`Баланс: <b>${formatCredits(balance)}</b> кредитов.`];
    if (user.isVip) lines.push('Статус VIP: кредиты обновляются сами.');
    else if (running)
      lines.push(
        `Подписка <b>${planTitle(sub.plan)}</b> действует до <b>${formatDate(sub.renewsAt)}</b>. Продлить её нельзя: дальше кредиты покупаются пакетами.`,
      );
    return lines.join('\n');
  }

  async sendStart(chatId: number | string, from?: TelegramFrom): Promise<void> {
    const user = this.resolveUser(chatId);
    const name = escapeHtml(from?.first_name || user?.name || '');
    const packs = productSwitch('packs');
    const text = user
      ? [
          `👋 ${name ? `${name}, з` : 'З'}дравствуйте!`,
          '',
          this.statusLine(user),
          '',
          packs
            ? 'Покупка кредитов, платежи, возвраты и вход на сайт — в кабинете:'
            : 'Платежи и возвраты — в кабинете:',
        ].join('\n')
      : [
          `👋 ${name ? `${name}, д` : 'Д'}обро пожаловать в Ketner AI!`,
          '',
          packs
            ? 'Все сильные модели в одном месте, платите только за то, что тратите. Чтобы пополнять кредиты здесь, привяжите аккаунт ketner.org: откройте кабинет, введите почту и код из письма.'
            : 'Ketner — боты и агенты для бизнеса. Чтобы видеть здесь платежи и возвраты, привяжите аккаунт ketner.org: откройте кабинет, введите почту и код из письма.',
          '',
          'Ещё нет аккаунта? Зарегистрируйтесь на ketner.org — по почте или через Google.',
        ].join('\n');
    await this.sendMessage(chatId, text, {
      reply_markup: { inline_keyboard: [[this.openAppButton()]] },
    });
  }

  async sendStatus(chatId: number | string): Promise<void> {
    const user = this.resolveUser(chatId);
    if (!user) {
      await this.sendStart(chatId);
      return;
    }
    await this.sendMessage(
      chatId,
      [
        productSwitch('packs') ? '📊 <b>Ваши кредиты</b>' : '📊 <b>Ваш аккаунт</b>',
        '',
        this.statusLine(user),
      ].join('\n'),
      {
        reply_markup: { inline_keyboard: [[this.buyCreditsButton()]] },
      },
    );
  }

  private refundPolicyText(): string {
    const days = Math.round(REFUND_POLICY.windowMs / 86_400_000);
    return [
      `• Вернуть оплату можно в течение ${days} дней, пока ни один кредит пакета не потрачен.`,
      `• Если кредиты из пакета уже тратились или прошло больше ${days} дней, оплата не возвращается. Пробные кредиты расходуются первыми и возврату не мешают.`,
      '• Звёзды возвращаются после одобрения заявки в кабинете. Криптовалюту возвращаем на ваш кошелёк по заявке, обычно в течение суток; комиссию сети за возврат платим мы.',
      '• Если вы потребитель из ЕС или Великобритании, действует и ваше право отказаться от дистанционного договора в течение 14 дней — подробности на ketner.org/payment-terms.',
      '• Пакет кредитов возвращается, пока из него не потрачен ни один кредит. После возврата кредиты пакета (и бонус за криптовалюту) снимаются.',
    ].join('\n');
  }

  private async sendPaySupport(chatId: number | string): Promise<void> {
    await this.sendMessage(
      chatId,
      [
        '💳 <b>Помощь с оплатой</b>',
        '',
        'Платежи, чеки и возвраты — на вкладке «Платежи» в кабинете. Там же можно вернуть звёзды в одно касание.',
        '',
        this.refundPolicyText(),
        '',
        'Если что-то пошло не так — напишите @ketner_support_bot, ответим в течение суток.',
      ].join('\n'),
      {
        reply_markup: {
          inline_keyboard: [
            [this.openAppButton('💳 Платежи и возвраты', 'payments')],
            [{ text: '💬 Написать в поддержку', url: 'https://t.me/ketner_support_bot' }],
          ],
        },
      },
    );
  }

  private async sendTerms(chatId: number | string): Promise<void> {
    await this.sendMessage(
      chatId,
      [
        '📄 <b>Условия оплаты</b>',
        '',
        '• Анализ задачи, создание и проверка ботов — бесплатно, в пределах бесплатного лимита.',
        `• Платно — тариф на работающие решения: ${TIERS.map((tier) => `${tier.name} $${tier.priceUsd}`).join(', ')} в месяц. Оплаты тарифа на сайте пока нет: тариф подключает команда Ketner по заявке. Автоматических списаний нет.`,
        '• Пакеты кредитов больше не продаются. Для пакетов, купленных раньше, действуют условия возврата ниже.',
        '',
        '<b>Возвраты за пакеты кредитов</b>',
        this.refundPolicyText(),
        '',
        `Полные условия: ${this.siteUrl}/payment-terms`,
      ].join('\n'),
      { reply_markup: { inline_keyboard: [[this.openAppButton()]] } },
    );
  }

  // ───────────── обработка обновлений ─────────────

  async processUpdate(update: TelegramUpdate): Promise<{ handled: boolean; action?: string }> {
    // Telegram Business: сообщения в чатах владельца — не команды боту Ketner.
    if (isBusinessUpdate(update)) return this.business.observe(update);
    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query;
      const topup = decodeTopupPayload(q.invoice_payload);
      if (topup) {
        const admin = this.resolveUser(q.from.id);
        const ok =
          q.currency === 'XTR' &&
          q.total_amount === topup.stars &&
          isBotAdmin(admin) &&
          admin?.id === topup.adminUserId;
        await this.callApi('answerPreCheckoutQuery', {
          pre_checkout_query_id: q.id,
          ok,
          ...(ok ? {} : { error_message: 'Счёт пополнения устарел. Отправьте /topup ещё раз.' }),
        });
        return {
          handled: true,
          action: ok ? 'topup_pre_checkout_approved' : 'topup_pre_checkout_rejected',
        };
      }
      // Stars закрыты (product-switches.ts): оплата по ранее выставленному счёту тоже не принимается.
      if (!productSwitch('stars')) {
        await this.callApi('answerPreCheckoutQuery', {
          pre_checkout_query_id: q.id,
          ok: false,
          error_message: STARS_CLOSED_TEXT,
        });
        return { handled: true, action: 'pre_checkout_rejected_stars_closed' };
      }
      const verdict = this.validatePayment(q.currency, q.total_amount, q.invoice_payload);
      await this.callApi('answerPreCheckoutQuery', {
        pre_checkout_query_id: q.id,
        ok: verdict.ok,
        ...(verdict.ok
          ? {}
          : {
              error_message:
                verdict.reason === 'already_paid'
                  ? 'Этот счёт уже оплачен.'
                  : 'Счёт устарел. Откройте кабинет и выставите новый.',
            }),
      });
      return {
        handled: true,
        action: verdict.ok ? 'pre_checkout_approved' : `pre_checkout_rejected:${verdict.reason}`,
      };
    }

    if (update.callback_query) return this.handleCallback(update.callback_query);

    const msg = update.message;
    if (!msg) return { handled: false };
    const chatId = msg.chat.id;

    if (msg.successful_payment && decodeTopupPayload(msg.successful_payment.invoice_payload)) {
      const pay = msg.successful_payment;
      console.log(
        `[telegram-bot] topup: ${pay.total_amount} ${pay.currency}, charge ${pay.telegram_payment_charge_id}`,
      );
      await this.sendMessage(
        chatId,
        `✅ На баланс бота зачислено ${pay.total_amount} ⭐. Тариф и кредиты не менялись.`,
      );
      return { handled: true, action: 'topup_completed' };
    }

    if (msg.successful_payment) {
      const result = await this.handleStarsPayment(chatId, msg.from, msg.successful_payment);
      return {
        handled: true,
        action:
          result.status === 'activated'
            ? 'stars_payment_completed'
            : `stars_payment_${result.status}`,
      };
    }

    if (msg.refunded_payment) {
      const payment = this.billing.markRefundedByTelegram(
        msg.refunded_payment.telegram_payment_charge_id,
      );
      if (payment) {
        await this.sendMessage(
          chatId,
          payment.packId
            ? `↩️ Возврат ${payment.amount} ⭐ за пакет ${paymentTitle(payment)} оформлен, кредиты пакета сняты.`
            : `↩️ Возврат ${payment.amount} ⭐ за ${planTitle(payment.planId)} оформлен, дни этой оплаты сняты с подписки.`,
        );
      }
      return { handled: true, action: 'stars_refunded' };
    }

    // «Исправить» черновика: ответ владельца на вопрос бота.
    const draftReply = await this.handleDraftReply(msg);
    if (draftReply) return draftReply;
    // «Ответить самому»: ответ владельца на уведомление или на вопрос «Ответить клиенту».
    const takeoverReply = await this.handleTakeoverReply(msg);
    if (takeoverReply) return takeoverReply;

    const text = msg.text?.trim() ?? '';
    const [rawCommand, ...rest] = text.split(/\s+/);
    const command = (rawCommand ?? '').replace(/@\w+$/, '').toLowerCase();
    const arg = rest.join(' ').trim();

    if (command === '/start' && arg.startsWith('auth_'))
      return this.handleAuthStart(chatId, arg.slice(5));
    if (command === '/start' && arg.startsWith('lnk_'))
      return this.handleLinkCode(chatId, arg.slice(4), msg.from);
    if (
      this.staffChats &&
      command === '/start' &&
      arg.startsWith(STAFF_START) &&
      msg.chat.type === 'private'
    ) {
      const secret = arg.slice(STAFF_START.length);
      const reply = await this.staffChats.join(String(chatId), secret, msg.from?.username ?? null);
      await this.sendCommandReply(chatId, reply);
      return { handled: true, action: 'staff_join' };
    }
    if (command === '/start' && arg.startsWith('stars_')) return this.handleStarsDeepLink(chatId);
    // «Manage Bot» в чате владельца с клиентом открывает бота с `/start bizChat<id>`.
    const businessReport =
      command === '/business' || (command === '/start' && arg.startsWith('bizChat'))
        ? this.business.report(chatId)
        : null;
    if (businessReport) {
      await this.sendMessage(chatId, businessReport);
      return { handled: true, action: 'business_report' };
    }
    if (command === '/start' || command === '/menu' || command === '/plans' || command === '/buy') {
      await this.sendStart(chatId, msg.from);
      return { handled: true, action: 'start' };
    }
    if (command === '/status' || command === '/sub') {
      await this.sendStatus(chatId);
      return { handled: true, action: 'status' };
    }
    if (command === '/paysupport' || command === '/help' || command === '/refund') {
      await this.sendPaySupport(chatId);
      return { handled: true, action: 'paysupport' };
    }
    if (command === '/terms') {
      await this.sendTerms(chatId);
      return { handled: true, action: 'terms' };
    }
    if (command === '/clearpayments') {
      return this.handleClearPayments(chatId, arg);
    }
    if (command === '/topup') {
      return this.handleTopup(chatId, arg);
    }
    if (command === '/resetplan') {
      return this.handleResetPlanRequest(chatId, arg);
    }

    // Нажал «Исправить», но написал не ответом на вопрос бота — подсказка, клиенту ничего не уходит.
    const owner = this.draftDecisions ? this.resolveUser(chatId) : null;
    if (owner && text && (await this.draftDecisions!.awaitingEdit(owner.id))) {
      await this.sendMessage(
        chatId,
        'Чтобы исправить черновик, ответьте именно на сообщение «Напишите ответ клиенту…»: нажмите на него и выберите «Ответить». Клиенту пока ничего не ушло.',
      );
      return { handled: true, action: 'draft_edit_hint' };
    }

    // Сотрудник без своего аккаунта: любое сообщение — список его поручений.
    if (
      this.staffChats &&
      msg.chat.type === 'private' &&
      (command === '/stop' || !this.resolveUser(chatId))
    ) {
      const reply = await this.staffChats.message(
        String(chatId),
        command === '/stop' ? '/stop' : text,
      );
      if (reply) {
        await this.sendCommandReply(chatId, reply);
        return { handled: true, action: 'staff_message' };
      }
    }

    const commander = this.ownerCommands && this.resolveUser(chatId);
    if (commander && text && !command.startsWith('/')) {
      if (msg.forward_origin) {
        await this.sendMessage(
          chatId,
          'Пересланное не выполняю. Напишите поручение своими словами.',
        );
        return { handled: true, action: 'command_forwarded' };
      }
      void this.callApi('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
      const question = msg.reply_to_message?.message_id;
      const answer =
        question === undefined
          ? null
          : await this.ownerCommands!.answered?.(commander.id, question, text);
      const reply =
        answer ??
        (await this.ownerCommands!.text(
          commander.id,
          text,
          msg.message_id ? `tg:${chatId}:${msg.message_id}` : null,
        ));
      if (reply) {
        await this.deliverCommandReply(chatId, commander.id, reply);
        return { handled: true, action: 'command' };
      }
    }
    if (commander && msg.voice) {
      const reply = await this.hearVoice(chatId, commander.id, msg);
      if (reply) {
        await this.deliverCommandReply(chatId, commander.id, reply);
        return { handled: true, action: 'voice' };
      }
    }
    if (commander && (msg.photo?.length || msg.document)) {
      const reply = await this.readPaper(chatId, commander.id, msg);
      if (reply) {
        await this.deliverCommandReply(chatId, commander.id, reply);
        return { handled: true, action: 'paper' };
      }
    }

    await this.sendMessage(
      chatId,
      'Всё управление — в кабинете: кредиты, оплата, возвраты и вход на сайт.',
      {
        reply_markup: { inline_keyboard: [[this.openAppButton()]] },
      },
    );
    return { handled: true, action: 'fallback' };
  }

  /** Голосовое поручение; `null` — этому аккаунту голос не открыт. Пересланное не выполняем. */
  private async hearVoice(
    chatId: number | string,
    userId: string,
    msg: NonNullable<TelegramUpdate['message']>,
  ): Promise<CommandReply | null> {
    const commands = this.ownerCommands;
    if (!commands?.voice || !commands.voiceOpen?.(userId)) return null;
    const say = (html: string): CommandReply => ({ html, buttons: [] });
    if (msg.forward_origin) {
      return say('Пересланное не выполняю. Скажите или напишите поручение сами.');
    }
    if (msg.voice!.duration > SPEECH_SECONDS) {
      return say('Слушаю записи до минуты. Скажите короче или напишите.');
    }
    void this.callApi('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    const audio = await this.downloadFile(msg.voice!.file_id, SPEECH_BYTES);
    if (!audio) return say('Не получилось скачать запись. Пришлите её ещё раз.');
    return commands.voice(userId, {
      audio,
      key: `tg:${chatId}:${msg.message_id}`,
      question: msg.reply_to_message?.message_id,
    });
  }

  /** Фото или PDF чека, документа; `null` — этому аккаунту чтение не открыто. Пересланное — тоже данные. */
  private async readPaper(
    chatId: number | string,
    userId: string,
    msg: NonNullable<TelegramUpdate['message']>,
  ): Promise<CommandReply | null> {
    const commands = this.ownerCommands;
    if (!commands?.paper || !commands.papersOpen?.(userId)) return null;
    const say = (html: string): CommandReply => ({ html, buttons: [] });
    const { document } = msg;
    const pdf = document && /pdf$/i.test(document.mime_type ?? document.file_name ?? '');
    if (!msg.photo?.length && !pdf) {
      return say(
        'Читаю чеки, счета, накладные, акты и договоры: пришлите PDF или страницу <b>как фото</b>, а не файлом.',
      );
    }
    if ((document?.file_size ?? 0) > PDF_BYTES) {
      return say('Файл больше 10 МБ — такой не прочитаю. Пришлите фото нужной страницы.');
    }
    void this.callApi('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    const fileId = msg.photo?.length ? photoToRead(msg.photo) : document!.file_id;
    const content = await this.downloadFile(fileId, pdf ? PDF_BYTES : PHOTO_BYTES);
    if (!content) return say('Не получилось скачать файл. Пришлите его ещё раз.');
    return commands.paper(userId, { content, fileId });
  }

  /** Файл из чата; больше предела или сбой — `null`. Адрес содержит токен: в журнал не пишем. */
  private async downloadFile(fileId: string, maxBytes: number): Promise<Buffer | null> {
    const file = await this.callApi<{ file_path?: string; file_size?: number }>('getFile', {
      file_id: fileId,
    });
    const path = file?.file_path;
    if (!path || !/^[\w/-]+\.\w+$/.test(path) || (file.file_size ?? 0) > maxBytes) return null;
    try {
      const response = await fetch(`https://api.telegram.org/file/bot${this.token}/${path}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok || Number(response.headers.get('content-length') ?? 0) > maxBytes) {
        return null;
      }
      const content = Buffer.from(await response.arrayBuffer());
      return content.length > maxBytes ? null : content;
    } catch (error) {
      console.error(`[TelegramBot] Файл не скачан: ${error instanceof Error ? error.name : ''}`);
      return null;
    }
  }

  /** Ответ на поручение; ждёт текст — запоминаем, на какое сообщение. */
  private async deliverCommandReply(
    chatId: number | string,
    userId: string,
    reply: CommandReply,
  ): Promise<void> {
    const messageId = await this.sendCommandReply(chatId, reply);
    if (reply.ask && messageId) await this.ownerCommands?.asked?.(userId, reply.ask, messageId);
  }

  /** Номер ушедшего сообщения; `null` — Telegram его не принял. */
  private async sendCommandReply(
    chatId: number | string,
    reply: CommandReply,
  ): Promise<number | null> {
    if (reply.file) return this.sendFile(chatId, reply.file, reply);
    if (reply.resend) {
      const { fileId, photo } = reply.resend;
      const sent = await this.callApi(photo ? 'sendPhoto' : 'sendDocument', {
        chat_id: chatId,
        [photo ? 'photo' : 'document']: fileId,
        caption: reply.html,
        parse_mode: 'HTML',
      });
      return sent === null ? null : Number((sent as { message_id?: unknown }).message_id ?? 0);
    }
    const sent = await this.sendMessage(chatId, reply.html, {
      ...(reply.buttons.length > 0 ? { reply_markup: { inline_keyboard: reply.buttons } } : {}),
      ...(reply.ask
        ? {
            reply_markup: {
              force_reply: true,
              input_field_placeholder: reply.hint ?? 'Текст клиенту',
            },
          }
        : {}),
    });
    return sent === null ? null : Number((sent as { message_id?: unknown }).message_id ?? 0);
  }

  /** Файл с подписью: он уходит формой, а не JSON. */
  private async sendFile(
    chatId: number | string,
    file: NonNullable<CommandReply['file']>,
    { html, buttons }: CommandReply,
  ): Promise<number | null> {
    const form = new FormData();
    form.set('chat_id', String(chatId));
    form.set('caption', html);
    form.set('parse_mode', 'HTML');
    if (buttons.length > 0) form.set('reply_markup', JSON.stringify({ inline_keyboard: buttons }));
    const content = typeof file.content === 'string' ? file.content : new Uint8Array(file.content);
    form.set('document', new Blob([content], { type: file.type ?? 'text/csv' }), file.name);
    const sent = await this.callApi<{ message_id?: unknown }>('sendDocument', form);
    return sent === null ? null : Number(sent.message_id ?? 0);
  }

  /** Кнопка поручения: решает аккаунт, привязанный к этому чату. Ответ — новым сообщением. */
  private async handleCommandButton(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const user = this.resolveUser(chatId);
    if (!user) {
      await this.answerCallbackQuery(cb.id, 'Этот Telegram не привязан к аккаунту', true);
      return { handled: true, action: 'command_unlinked' };
    }
    const reply = await Promise.resolve(this.ownerCommands?.button(user.id, data)).catch(
      () => undefined,
    );
    if (!reply) {
      await this.answerCallbackQuery(cb.id, 'Не получилось — попробуйте в кабинете', true);
      return { handled: true, action: 'command_failed' };
    }
    await this.answerCallbackQuery(cb.id);
    await this.deliverCommandReply(chatId, user.id, reply);
    return { handled: true, action: 'command_button' };
  }

  private async handleCallback(
    cb: NonNullable<TelegramUpdate['callback_query']>,
  ): Promise<{ handled: boolean; action?: string }> {
    const chatId = cb.message?.chat.id;
    const data = cb.data ?? '';
    if (!chatId) {
      await this.answerCallbackQuery(cb.id);
      return { handled: true, action: 'callback_no_chat' };
    }
    if (data.startsWith('auth:')) return this.handleAuthDecision(cb, chatId, data);
    if (data.startsWith('rf:')) return this.handleRefundDecision(cb, chatId, data);
    if (data.startsWith('rp:')) return this.handleResetPlanDecision(cb, chatId, data);
    if (/^(bk|ac|bf):/.test(data)) {
      return this.handleOwnerDecision(cb, chatId, data);
    }
    if (this.staffChats && data.startsWith(STAFF_CHAT_BUTTON)) {
      await this.answerCallbackQuery(cb.id);
      await this.sendCommandReply(chatId, await this.staffChats.answer(String(chatId), data));
      return { handled: true, action: 'staff_answer' };
    }
    if (data.startsWith(COMMAND_PREFIX)) return this.handleCommandButton(cb, chatId, data);
    if (data.startsWith('dr:')) return this.handleDraftDecision(cb, chatId, data);
    if (data.startsWith(FOLLOWUP_CALLBACK)) return this.handleFollowup(cb, chatId, data);
    if (data.startsWith(BUSINESS_AGENT_CALLBACK)) return this.handleBusinessAgent(cb, chatId, data);
    if (data === 'tk:r' || data === 'tk:b') return this.handleTakeoverButton(cb, chatId, data);
    if (data.startsWith('buy:')) {
      // Кнопки из старых напоминаний: оплата теперь в кабинете.
      await this.answerCallbackQuery(cb.id);
      await this.sendMessage(
        chatId,
        productSwitch('packs')
          ? 'Подписок больше нет — кредиты покупаются пакетами в кабинете:'
          : 'Подписок и пакетов кредитов больше нет. Платно — тариф на работающие решения:',
        {
          reply_markup: { inline_keyboard: [[this.buyCreditsButton()]] },
        },
      );
      return { handled: true, action: 'buy_redirect' };
    }
    if (data === 'status') {
      await this.answerCallbackQuery(cb.id);
      await this.sendStatus(chatId);
      return { handled: true, action: 'status' };
    }
    await this.answerCallbackQuery(cb.id);
    return { handled: true, action: 'callback_unhandled' };
  }

  /**
   * «Подтвердить»/«Отклонить» по записи агента-работника (`bk:`) и действию сценария (`ac:`). Решает
   * только владелец: аккаунт, привязанный к этому чату (чужой — «не найдено»). Срок проверяет
   * решение: опоздавшее нажатие — «срок истёк — изменение не применено». Кнопки снимаются, итог дописывается в сообщение.
   */
  private async handleOwnerDecision(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const [prefix, decision, id] = data.split(':');
    const [port, name] =
      prefix === 'ac'
        ? [this.scenarioDecisions, 'scenario']
        : prefix === 'bf'
          ? [this.factDecisions, 'fact']
          : [this.bookingDecisions, 'booking'];
    const user = this.resolveUser(chatId);
    if (!user) {
      await this.answerCallbackQuery(cb.id, 'Этот Telegram не привязан к аккаунту', true);
      return { handled: true, action: `${name}_unlinked` };
    }
    if (!port || !id || (decision !== 'y' && decision !== 'n')) {
      await this.answerCallbackQuery(
        cb.id,
        prefix === 'bk'
          ? 'Сейчас решить нельзя — откройте «Записи» в кабинете'
          : 'Сейчас решить нельзя — откройте кабинет',
        true,
      );
      return { handled: true, action: `${name}_unavailable` };
    }
    let result: { ok: boolean; message: string };
    try {
      result = await port.decide(user.id, id, decision === 'y');
    } catch {
      await this.answerCallbackQuery(cb.id, 'Не получилось — попробуйте ещё раз', true);
      return { handled: true, action: `${name}_failed` };
    }
    await this.answerCallbackQuery(cb.id, result.message.slice(0, 190), !result.ok);
    const messageId = cb.message?.message_id;
    if (messageId) {
      const before = cb.message?.text ? `${escapeHtml(cb.message.text)}\n\n` : '';
      await this.editMessage(chatId, messageId, `${before}<b>${escapeHtml(result.message)}</b>`);
    }
    return { handled: true, action: `${name}_${result.ok ? 'decided' : 'not_pending'}` };
  }

  /**
   * «Отправить», «Я отправил» и «Не напоминать» по напоминанию замолчавшему клиенту. Решает только
   * владелец: аккаунт, привязанный к этому чату (чужой — «не найдено»). Второе нажатие второго
   * сообщения клиенту не шлёт. Решено или уже решать нечего — кнопки снимаются, итог дописывается.
   */
  private async handleFollowup(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const user = this.resolveUser(chatId);
    if (!user) {
      await this.answerCallbackQuery(cb.id, 'Этот Telegram не привязан к аккаунту', true);
      return { handled: true, action: 'followup_unlinked' };
    }
    const match = FOLLOWUP_CALLBACK_DATA.exec(data);
    if (!this.followups || !match) {
      await this.answerCallbackQuery(cb.id, 'Сейчас решить нельзя', true);
      return { handled: true, action: 'followup_unavailable' };
    }
    const action = match[1] as FollowupAction;
    const id = match[2]!;
    let answer: ReturnType<typeof followupAnswer>;
    try {
      const decision =
        action === 's'
          ? await this.followups.send(user.id, id)
          : action === 'o'
            ? await this.followups.ownerSent(user.id, id)
            : await this.followups.dismiss(user.id, id);
      answer = followupAnswer(action, decision);
    } catch {
      await this.answerCallbackQuery(cb.id, 'Не получилось — попробуйте ещё раз', true);
      return { handled: true, action: 'followup_failed' };
    }
    await this.answerCallbackQuery(cb.id, answer.message.slice(0, 190), !answer.ok);
    const messageId = cb.message?.message_id;
    if (messageId && answer.closed) {
      const before = cb.message?.text ? `${escapeHtml(cb.message.text)}\n\n` : '';
      await this.editMessage(chatId, messageId, `${before}<b>${escapeHtml(answer.message)}</b>`);
    }
    return { handled: true, action: answer.ok ? 'followup_decided' : 'followup_refused' };
  }

  /**
   * «Отправить»/«Исправить» по черновику ответа агента. Решает только владелец: аккаунт, привязанный
   * к этому чату (чужой — «Черновик не найден»). Срок и «уже решено» проверяет решение; итог в
   * сообщение дописывает сервис (кнопки снимаются там же). «Исправить» — вопрос с `force_reply`:
   * ответ владельца на него уходит клиенту.
   */
  private async handleDraftDecision(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const [, kind, draftId] = data.split(':');
    const user = this.resolveUser(chatId);
    if (!user) {
      await this.answerCallbackQuery(cb.id, 'Этот Telegram не привязан к аккаунту', true);
      return { handled: true, action: 'draft_unlinked' };
    }
    if (!this.draftDecisions || !draftId || (kind !== 's' && kind !== 'e')) {
      await this.answerCallbackQuery(
        cb.id,
        'Сейчас решить нельзя — откройте «Диалоги» в кабинете',
        true,
      );
      return { handled: true, action: 'draft_unavailable' };
    }
    try {
      if (kind === 's') {
        const result = await this.draftDecisions.send(user.id, draftId);
        await this.answerCallbackQuery(cb.id, result.message.slice(0, 190), !result.ok);
        return { handled: true, action: result.ok ? 'draft_sent' : 'draft_refused' };
      }
      const editable = await this.draftDecisions.editable(user.id, draftId);
      if (!editable.ok) {
        await this.answerCallbackQuery(cb.id, editable.message.slice(0, 190), true);
        return { handled: true, action: 'draft_refused' };
      }
      await this.answerCallbackQuery(cb.id);
      const prompt = await this.sendMessage(chatId, DRAFT_EDIT_PROMPT, {
        reply_markup: { force_reply: true, input_field_placeholder: 'Ответ клиенту' },
      });
      const promptId = (prompt as { message_id?: unknown } | null)?.message_id;
      if (typeof promptId !== 'number') return { handled: true, action: 'draft_prompt_failed' };
      await this.draftDecisions.rememberPrompt(user.id, draftId, promptId);
      return { handled: true, action: 'draft_edit_prompt' };
    } catch {
      await this.answerCallbackQuery(cb.id, 'Не получилось — попробуйте ещё раз', true);
      return { handled: true, action: 'draft_failed' };
    }
  }

  /**
   * «✍️ Ответить клиенту» и «↩️ Вернуть агенту» в уведомлении «Ответить самому». Разговор — по
   * ссылке в тексте сообщения с кнопкой (его пишет только бот); право — аккаунт, привязанный к чату,
   * и его разговор (чужой — «не найден»). «Ответить» — вопрос с `force_reply`, ответ на него уходит
   * клиенту.
   */
  private async handleTakeoverButton(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const user = this.resolveUser(chatId);
    if (!user) {
      await this.answerCallbackQuery(cb.id, 'Этот Telegram не привязан к аккаунту', true);
      return { handled: true, action: 'takeover_unlinked' };
    }
    const unavailable = async () => {
      await this.answerCallbackQuery(
        cb.id,
        'Сейчас нельзя — откройте разговор в «Диалогах» кабинета',
        true,
      );
      return { handled: true, action: 'takeover_unavailable' };
    };
    if (!this.takeoverReplies) return unavailable();
    try {
      if (data === 'tk:b') {
        const result = await this.takeoverReplies.release(user.id, cb.message?.text);
        if (!result) return unavailable();
        await this.answerCallbackQuery(cb.id, result.message.slice(0, 190), !result.ok);
        return { handled: true, action: result.ok ? 'takeover_released' : 'takeover_refused' };
      }
      const prompt = await this.takeoverReplies.prompt(user.id, cb.message?.text);
      if (!prompt) return unavailable();
      if (!prompt.ok) {
        await this.answerCallbackQuery(cb.id, prompt.message.slice(0, 190), true);
        return { handled: true, action: 'takeover_refused' };
      }
      await this.answerCallbackQuery(cb.id);
      await this.sendMessage(chatId, prompt.html, {
        reply_markup: { force_reply: true, input_field_placeholder: 'Ответ клиенту' },
      });
      return { handled: true, action: 'takeover_reply_prompt' };
    } catch {
      await this.answerCallbackQuery(cb.id, 'Не получилось — попробуйте ещё раз', true);
      return { handled: true, action: 'takeover_failed' };
    }
  }

  /**
   * Ответ владельца на уведомление «Ответить самому» или на вопрос «Ответить клиенту»: уходит клиенту
   * тем же каналом, что ответ из кабинета. Только ответ на сообщение бота (своё сообщение со ссылкой
   * владелец мог написать сам). `null` — не про это.
   */
  private async handleTakeoverReply(
    msg: NonNullable<TelegramUpdate['message']>,
  ): Promise<{ handled: boolean; action?: string } | null> {
    const replyTo = msg.reply_to_message;
    if (!replyTo || !replyTo.from?.is_bot || !this.takeoverReplies) return null;
    const user = this.resolveUser(msg.chat.id);
    if (!user) return null;
    let result: { ok: boolean; message: string } | null;
    try {
      result = await this.takeoverReplies.reply(user.id, replyTo.text, msg.text, {
        chatId: msg.chat.id,
        messageId: msg.message_id,
      });
    } catch {
      result = { ok: false, message: 'Не получилось отправить — попробуйте ещё раз.' };
    }
    if (!result) return null;
    await this.sendMessage(msg.chat.id, escapeHtml(result.message));
    return { handled: true, action: result.ok ? 'takeover_replied' : 'takeover_reply_refused' };
  }

  /**
   * Ответ владельца на вопрос «Исправить»: исправленный ответ уходит клиенту. Не ответ на ждущий
   * вопрос, но ответ на такой вопрос бота — срок вышел или уже решено. `null` — не про черновик.
   */
  private async handleDraftReply(
    msg: NonNullable<TelegramUpdate['message']>,
  ): Promise<{ handled: boolean; action?: string } | null> {
    const replyTo = msg.reply_to_message;
    if (!replyTo || !this.draftDecisions) return null;
    const user = this.resolveUser(msg.chat.id);
    if (!user) return null;
    const result = await this.draftDecisions.edit(
      user.id,
      Number(msg.chat.id),
      replyTo.message_id,
      msg.text ?? '',
    );
    if (result) {
      await this.sendMessage(msg.chat.id, escapeHtml(result.message));
      return { handled: true, action: result.ok ? 'draft_edited' : 'draft_edit_refused' };
    }
    if (replyTo.text?.startsWith(DRAFT_EDIT_PROMPT_START)) {
      await this.sendMessage(
        msg.chat.id,
        'Этот черновик уже решён или срок вышел — клиенту ничего не ушло. Ответить можно в «Диалогах» → «Ответить самому».',
      );
      return { handled: true, action: 'draft_edit_stale' };
    }
    return null;
  }

  // ───────────── вход и привязка подтверждением ─────────────

  private async handleAuthStart(
    chatId: number | string,
    code: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const request = this.auth.byStartCode(code);
    if (!request || request.status !== 'pending') {
      await this.sendMessage(
        chatId,
        '⌛ Ссылка устарела. Вернитесь на сайт и нажмите кнопку ещё раз — ссылка действует 5 минут.',
      );
      return { handled: true, action: 'auth_expired' };
    }
    const linked = this.resolveUser(chatId);
    const device = escapeHtml(request.device);
    const buttons = (approveText: string) => [
      [
        { text: approveText, callback_data: `auth:y:${code}` },
        { text: '✖️ Это не я', callback_data: `auth:n:${code}` },
      ],
    ];
    if (request.mode === 'link') {
      const target = request.siteUserId ? this.deps.userStore.findById(request.siteUserId) : null;
      if (!target) {
        await this.sendMessage(
          chatId,
          'Аккаунт для привязки не найден. Начните заново в настройках сайта.',
        );
        return { handled: true, action: 'auth_link_missing' };
      }
      if (linked && linked.id !== target.id && isTelegramAccountEmail(linked.email)) {
        await this.sendMessage(
          chatId,
          'Этот Telegram уже открывает отдельный аккаунт Ketner, созданный через Telegram. Чтобы подключить другой аккаунт, сначала выйдите из этого: кабинет → Профиль → «Выйти из аккаунта» (он сохранится вместе с кредитами).',
          { reply_markup: { inline_keyboard: [[this.openAppButton()]] } },
        );
        return { handled: true, action: 'auth_link_conflict' };
      }
      const warn =
        linked && linked.id !== target.id
          ? `\n\nСейчас этот Telegram привязан к ${escapeHtml(accountLabel(linked))}. После подтверждения он перейдёт к новому аккаунту.`
          : '';
      await this.sendMessage(
        chatId,
        `🔗 <b>Привязать Telegram к аккаунту Ketner?</b>\n\nАккаунт: <b>${escapeHtml(accountLabel(target))}</b>\nЗапрос с устройства: ${device}${warn}\n\nПодтверждайте, только если вы сами сейчас в настройках ketner.org. Если ссылку вам кто-то прислал — нажмите «Это не я».`,
        { reply_markup: { inline_keyboard: buttons('✅ Привязать') } },
      );
      return { handled: true, action: 'auth_link_prompt' };
    }
    if (linked) {
      await this.sendMessage(
        chatId,
        `🔐 <b>Вход на ketner.org</b>\n\nАккаунт: <b>${escapeHtml(accountLabel(linked))}</b>\nУстройство: ${device}\n\nПодтверждайте, только если вы сами сейчас входите на сайт. Если ссылку на этот вход вам кто-то прислал — нажмите «Это не я».`,
        { reply_markup: { inline_keyboard: buttons('✅ Войти') } },
      );
      return { handled: true, action: 'auth_login_prompt' };
    }
    // Аккаунты через Telegram не создаются: вход только в аккаунт, к которому Telegram привязан.
    this.auth.resolve(code, { approve: false, unlinked: true });
    await this.sendMessage(chatId, UNLINKED_LOGIN_TEXT, {
      reply_markup: { inline_keyboard: [[this.openAppButton('🔗 Привязать аккаунт')]] },
    });
    return { handled: true, action: 'auth_unlinked' };
  }

  private async handleAuthDecision(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const [, decision, code] = data.split(':');
    const messageId = cb.message?.message_id;
    const request = code ? this.auth.byStartCode(code) : null;
    if (!request || request.status !== 'pending') {
      await this.answerCallbackQuery(cb.id, 'Ссылка устарела — начните заново на сайте', true);
      return { handled: true, action: 'auth_expired' };
    }
    if (decision !== 'y') {
      this.auth.resolve(code!, { approve: false });
      await this.answerCallbackQuery(cb.id, 'Отменено');
      if (messageId)
        await this.editMessage(
          chatId,
          messageId,
          '✖️ Вход отменён. Если это были не вы — ничего делать не нужно, доступа к аккаунту нет.',
        );
      return { handled: true, action: 'auth_declined' };
    }
    let userId: string;
    if (request.mode === 'link') {
      const target = request.siteUserId ? this.deps.userStore.findById(request.siteUserId) : null;
      if (!target) {
        await this.answerCallbackQuery(cb.id, 'Аккаунт не найден', true);
        return { handled: true, action: 'auth_link_missing' };
      }
      const current = this.resolveUser(chatId);
      if (current && current.id !== target.id && isTelegramAccountEmail(current.email)) {
        await this.answerCallbackQuery(
          cb.id,
          'Этот Telegram открывает отдельный аккаунт — войдите через Telegram на сайте',
          true,
        );
        return { handled: true, action: 'auth_link_conflict' };
      }
      this.linkTelegram(target.id, chatId, cb.from.username);
      userId = target.id;
    } else {
      const linked = this.resolveUser(chatId);
      if (!linked) {
        this.auth.resolve(code!, { approve: false, unlinked: true });
        await this.answerCallbackQuery(cb.id, 'Этот Telegram не привязан к аккаунту', true);
        await this.sendMessage(chatId, UNLINKED_LOGIN_TEXT, {
          reply_markup: { inline_keyboard: [[this.openAppButton('🔗 Привязать аккаунт')]] },
        });
        return { handled: true, action: 'auth_unlinked' };
      }
      userId = linked.id;
    }
    this.auth.resolve(code!, { approve: true, userId });
    await this.answerCallbackQuery(
      cb.id,
      request.mode === 'link' ? 'Telegram привязан' : 'Вход подтверждён',
    );
    if (messageId) {
      await this.editMessage(
        chatId,
        messageId,
        request.mode === 'link'
          ? '✅ Telegram привязан. Вернитесь на сайт — страница обновится сама.'
          : '✅ Вход подтверждён. Вернитесь на сайт — он откроется сам.',
        [[this.openAppButton()]],
      );
    }
    return { handled: true, action: request.mode === 'link' ? 'auth_linked' : 'auth_approved' };
  }

  /** Старые ссылки привязки из настроек (`/start lnk_<код>`). */
  private async handleLinkCode(
    chatId: number | string,
    code: string,
    from?: TelegramFrom,
  ): Promise<{ handled: boolean; action?: string }> {
    const userId = this.linkCodes.consume(code);
    const user = userId ? this.deps.userStore.findById(userId) : null;
    if (!user) {
      await this.sendMessage(
        chatId,
        '⌛ Ссылка для привязки устарела. Нажмите «Подключить Telegram» в настройках сайта ещё раз.',
      );
      return { handled: true, action: 'link_code_invalid' };
    }
    this.linkTelegram(user.id, chatId, from?.username);
    await this.sendMessage(
      chatId,
      productSwitch('packs')
        ? `✅ Telegram привязан к аккаунту <b>${escapeHtml(accountLabel(user))}</b>.\n\n${this.statusLine(user)}`
        : `✅ Telegram привязан к аккаунту <b>${escapeHtml(accountLabel(user))}</b>.`,
      {
        reply_markup: { inline_keyboard: [[this.openAppButton()]] },
      },
    );
    return { handled: true, action: 'account_linked' };
  }

  /**
   * Ссылка на счёт, выставленный на сайте раньше (`/start stars_<id>`). Новых счетов в звёздах нет
   * (задача 0b): ответ — что оплата звёздами закрыта.
   */
  private async handleStarsDeepLink(
    chatId: number | string,
  ): Promise<{ handled: boolean; action?: string }> {
    await this.sendMessage(chatId, STARS_CLOSED_TEXT);
    return { handled: true, action: 'deep_link_stars_closed' };
  }

  /**
   * Один Telegram — один аккаунт: прежняя привязка этого чата снимается. Ждущее подключение
   * Telegram Business этого аккаунта (`pending_link`) получает владельца — в фоне, сбой не мешает
   * привязке.
   */
  linkTelegram(userId: string, chatId: number | string, username?: string): User | null {
    const previous = this.deps.userStore.findByTelegramChatId(chatId);
    if (previous && previous.id !== userId) this.deps.userStore.unlinkTelegram(previous.id);
    const linked = this.deps.userStore.linkTelegram(userId, chatId, username);
    if (linked) void this.linkBusiness(Number(chatId), userId);
    return linked;
  }

  private async linkBusiness(telegramUserId: number, userId: string): Promise<void> {
    if (!telegramBusinessEnabled() || !this.businessConnections) return;
    if (!Number.isSafeInteger(telegramUserId)) return;
    try {
      const messages = await this.businessConnections.linked(telegramUserId, userId);
      for (const { chatId, message } of messages) {
        await this.sendMessage(
          chatId,
          message.html,
          message.keyboard ? { reply_markup: { inline_keyboard: message.keyboard } } : {},
        );
      }
    } catch {
      console.warn('[telegram-business] ждущее подключение не привязано к аккаунту');
    }
  }

  /**
   * Выбор агента для Telegram Business (`bz:a:<id решения>`, шаг 1c-1). Кто нажал — аккаунт,
   * привязанный к этому чату; агент и подключение проверяет `BusinessConnections.choose`.
   */
  private async handleBusinessAgent(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const user = this.resolveUser(chatId);
    const solutionId = data.slice(BUSINESS_AGENT_CALLBACK.length);
    if (!user) {
      await this.answerCallbackQuery(cb.id, 'Этот Telegram не привязан к аккаунту', true);
      return { handled: true, action: 'business_agent_unlinked' };
    }
    if (!telegramBusinessEnabled() || !this.businessConnections || !solutionId) {
      await this.answerCallbackQuery(cb.id, 'Сейчас выбрать нельзя — попробуйте позже', true);
      return { handled: true, action: 'business_agent_unavailable' };
    }
    try {
      const result = await this.businessConnections.choose(user.id, solutionId);
      await this.answerCallbackQuery(cb.id, result.message, !result.ok);
      if (!result.ok) return { handled: true, action: 'business_agent_refused' };
      const messageId = cb.message?.message_id;
      if (result.html && typeof messageId === 'number') {
        await this.callApi('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: result.html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
      }
      return { handled: true, action: 'business_agent_chosen' };
    } catch {
      await this.answerCallbackQuery(cb.id, 'Не получилось — попробуйте ещё раз', true);
      return { handled: true, action: 'business_agent_failed' };
    }
  }

  /** Только для администраторов: `/clearpayments @username` — удалить историю оплат аккаунта. */
  private async handleClearPayments(
    chatId: number | string,
    arg: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const admin = this.resolveUser(chatId);
    if (!isBotAdmin(admin)) {
      await this.sendMessage(chatId, admin ? ADMIN_ONLY_TEXT : ADMIN_UNLINKED_TEXT);
      return { handled: true, action: 'clear_payments_forbidden' };
    }
    const username = arg.replace(/^@/, '').trim().toLowerCase();
    if (!username) {
      await this.sendMessage(chatId, 'Укажите аккаунт: <code>/clearpayments @username</code>');
      return { handled: true, action: 'clear_payments_usage' };
    }
    const target = this.deps.userStore
      .list()
      .find((candidate) => candidate.telegramUsername?.toLowerCase() === username);
    if (!target) {
      await this.sendMessage(
        chatId,
        `Аккаунт с Telegram @${escapeHtml(username)} не найден (он должен быть привязан к боту).`,
      );
      return { handled: true, action: 'clear_payments_not_found' };
    }
    const removed = this.billing.clearPayments(target.id);
    await this.sendMessage(
      chatId,
      `🧹 История оплат @${escapeHtml(username)} очищена: удалено записей — ${removed}. Тариф и срок не менялись.`,
    );
    return { handled: true, action: 'clear_payments' };
  }

  /**
   * Только для администраторов: `/resetplan @username` (или без аргумента — свой аккаунт).
   * Сначала бот показывает, что будет обнулено, и ждёт подтверждения кнопкой.
   */
  /** /topup [число]: счёт в звёздах на баланс бота, только администратору. */
  private async handleTopup(
    chatId: number | string,
    arg: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const admin = this.resolveUser(chatId);
    if (!isBotAdmin(admin)) {
      await this.sendMessage(chatId, admin ? ADMIN_ONLY_TEXT : ADMIN_UNLINKED_TEXT);
      return { handled: true, action: 'topup_forbidden' };
    }
    const stars = parseTopupAmount(arg);
    if (stars === null) {
      await this.sendMessage(
        chatId,
        `Напишите число звёзд от 1 до ${TOPUP_MAX_STARS}, например: /topup ${TOPUP_DEFAULT_STARS}`,
      );
      return { handled: true, action: 'topup_bad_amount' };
    }
    await this.callApi('sendInvoice', {
      chat_id: chatId,
      title: 'Пополнение бота Ketner',
      description: `${stars} ⭐ на баланс бота. Ничего не покупается, тариф и кредиты не меняются.`,
      payload: encodeTopupPayload(stars, admin.id),
      currency: 'XTR',
      prices: [{ label: 'Звёзды', amount: stars }],
    });
    return { handled: true, action: 'topup_invoice' };
  }

  private async handleResetPlanRequest(
    chatId: number | string,
    arg: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const admin = this.resolveUser(chatId);
    if (!isBotAdmin(admin)) {
      await this.sendMessage(chatId, admin ? ADMIN_ONLY_TEXT : ADMIN_UNLINKED_TEXT);
      return { handled: true, action: 'reset_plan_forbidden' };
    }
    const username = arg.replace(/^@/, '').trim().toLowerCase();
    const target = username
      ? this.deps.userStore
          .list()
          .find((candidate) => candidate.telegramUsername?.toLowerCase() === username)
      : admin;
    if (!target) {
      await this.sendMessage(
        chatId,
        `Аккаунт с Telegram @${escapeHtml(username)} не найден (он должен быть привязан к боту).`,
      );
      return { handled: true, action: 'reset_plan_not_found' };
    }
    const sub = this.deps.subscriptionStore.get(target.id);
    const label = target.telegramUsername
      ? `@${escapeHtml(target.telegramUsername)}`
      : escapeHtml(accountLabel(target));
    if (sub.plan === 'free') {
      await this.sendMessage(chatId, `У ${label} и так тариф Free — обнулять нечего.`);
      return { handled: true, action: 'reset_plan_noop' };
    }
    const auto = this.billing.starsSubscriptionOf(target.id);
    await this.sendMessage(
      chatId,
      [
        `⚠️ <b>Обнулить тариф ${label}?</b>`,
        '',
        `Сейчас: ${planTitle(sub.plan)}${sub.renewsAt ? ` до ${formatDate(sub.renewsAt)}` : ''}.`,
        'После: Free, оставшийся срок сгорит.',
        auto?.status === 'active' ? 'Автопродление звёздами будет отключено.' : '',
        'Оплаты не возвращаются, история платежей не меняется.',
      ]
        .filter(Boolean)
        .join('\n'),
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Да, обнулить', callback_data: `rp:y:${target.id}` },
              { text: '✖️ Отмена', callback_data: 'rp:n' },
            ],
          ],
        },
      },
    );
    return { handled: true, action: 'reset_plan_confirm' };
  }

  private async handleResetPlanDecision(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const admin = this.resolveUser(chatId);
    if (!isBotAdmin(admin)) {
      await this.answerCallbackQuery(cb.id, 'Нет прав', true);
      return { handled: true, action: 'reset_plan_forbidden' };
    }
    const messageId = cb.message?.message_id;
    const [, decision, userId] = data.split(':');
    if (decision !== 'y' || !userId) {
      await this.answerCallbackQuery(cb.id, 'Отменено');
      if (messageId) await this.editMessage(chatId, messageId, 'Обнуление тарифа отменено.');
      return { handled: true, action: 'reset_plan_canceled' };
    }
    const target = this.deps.userStore.findById(userId);
    if (!target) {
      await this.answerCallbackQuery(cb.id, 'Аккаунт не найден', true);
      return { handled: true, action: 'reset_plan_not_found' };
    }
    const { autoRenew } = await this.billing.resetPlan(target.id);
    const label = target.telegramUsername
      ? `@${escapeHtml(target.telegramUsername)}`
      : escapeHtml(accountLabel(target));
    const text = [
      `🔄 Тариф ${label} обнулён: теперь Free.`,
      autoRenew === 'canceled' ? 'Автопродление звёздами отключено.' : '',
      autoRenew === 'failed'
        ? '⚠️ Автопродление отключить не получилось — Telegram не ответил. Повторите /resetplan.'
        : '',
    ]
      .filter(Boolean)
      .join('\n');
    await this.answerCallbackQuery(cb.id, 'Готово');
    if (messageId) await this.editMessage(chatId, messageId, text);
    else await this.sendMessage(chatId, text);
    return { handled: true, action: 'reset_plan' };
  }

  // ───────────── возвраты: решения администратора ─────────────

  private async handleRefundDecision(
    cb: NonNullable<TelegramUpdate['callback_query']>,
    chatId: number | string,
    data: string,
  ): Promise<{ handled: boolean; action?: string }> {
    const admin = this.resolveUser(chatId);
    if (!isBotAdmin(admin)) {
      await this.answerCallbackQuery(cb.id, 'Нет прав', true);
      return { handled: true, action: 'refund_forbidden' };
    }
    const [, decision, ref] = data.split(':');
    const payment = this.billing
      .pendingRefunds()
      .find((candidate) => paymentRef(candidate.id) === ref);
    if (!payment) {
      await this.answerCallbackQuery(cb.id, 'Заявка уже обработана', true);
      return { handled: true, action: 'refund_missing' };
    }
    try {
      await this.billing.decideRefund(payment.id, decision === 'y');
      await this.answerCallbackQuery(cb.id, decision === 'y' ? 'Возврат оформлен' : 'Отказано');
      if (cb.message?.message_id) {
        await this.editMessage(
          chatId,
          cb.message.message_id,
          `${decision === 'y' ? '✅ Возврат оформлен' : '✖️ В возврате отказано'}: ${paymentTitle(payment)} · ${payment.currency === 'XTR' ? `${payment.amount} ⭐` : `$${payment.amount}`}`,
        );
      }
      return { handled: true, action: decision === 'y' ? 'refund_approved' : 'refund_declined' };
    } catch (error) {
      await this.answerCallbackQuery(
        cb.id,
        error instanceof BillingError ? error.message : 'Не получилось',
        true,
      );
      return { handled: true, action: 'refund_failed' };
    }
  }

  // ───────────── напоминания о продлении ─────────────

  /** Раз в час: за 3 дня и за сутки до окончания подписки, и в день, когда она закончилась. */
  async sendRenewalReminders(now = Date.now()): Promise<number> {
    let sent = 0;
    for (const user of this.deps.userStore.list()) {
      if (!user.telegramChatId || user.isVip) continue;
      if (!this.billing.prefsOf(user.id).reminders) continue;
      const sub = this.deps.subscriptionStore.get(user.id);
      if (sub.plan === 'free' || !sub.renewsAt) continue;
      const end = Date.parse(sub.renewsAt);
      if (!Number.isFinite(end)) continue;
      const left = end - now;
      const kind =
        left > 2 * DAY_MS && left <= 3 * DAY_MS
          ? '3d'
          : left > 0 && left <= DAY_MS
            ? '1d'
            : left <= 0 && left > -DAY_MS
              ? 'ended'
              : null;
      if (!kind) continue;
      const auto = this.billing.starsSubscriptionOf(user.id);
      const autoActive = auto?.status === 'active' && auto.planId === sub.plan;
      // С автопродлением напоминаем один раз — о предстоящем списании.
      if (autoActive && kind !== '3d') continue;
      const key = `${user.id}:${sub.renewsAt}:${kind}`;
      if (this.remindersSent.has(key)) continue;
      this.remindersSent.add(key);
      const text = autoActive
        ? `🔄 ${formatDate(sub.renewsAt)} автоматически продлим <b>${planTitle(sub.plan)}</b> за ${auto!.stars} ⭐. Отключить автопродление можно в кабинете.`
        : kind === 'ended'
          ? `⏰ Подписка <b>${planTitle(sub.plan)}</b> закончилась. Подписок больше нет: все модели открыты, кредиты покупаются пакетами. Неизрасходованные кредиты подписки сохранятся ещё на 30 дней.`
          : `⏰ Подписка <b>${planTitle(sub.plan)}</b> закончится ${kind === '1d' ? '<b>завтра</b>' : `<b>${formatDate(sub.renewsAt)}</b>`}. Продлить её нельзя: дальше кредиты покупаются пакетами, неизрасходованный остаток подписки сохранится ещё на 30 дней.`;
      await this.sendMessage(user.telegramChatId, text, {
        reply_markup: {
          inline_keyboard: [
            [autoActive ? this.openAppButton('📱 Кабинет') : this.buyCreditsButton()],
          ],
        },
      });
      sent += 1;
    }
    return sent;
  }
}

export const telegramBotService = new TelegramBotService({
  subscriptionStore: defaultSubscriptionStore,
  userStore: defaultUserStore,
  invoiceStore: defaultInvoiceStore,
});
