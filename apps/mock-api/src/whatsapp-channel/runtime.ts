/**
 * Приём сообщений WhatsApp и ответ клиенту (docs/WHATSAPP_CHANNEL.md, разделы 3–6, 8–10). Устроен как
 * канал Telegram (telegram-channel/runtime.ts).
 *
 * Порядок приёма (раздел 3):
 * 1. подпись `X-Hub-Signature-256` по сырому телу ключом App Secret — нет или чужая: `401`;
 * 2. канал — по `metadata.phone_number_id`; номер не наш, канал отключён или не в пилоте — `200` без
 *    действий (иначе Meta повторяет неделю);
 * 3. текст клиента сохраняется в разговор, исполнение `queued` с ключом `wa:<канал>:<id сообщения>`
 *    записывается в журнал — только после этого Meta получает `200`. Не записалось — `500`: Meta
 *    повторит, повтор того же сообщения второго ответа не даёт;
 * 4. обработка в фоне: исполнение берётся (`claim`), ответ — тем же путём, что на странице бота, но
 *    строго по теме бизнеса и только через модели без обучения на запросах (раздел 9a); отправка —
 *    шаг `whatsapp_send` в журнале, только в окне 24 часа от последнего сообщения клиента.
 * Обход при старте и раз в минуту доводит принятые и не взятые исполнения; старше суток — закрываются.
 *
 * Без модели и без обращения: «новый диалог», не текст, «стоп», вопросы формы заявки.
 * Токен — только в заголовке запроса к Meta; в логах — id канала и код ошибки, без номеров и текста.
 */

import { randomUUID } from 'node:crypto';
import type { BotService, ChannelReply } from '../builder/bot-service.js';
import { BOT_LIMITS } from '../builder/bot-service.js';
import type { BotConversation, Solution } from '../builder/types.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import {
  PostgresExecutionJournal,
  type ExecutionJournal,
  type QueuedExecution,
} from '../platform/journal.js';
import { withNoTraining } from '../ai/no-training.js';
import type { Language } from '../types.js';
import { looksLikeName } from '../telegram-channel/runtime.js';
import type { WhatsAppChannel, WhatsAppChannelStore } from './channel-store.js';
import { WA_USER, type WhatsAppChat, type WhatsAppChatStore } from './chat-store.js';
import {
  MAX_INTERACTIVE_BODY,
  WhatsAppApiError,
  metaErrorCode,
  sendMessage,
  verifyWebhookSignature,
  type ReplyButton,
} from './graph-api.js';
import type { WhatsAppPilotConfig } from './switch.js';

export const WHATSAPP_SEND_STEP = 'whatsapp_send';
/** Принятое и не взятое дольше этого — его доводит обход (живой обработчик берёт сразу). */
export const SWEEP_AFTER_MS = 60_000;
/** Окно обслуживания Meta: отвечать можно 24 часа после последнего сообщения клиента (раздел 4). */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Ограничения частоты (раздел 8) — как у Telegram: окно 10 минут. */
const RATE_WINDOW_MS = 10 * 60_000;
const PER_CHAT_MESSAGES = 20;
const PER_CHANNEL_MESSAGES = 600;
const LEADS_PER_CHAT_HOUR = 5;
/** Сколько последних id сообщений без журнала помнить (повтор Meta после потерянного `200`). */
const SEEN_MESSAGES = 5_000;

/** Кнопки (id — свои, подпись — до 20 символов). */
const BUTTON = {
  lead: 'lead',
  noThanks: 'no_thanks',
  contactYes: 'contact_yes',
  contactOther: 'contact_other',
} as const;
export const LEAVE_REQUEST = { ru: 'Оставить заявку', en: 'Leave a request' } as const;
const NO_THANKS = { ru: 'Нет, спасибо', en: 'No, thanks' } as const;
const CONTACT_YES = { ru: 'Да', en: 'Yes' } as const;
const CONTACT_OTHER = { ru: 'Другой контакт', en: 'Other contact' } as const;
/** «Стоп» (раздел 5): клиент не хочет сообщений. */
const STOP = /^(стоп|stop|отписаться|unsubscribe)[.!]?$/i;
/** Новый диалог (как «/start» у Telegram). */
const NEW_DIALOG = /^(\/start|новый диалог|new chat)$/i;

const text = (language: Language, ru: string, en: string) => (language === 'en' ? en : ru);

export interface WhatsAppChannelRuntimeDeps {
  channels: WhatsAppChannelStore;
  chats: WhatsAppChatStore;
  bots: () => BotService | null;
  journal: () => ExecutionJournal | null;
  /** Окружение пилота: токен и секрет приложения (whatsapp-channel/switch.ts). */
  config: () => WhatsAppPilotConfig | null;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  now?: () => number;
  /** `false` — после `200` обработка не запускается (тесты: процесс «умер» до обработки). */
  autoProcess?: boolean;
  /** Канал открыт аккаунту (пилот или для всех). По умолчанию — да. */
  enabledFor?: (userId: string) => boolean;
  /** Письмо и Telegram владельцу: канал сломался (whatsapp-channel/notices.ts). */
  notifyBroken?: (channel: WhatsAppChannel, code: string) => Promise<void>;
}

/** Вебхук Meta — только нужные поля; остальное не читается. */
interface WebhookMessage {
  id?: unknown;
  from?: unknown;
  /** BSUID: id клиента у бизнеса, если номер скрыт (справка Meta «Business-scoped user IDs»). */
  from_user_id?: unknown;
  timestamp?: unknown;
  type?: unknown;
  text?: { body?: unknown };
  interactive?: { type?: unknown; button_reply?: { id?: unknown; title?: unknown } };
}

interface WebhookValue {
  metadata?: { phone_number_id?: unknown };
  messages?: unknown;
  statuses?: unknown;
}

export type MessageOutcome =
  | 'ignored'
  | 'duplicate'
  | 'accepted'
  | 'replied_without_model'
  | 'rate_limited'
  | 'stopped'
  | 'lead_step'
  | 'lead_created'
  | 'outside_window'
  | 'failed';

export type ReceiveResult =
  { status: 200; outcomes: MessageOutcome[] } | { status: 401 } | { status: 500 };

/** Входящее сообщение, разобранное и проверенное. */
interface Inbound {
  id: string;
  /** Кому отвечать: номер (цифры) или BSUID. */
  waUser: string;
  /** Номер клиента, если Meta его прислала (кнопка «Да» в заявке). */
  phone: string | null;
  at: number;
  content: string;
  buttonId: string | null;
}

export class WhatsAppChannelRuntime {
  private readonly fetchImpl: typeof fetch;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  readonly pending = new Set<Promise<void>>();

  private readonly perChat: RateLimiter;
  private readonly perChannel: RateLimiter;
  private readonly warned: RateLimiter;
  private readonly leadsPerChat: RateLimiter;
  private readonly seen = new Set<string>();

  constructor(private readonly deps: WhatsAppChannelRuntimeDeps) {
    this.now = deps.now ?? Date.now;
    this.perChat = new RateLimiter(RATE_WINDOW_MS, PER_CHAT_MESSAGES, this.now);
    this.perChannel = new RateLimiter(RATE_WINDOW_MS, PER_CHANNEL_MESSAGES, this.now);
    this.warned = new RateLimiter(RATE_WINDOW_MS, 1, this.now);
    this.leadsPerChat = new RateLimiter(60 * 60_000, LEADS_PER_CHAT_HOUR, this.now);
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.log = deps.log ?? ((message) => console.warn(message));
  }

  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private background(work: Promise<unknown>): void {
    const tracked = work
      .then(() => undefined)
      .catch((error: unknown) => {
        this.log(`[whatsapp-channel] обработка упала: ${errorCode(error)}`);
      });
    this.pending.add(tracked);
    void tracked.finally(() => this.pending.delete(tracked));
  }

  /** Вебхук `POST /api/whatsapp/webhook`: сырое тело, заголовок подписи и разобранное тело. */
  async receive(
    rawBody: Buffer | undefined,
    signature: unknown,
    body: unknown,
  ): Promise<ReceiveResult> {
    const config = this.deps.config();
    if (!config || !verifyWebhookSignature(rawBody, signature, config.appSecret)) {
      return { status: 401 };
    }
    const outcomes: MessageOutcome[] = [];
    const entries = Array.isArray((body as { entry?: unknown } | null)?.entry)
      ? ((body as { entry: unknown[] }).entry ?? [])
      : [];
    for (const entry of entries) {
      const changes = (entry as { changes?: unknown } | null)?.changes;
      if (!Array.isArray(changes)) continue;
      for (const change of changes) {
        const { field, value } = (change ?? {}) as { field?: unknown; value?: WebhookValue };
        if (field !== 'messages' || !value) continue;
        const phoneNumberId = value.metadata?.phone_number_id;
        const channel =
          typeof phoneNumberId === 'string'
            ? this.deps.channels.holderOf(phoneNumberId)
            : undefined;
        if (
          !channel ||
          channel.status !== 'connected' ||
          (this.deps.enabledFor && !this.deps.enabledFor(channel.userId))
        ) {
          outcomes.push('ignored');
          continue;
        }
        if (Array.isArray(value.statuses)) await this.statuses(channel, value.statuses);
        if (!Array.isArray(value.messages)) continue;
        for (const raw of value.messages) {
          const result = await this.message(channel, raw as WebhookMessage);
          // Не записалось хоть одно — `500`: Meta повторит всё, записанные дадут `duplicate`.
          if (result === 'failed') return { status: 500 };
          outcomes.push(result);
        }
      }
    }
    return { status: 200, outcomes };
  }

  /** Статусы доставки: только коды ошибок — на карточку и в лог (раздел 10). */
  private async statuses(channel: WhatsAppChannel, statuses: unknown[]): Promise<void> {
    for (const status of statuses) {
      const errors = (status as { errors?: unknown } | null)?.errors;
      if (!Array.isArray(errors) || errors.length === 0) continue;
      const code = metaErrorCode((errors[0] as { code?: unknown } | null)?.code);
      this.log(`[whatsapp-channel] канал ${channel.id}: сообщение не доставлено (${code})`);
      if (code === 'payment_required') await this.deps.channels.markError(channel.id, code);
    }
  }

  private parse(raw: WebhookMessage): Inbound | null {
    if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 200) return null;
    const phone = typeof raw.from === 'string' && /^[0-9]{5,20}$/.test(raw.from) ? raw.from : null;
    const bsuid =
      typeof raw.from_user_id === 'string' && WA_USER.test(raw.from_user_id)
        ? raw.from_user_id
        : null;
    // Номер — если Meta его прислала (на него точно можно ответить), иначе BSUID.
    const waUser = phone ?? bsuid;
    if (!waUser) return null;
    const seconds = typeof raw.timestamp === 'string' ? Number(raw.timestamp) : NaN;
    const at = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : this.now();
    let content = '';
    let buttonId: string | null = null;
    if (raw.type === 'text' && typeof raw.text?.body === 'string') content = raw.text.body.trim();
    if (raw.type === 'interactive' && raw.interactive?.type === 'button_reply') {
      const reply = raw.interactive.button_reply;
      buttonId = typeof reply?.id === 'string' ? reply.id : null;
      content = typeof reply?.title === 'string' ? reply.title.trim() : '';
    }
    return { id: raw.id, waUser, phone, at: Math.min(at, this.now()), content, buttonId };
  }

  private async message(channel: WhatsAppChannel, raw: WebhookMessage): Promise<MessageOutcome> {
    const inbound = this.parse(raw);
    if (!inbound) {
      this.log(`[whatsapp-channel] канал ${channel.id}: сообщение без адреса или id — пропущено`);
      return 'ignored';
    }
    // Сообщение старше окна (Meta доставила его поздно): ответить уже нельзя.
    if (this.now() - inbound.at > SERVICE_WINDOW_MS) return 'outside_window';
    const bots = this.deps.bots();
    const journal = this.deps.journal();
    if (!bots || !journal) return 'failed';
    const solution = await bots.channelBot(channel.solutionId, channel.userId);
    if (!solution?.bot) return 'ignored';
    const language = (await bots.channelLanguage(solution)) ?? 'ru';
    const bot = solution.bot;

    // Повтор Meta сообщения, обработанного без журнала, — второго ответа нет.
    const seenKey = `${channel.id}:${inbound.id}`;
    if (this.seen.has(seenKey)) return 'duplicate';
    const remember = () => {
      this.seen.add(seenKey);
      if (this.seen.size > SEEN_MESSAGES) this.seen.delete(this.seen.values().next().value!);
    };

    // Ограничения частоты: одно предупреждение за окно, дальше тишина; без модели.
    const chatKey = `${channel.id}:${inbound.waUser}`;
    if (this.perChat.isLimited(chatKey) || this.perChannel.isLimited(channel.id)) {
      remember();
      if (!this.warned.hit(chatKey)) {
        this.background(
          this.send(
            channel,
            inbound.waUser,
            text(
              language,
              'Слишком много сообщений подряд. Подождите несколько минут.',
              'Too many messages in a row. Please wait a few minutes.',
            ),
          ),
        );
      }
      return 'rate_limited';
    }
    this.perChat.record(chatKey);
    this.perChannel.record(channel.id);

    const known = await this.deps.chats.get(channel.id, inbound.waUser);
    const at = new Date(inbound.at);
    const conversationFor = async (fresh: boolean): Promise<BotConversation> => {
      const current =
        !fresh && known ? await bots.getConversation(solution, known.conversationId) : null;
      const conversation =
        current ?? (await bots.newConversation(solution, `wa:${inbound.waUser}`));
      // Клиент написал: окно продлевается, «стоп» снимается (раздел 5).
      await this.deps.chats.upsert(channel.id, inbound.waUser, conversation.id, at);
      return conversation;
    };
    const mainButtons = this.mainButtons(bot.quickReplies, language);

    // «Стоп»: одно подтверждение, дальше тишина, пока клиент не напишет снова.
    if (STOP.test(inbound.content)) {
      await conversationFor(false);
      await this.deps.chats.markStopped(channel.id, inbound.waUser);
      remember();
      this.background(
        this.send(
          channel,
          inbound.waUser,
          text(
            language,
            'Хорошо, больше не пишем. Напишите снова, если понадобимся.',
            'All right, we will not message you. Write again if you need us.',
          ),
        ),
      );
      return 'stopped';
    }

    // Новый диалог — приветствие, без модели и без обращения.
    if (NEW_DIALOG.test(inbound.content)) {
      await conversationFor(true);
      await this.deps.chats.setLead(channel.id, inbound.waUser, null);
      remember();
      this.background(
        this.send(channel, inbound.waUser, this.greeting(solution, language), mainButtons),
      );
      return 'replied_without_model';
    }

    // Диалог заявки (раздел 6): вопросы формы — без модели и без обращения.
    if (known?.leadStep) {
      const outcome = await this.leadStep(channel, solution, known, inbound, language);
      if (outcome !== 'not_a_name') {
        await conversationFor(false);
        remember();
        return outcome;
      }
    }
    if (inbound.buttonId === BUTTON.lead || inbound.buttonId === BUTTON.noThanks) {
      await conversationFor(false);
      remember();
      if (inbound.buttonId === BUTTON.noThanks) return 'lead_step';
      await this.startLead(channel, inbound.waUser, language);
      return 'lead_step';
    }
    // Кнопка быстрого вопроса: подпись укорочена до 20 символов — берём полный вопрос.
    const quick = /^qr:(\d)$/.exec(inbound.buttonId ?? '');
    const content = quick
      ? (bot.quickReplies[Number(quick[1])] ?? inbound.content)
      : inbound.content;

    // Не текст (фото, голос, файл, стикер) — вежливо, без модели и без обращения.
    if (!content) {
      await conversationFor(false);
      remember();
      this.background(
        this.send(
          channel,
          inbound.waUser,
          text(
            language,
            'Я понимаю только текст. Напишите, пожалуйста, словами.',
            'I can only read text. Please write your question in words.',
          ),
        ),
      );
      return 'replied_without_model';
    }

    // Сообщение клиента — в разговор и в журнал до `200`.
    const conversation = await conversationFor(false);
    const executionId = `exec_${randomUUID()}`;
    const messageId = randomUUID();
    const truncated = content.length > BOT_LIMITS.message;
    const idempotencyKey = `wa:${channel.id}:${inbound.id}`;
    let accepted: { duplicate: boolean; executionId: string };
    try {
      accepted = await journal.enqueue({
        id: executionId,
        userId: channel.userId,
        solutionId: solution.id,
        solutionVersion: solution.activeVersion ?? solution.currentVersion,
        deploymentId: null,
        triggerKind: 'channel_event',
        triggerRef: `conversation:${conversation.id}`,
        idempotencyKey,
        inputMeta: {
          channel: 'whatsapp',
          messageId,
          chars: content.length,
          truncated,
          firstReply: !known,
        },
        traceId: executionId,
      });
    } catch (error) {
      this.log(`[whatsapp-channel] канал ${channel.id}: приём не записан (${errorCode(error)})`);
      return 'failed';
    }
    if (accepted.duplicate) return 'duplicate';
    try {
      await bots.saveChannelMessage(
        solution,
        conversation,
        truncated ? `${content.slice(0, BOT_LIMITS.message)}…` : content,
        messageId,
      );
    } catch (error) {
      await journal.discard(executionId, channel.userId).catch(() => undefined);
      this.log(
        `[whatsapp-channel] канал ${channel.id}: сообщение не сохранено (${errorCode(error)})`,
      );
      return 'failed';
    }
    if (this.deps.autoProcess === false) return 'accepted';
    this.background(
      this.process({
        id: executionId,
        userId: channel.userId,
        solutionId: solution.id,
        solutionVersion: solution.activeVersion ?? solution.currentVersion,
        triggerRef: `conversation:${conversation.id}`,
        idempotencyKey,
        inputMeta: { messageId, firstReply: !known },
        queuedAt: new Date(this.now()).toISOString(),
      }),
    );
    return 'accepted';
  }

  private greeting(solution: Solution, language: Language): string {
    const greeting =
      solution.bot?.greeting.trim() ||
      text(language, 'Здравствуйте! Чем помочь?', 'Hello! How can I help?');
    return `${this.aiNotice(solution, language)}\n\n${greeting}`;
  }

  /** Первое сообщение агента в чате: клиент знает, что отвечает ИИ (раздел 5). */
  private aiNotice(solution: Solution, language: Language): string {
    return text(
      language,
      `Отвечает ИИ-помощник «${solution.name}».`,
      `You are chatting with the AI assistant of "${solution.name}".`,
    );
  }

  /** Кнопки под ответом: до двух быстрых вопросов и «Оставить заявку» (у Meta — не больше трёх). */
  private mainButtons(quickReplies: readonly string[], language: Language): ReplyButton[] {
    return [
      ...quickReplies.slice(0, 2).map((title, index) => ({ id: `qr:${index}`, title })),
      { id: BUTTON.lead, title: LEAVE_REQUEST[language] },
    ];
  }

  /**
   * Обработка принятого исполнения: взять (один раз), проверить окно, ответить строго по теме бизнеса
   * и только через модели без обучения на запросах, отправить, закрыть исполнение.
   */
  async process(execution: QueuedExecution): Promise<void> {
    const journal = this.deps.journal();
    const bots = this.deps.bots();
    if (!journal || !bots) return;
    if (!(await journal.claim(execution.id, execution.userId, null))) return;

    const fail = async (code: string) => {
      await journal.finish(execution.id, execution.userId, {
        status: 'failed',
        stopReason: 'error',
        costUsd: 0,
        creditsUsd: 0,
        outputMeta: { channel: 'whatsapp', steps: 0 },
        error: { code },
      });
    };
    const conversationId = execution.triggerRef.replace(/^conversation:/, '');
    const messageId =
      typeof execution.inputMeta.messageId === 'string' ? execution.inputMeta.messageId : '';
    const chat = await this.deps.chats.byConversation(conversationId);
    const channel = chat ? this.deps.channels.get(chat.channelId) : undefined;
    const solution = await bots.channelBot(execution.solutionId, execution.userId);
    if (!chat || !channel || channel.status !== 'connected' || !solution) {
      await fail('channel_unavailable');
      return;
    }
    // Окно закрыто (обработка после долгого перерыва) или клиент написал «стоп» — без ответа.
    if (this.now() - Date.parse(chat.lastInboundAt) > SERVICE_WINDOW_MS) {
      await fail('window_closed');
      return;
    }
    if (chat.stoppedAt) {
      await fail('stopped');
      return;
    }
    const conversation = await bots.getConversation(solution, conversationId);
    const userMessage = conversation
      ? await bots.findMessage(solution, conversationId, messageId)
      : null;
    if (!conversation || !userMessage) {
      await fail('message_missing');
      return;
    }

    // Условия Meta (раздел 9a): только помощник по делам бизнеса и без обучения на данных WhatsApp.
    const reply = await withNoTraining(() =>
      bots.channelReply({
        solution,
        conversation,
        userMessage,
        executionId: execution.id,
        triggerRef: execution.triggerRef,
        strictTopic: true,
      }),
    );
    // Разговор ведёт владелец («Ответить самому», docs/OWNER_TAKEOVER.md): агент молчит.
    if (reply.skipped) {
      if (!reply.journaled) {
        await journal.finish(execution.id, execution.userId, {
          status: 'cancelled',
          stopReason: 'cancelled',
          costUsd: reply.costUsd,
          creditsUsd: reply.creditsUsd,
          outputMeta: { channel: 'whatsapp', steps: 0, skipped: 'owner_takeover' },
          error: null,
        });
      }
      return;
    }
    if (!reply.journaled) {
      await journal.finish(execution.id, execution.userId, {
        status: reply.errorCode ? 'failed' : 'succeeded',
        stopReason: reply.errorCode ? 'error' : 'answer',
        costUsd: reply.costUsd,
        creditsUsd: reply.creditsUsd,
        outputMeta: {
          channel: 'whatsapp',
          steps: reply.modelCalled ? 1 : 0,
          chars: reply.text.length,
          offerContact: reply.offerContact,
          funding: reply.funding,
        },
        error: reply.errorCode ? { code: reply.errorCode } : null,
      });
    }
    const first = execution.inputMeta.firstReply === true;
    // «Черновик»: ответ ждёт владельца — клиенту только «Ответ проверяет сотрудник» (раз в час).
    if (reply.awaitingReview) {
      if (reply.text) await this.deliver(journal, execution, channel, chat, reply, solution, first);
      return;
    }
    const sent = await this.deliver(journal, execution, channel, chat, reply, solution, first);
    if (sent && reply.offerContact) await this.startLead(channel, chat.waUser, reply.language);
  }

  /** Диалог заявки: первый вопрос — имя. */
  private async startLead(channel: WhatsAppChannel, waUser: string, language: Language) {
    await this.deps.chats.setLead(channel.id, waUser, 'name');
    this.background(
      this.send(
        channel,
        waUser,
        text(
          language,
          'Оставьте контакт — вам ответят. Как к вам обращаться?',
          'Leave your contact and you will get a reply. What is your name?',
        ),
        [{ id: BUTTON.noThanks, title: NO_THANKS[language] }],
      ),
    );
  }

  /**
   * Шаг диалога заявки (раздел 6): имя → «Связаться по этому номеру WhatsApp?» («Да» — только если
   * Meta прислала номер; иначе — вопрос о телефоне) → заявка тем же путём, что форма страницы бота.
   */
  private async leadStep(
    channel: WhatsAppChannel,
    solution: Solution,
    chat: WhatsAppChat,
    inbound: Inbound,
    language: Language,
  ): Promise<'lead_step' | 'lead_created' | 'not_a_name'> {
    const bots = this.deps.bots()!;
    const noThanks = { id: BUTTON.noThanks, title: NO_THANKS[language] };
    const reply = (body: string, buttons: ReplyButton[] = []) =>
      this.background(this.send(channel, chat.waUser, body, buttons));
    const mainButtons = this.mainButtons(solution.bot?.quickReplies ?? [], language);
    if (inbound.buttonId === BUTTON.noThanks) {
      await this.deps.chats.setLead(channel.id, chat.waUser, null);
      reply(
        text(
          language,
          `Хорошо. Если понадобится — нажмите «${LEAVE_REQUEST.ru}».`,
          `All right. If you need it, tap "${LEAVE_REQUEST.en}".`,
        ),
        mainButtons,
      );
      return 'lead_step';
    }
    const content = inbound.content;
    if (chat.leadStep === 'name') {
      if (content && !inbound.buttonId && !looksLikeName(content)) {
        await this.deps.chats.setLead(channel.id, chat.waUser, null);
        return 'not_a_name';
      }
      if (!content || inbound.buttonId) {
        reply(text(language, 'Напишите, пожалуйста, имя словами.', 'Please type your name.'), [
          noThanks,
        ]);
        return 'lead_step';
      }
      await this.deps.chats.setLead(
        channel.id,
        chat.waUser,
        'contact',
        content.slice(0, BOT_LIMITS.leadName),
      );
      if (inbound.phone) {
        reply(
          text(
            language,
            'Связаться с вами по этому номеру WhatsApp?',
            'Can we contact you at this WhatsApp number?',
          ),
          [
            { id: BUTTON.contactYes, title: CONTACT_YES[language] },
            { id: BUTTON.contactOther, title: CONTACT_OTHER[language] },
            noThanks,
          ],
        );
      } else {
        reply(text(language, 'Напишите телефон для связи:', 'Please type your phone number:'), [
          noThanks,
        ]);
      }
      return 'lead_step';
    }

    // Шаг «контакт»: «Да» — номер, с которого пишет клиент; «Другой контакт» — просим написать.
    if (inbound.buttonId === BUTTON.contactOther) {
      reply(
        text(
          language,
          'Напишите телефон или другой контакт для связи:',
          'Please type your phone number or another contact:',
        ),
        [noThanks],
      );
      return 'lead_step';
    }
    const contact =
      inbound.buttonId === BUTTON.contactYes
        ? inbound.phone
          ? `+${inbound.phone}`
          : ''
        : inbound.buttonId
          ? ''
          : content.slice(0, BOT_LIMITS.leadContact);
    if (!contact) {
      reply(
        text(
          language,
          'Напишите, пожалуйста, телефон для связи.',
          'Please type your phone number.',
        ),
        [noThanks],
      );
      return 'lead_step';
    }
    await this.deps.chats.setLead(channel.id, chat.waUser, null);
    if (this.leadsPerChat.hit(`${channel.id}:${chat.waUser}`)) {
      reply(
        text(
          language,
          'Заявок отсюда сейчас уже много. Попробуйте, пожалуйста, позже.',
          'Too many requests from this chat right now. Please try again later.',
        ),
      );
      return 'lead_step';
    }
    await bots.createChannelLead(solution, chat.conversationId, {
      name: chat.leadName ?? '',
      contact,
      question: await bots.lastQuestion(solution, chat.conversationId),
    });
    reply(
      text(
        language,
        'Спасибо! Заявка передана — с вами свяжутся.',
        'Thank you! Your request has been passed on, and you will be contacted.',
      ),
      mainButtons,
    );
    return 'lead_created';
  }

  /** Ответ агента — шаг журнала `whatsapp_send` (не больше одной отправки на исполнение). */
  private async deliver(
    journal: ExecutionJournal,
    execution: QueuedExecution,
    channel: WhatsAppChannel,
    chat: WhatsAppChat,
    answer: ChannelReply,
    solution: Solution,
    first: boolean,
  ): Promise<boolean> {
    const body = first
      ? `${this.aiNotice(solution, answer.language)}\n\n${answer.text}`
      : answer.text;
    const reserved = await journal.reserveEffect(
      execution.id,
      execution.userId,
      WHATSAPP_SEND_STEP,
      'whatsapp.send_message',
      `legacy_bot_enablement:${solution.id}`,
    );
    if (reserved === 'exists') return false;
    // Кнопки — если текст помещается в сообщение с кнопками; иначе обычный текст.
    const buttons =
      body.length <= MAX_INTERACTIVE_BODY
        ? this.mainButtons(solution.bot?.quickReplies ?? [], answer.language)
        : [];
    const outcome = await this.send(channel, chat.waUser, body, buttons);
    await journal.finishEffect(
      execution.id,
      execution.userId,
      WHATSAPP_SEND_STEP,
      outcome === 'sent' ? 'committed' : 'failed',
      { outcome, chars: body.length },
    );
    return outcome === 'sent';
  }

  /**
   * Сообщение клиенту не в ответ на его сообщение — итог решения владельца по записи агента-работника
   * (docs/AGENT_WORKER_V1.md, 6.1, пункт 5): только в окне 24 часа от последнего сообщения клиента и
   * не после «стоп». `visitorId` — `wa:<номер>` разговора.
   */
  async notifyCustomer(
    solutionId: string,
    visitorId: string,
    text: string,
    options: { offerContact?: boolean; check?: boolean } = {},
  ): Promise<string> {
    const waUser = visitorId.startsWith('wa:') ? visitorId.slice(3) : '';
    const channel = this.deps.channels.forSolution(solutionId);
    if (!WA_USER.test(waUser) || !channel || channel.status !== 'connected') return 'no_channel';
    if (this.deps.enabledFor && !this.deps.enabledFor(channel.userId)) return 'no_channel';
    const chat = await this.deps.chats.get(channel.id, waUser);
    if (!chat || this.now() - Date.parse(chat.lastInboundAt) > SERVICE_WINDOW_MS)
      return 'outside_window';
    if (chat.stoppedAt) return 'stopped';
    if (options.check) return 'can_send';
    const outcome = await this.send(channel, waUser, text.slice(0, 4096));
    // «Черновик»: ответ с формой или срок вышел — диалог заявки сразу за сообщением.
    if (outcome === 'sent' && options.offerContact) {
      const bots = this.deps.bots();
      const solution = bots ? await bots.channelBot(solutionId, channel.userId) : null;
      const language = (solution && (await bots!.channelLanguage(solution))) ?? 'ru';
      await this.startLead(channel, waUser, language);
    }
    return outcome;
  }

  /**
   * Отправка с разбором ответа Meta (раздел 10): 190 — токен не действует, 133010 — номер снят,
   * 368 — аккаунт ограничен (`token_invalid` и одно уведомление); 131047 — окно закрыто, 131026 —
   * клиент недоступен (без повтора); сетевая ошибка — исход неизвестен, повтора нет.
   */
  private async send(
    channel: WhatsAppChannel,
    waUser: string,
    body: string,
    buttons: ReplyButton[] = [],
  ): Promise<string> {
    const token = channel.access === 'platform' ? this.deps.config()?.accessToken : undefined;
    if (!token) return 'no_token';
    try {
      await sendMessage(
        token,
        channel.phoneNumberId,
        {
          waUser,
          text: body,
          buttons,
        },
        this.fetchImpl,
      );
      await this.deps.channels.markOk(channel.id);
      return 'sent';
    } catch (error) {
      const code = errorCode(error);
      if (code === 'unauthorized' || code === 'number_unregistered' || code === 'restricted') {
        if (await this.deps.channels.markTokenInvalid(channel.id, code)) {
          this.log(`[whatsapp-channel] канал ${channel.id}: ${code}`);
          if (this.deps.notifyBroken) this.background(this.deps.notifyBroken(channel, code));
        }
      } else {
        if (code === 'payment_required') await this.deps.channels.markError(channel.id, code);
        this.log(`[whatsapp-channel] канал ${channel.id}: ответ не отправлен (${code})`);
      }
      return code;
    }
  }

  /**
   * Обход: принятые и не взятые исполнения канала (процесс перезапустился между `200` и обработкой)
   * доводятся; старше окна — закрываются без ответа.
   */
  async sweep(limit = 20): Promise<number> {
    const journal = this.deps.journal();
    if (!journal) return 0;
    const queued = await journal.listQueued({
      triggerKind: 'channel_event',
      olderThanMs: SWEEP_AFTER_MS,
      limit,
      keyPrefix: 'wa:',
    });
    let handled = 0;
    for (const execution of queued) {
      if (!execution.idempotencyKey?.startsWith('wa:')) continue;
      if (this.deps.enabledFor && !this.deps.enabledFor(execution.userId)) continue;
      // Время приёма — по часам журнала.
      if (Date.now() - Date.parse(execution.queuedAt) > SERVICE_WINDOW_MS) {
        await journal.cancelQueued(execution.id, execution.userId, 'stale_event');
        continue;
      }
      await this.process(execution).catch((error: unknown) => {
        this.log(`[whatsapp-channel] обход: ${execution.id} не доведён (${errorCode(error)})`);
      });
      handled += 1;
    }
    return handled;
  }
}

/** Только код ошибки: ни текста Meta, ни номера. */
function errorCode(error: unknown): string {
  if (error instanceof WhatsAppApiError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error';
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Обход на сервере: через 10 с после старта, дальше раз в минуту; только с журналом в Postgres. */
export function startWhatsAppChannelSweep(
  runtime: WhatsAppChannelRuntime,
  stores: () => { journal?: ExecutionJournal | null } | null,
  intervalMs = SWEEP_AFTER_MS,
): void {
  if (sweepTimer) return;
  const run = () => {
    if (!(stores()?.journal instanceof PostgresExecutionJournal)) return;
    void runtime.sweep().catch((error: unknown) => {
      console.error(`[whatsapp-channel] обход упал: ${errorCode(error)}`);
    });
  };
  setTimeout(run, 10_000).unref();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref();
}
