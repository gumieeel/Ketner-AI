/**
 * Приём сообщений бота владельца и ответ клиенту (docs/TELEGRAM_CHANNEL.md, разделы 3, 4, 6, 8).
 *
 * Порядок приёма (надёжность, раздел 3):
 * 1. секрет вебхука и вид обновления: группы, каналы и всё, кроме личного сообщения, — молча `200`;
 * 2. текст клиента сохраняется в разговор, исполнение `queued` с ключом `tg:<канал>:<update_id>`
 *    записывается в журнал — только после этого Telegram получает `200`. Не записалось — `500`:
 *    Telegram повторит сам, повтор того же `update_id` второго ответа не даёт;
 * 3. обработка в фоне: исполнение берётся (`claim`, один раз), ответ — тем же путём, что на странице
 *    бота (BotService.channelReply), отправка — шаг `telegram_send` в журнале.
 * Обход при старте и раз в минуту доводит принятые и не взятые исполнения (процесс перезапустился
 * между `200` и обработкой); старше суток — закрываются без ответа.
 *
 * Без модели и без обращения: «/start» (приветствие), не текст («понимаю только текст»).
 * Токен бота — только в адресе запроса к Telegram; в логах — id канала и код ошибки.
 */

import { randomUUID } from 'node:crypto';
import type { ScenarioConversations } from '../scenarios/conversations.js';
import type { BotService, ChannelReply } from '../builder/bot-service.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { BOT_LIMITS } from '../builder/bot-service.js';
import type { BotConversation, Solution } from '../builder/types.js';
import type { Language } from '../types.js';
import {
  PostgresExecutionJournal,
  type ExecutionJournal,
  type QueuedExecution,
} from '../platform/journal.js';
import {
  TelegramBotApiError,
  getBotWebhookInfo,
  sendBotMessage,
  type ReplyKeyboard,
} from './bot-api.js';
import type { BrokenChannelCode } from './notices.js';
import type { TelegramChannel, TelegramChannelStore } from './channel-store.js';
import type { TelegramChat, TelegramChatStore } from './chat-store.js';

export const TELEGRAM_SEND_STEP = 'telegram_send';
/** Принятое и не взятое дольше этого — его доводит обход (живой обработчик берёт сразу). */
export const SWEEP_AFTER_MS = 60_000;
/** Принятое событие старше суток закрывается без ответа (раздел 3). */
export const STALE_EVENT_MS = 24 * 60 * 60 * 1000;
/** Как часто проверять, что вебхук бота смотрит на Ketner (раздел 8). */
export const WEBHOOK_CHECK_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_AFTER_S = 30;

export interface TelegramChannelRuntimeDeps {
  channels: TelegramChannelStore;
  chats: TelegramChatStore;
  bots: () => BotService | null;
  journal: () => ExecutionJournal | null;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  /** Ожидание перед повтором после 429 (тесты подменяют). */
  sleep?: (ms: number) => Promise<void>;
  /** Часы ограничений частоты (тесты сдвигают окно). */
  now?: () => number;
  /** `false` — после `200` обработка не запускается (тесты: процесс «умер» до обработки). */
  autoProcess?: boolean;
  /** Канал открыт аккаунту (пилот или для всех); обход не трогает чужие исполнения. По умолчанию — да. */
  enabledFor?: (userId: string) => boolean;
  /** Заявки с сайта в сценариях владельца (scenarios/conversations.ts); закрыто — обычный «/start». */
  siteLeads?: {
    openTo: (userId: string) => boolean;
    link: ScenarioConversations['link'];
  };
  /** Письмо и Telegram владельцу: канал сломался (telegram-channel/notices.ts). */
  notifyBroken?: (channel: TelegramChannel, code: BrokenChannelCode) => Promise<void>;
  /** Наш адрес вебхука канала (суточная проверка `getWebhookInfo`). */
  webhookUrl?: (channelId: string) => string;
}

/** Обновление Telegram — только нужные поля; остальное не читается. */
interface Update {
  update_id?: unknown;
  message?: {
    message_id?: unknown;
    text?: unknown;
    chat?: { id?: unknown; type?: unknown };
    from?: { id?: unknown; username?: unknown };
    /** «Поделиться номером» (`request_contact`): телефон клиента. */
    contact?: { phone_number?: unknown; user_id?: unknown };
  };
}

export type ReceiveResult =
  | {
      status: 200;
      outcome:
        | 'ignored'
        | 'duplicate'
        | 'accepted'
        | 'replied_without_model'
        | 'rate_limited'
        | 'lead_step'
        | 'lead_created';
    }
  | { status: 401 }
  | { status: 500 };

/** Ограничения частоты (раздел 5): окно 10 минут. */
const RATE_WINDOW_MS = 10 * 60_000;
const PER_CHAT_MESSAGES = 20;
const PER_CHANNEL_MESSAGES = 600;
/** Заявок из одного чата в час (как `leadsPerAddress` страницы бота). */
const LEADS_PER_CHAT_HOUR = 5;
/** Сколько последних `update_id` без журнала помнить (повтор Telegram после потерянного `200`). */
const SEEN_UPDATES = 5_000;

/** `?start=` ссылки со страницы «Спасибо»: человек уже оставил заявку на сайте. */
export const SITE_LEAD_START = 'lead';

/** Кнопка, которая открывает диалог заявки (как постоянная кнопка страницы бота, #37). */
export const LEAVE_REQUEST = { ru: 'Оставить заявку', en: 'Leave a request' } as const;
const NO_THANKS = { ru: 'Нет, спасибо', en: 'No, thanks' } as const;
const SHARE_PHONE = { ru: 'Поделиться номером', en: 'Share my number' } as const;

const text = (language: Language, ru: string, en: string) => (language === 'en' ? en : ru);

/** Номер из «Поделиться номером»; чужая карточка контакта — не номер клиента. */
function ownPhone({ contact, from }: NonNullable<Update['message']>): string | null {
  return typeof contact?.phone_number === 'string' &&
    contact.user_id !== undefined &&
    contact.user_id === from?.id
    ? contact.phone_number.replace(/^(?=\d)/, '+')
    : null;
}

export class TelegramChannelRuntime {
  private readonly fetchImpl: typeof fetch;
  private readonly log: (message: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Идущие обработки (тесты ждут их). */
  readonly pending = new Set<Promise<void>>();

  private readonly perChat: RateLimiter;
  private readonly perChannel: RateLimiter;
  private readonly warned: RateLimiter;
  private readonly leadsPerChat: RateLimiter;
  /** Обновления без журнала («/start», не текст, диалог заявки), уже обработанные. */
  private readonly seen = new Set<string>();

  constructor(private readonly deps: TelegramChannelRuntimeDeps) {
    const now = deps.now ?? Date.now;
    this.perChat = new RateLimiter(RATE_WINDOW_MS, PER_CHAT_MESSAGES, now);
    this.perChannel = new RateLimiter(RATE_WINDOW_MS, PER_CHANNEL_MESSAGES, now);
    this.warned = new RateLimiter(RATE_WINDOW_MS, 1, now);
    this.leadsPerChat = new RateLimiter(60 * 60_000, LEADS_PER_CHAT_HOUR, now);
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.log = deps.log ?? ((message) => console.warn(message));
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Сообщение клиенту не в ответ на его сообщение — итог решения владельца по записи агента-работника
   * (docs/AGENT_WORKER_V1.md, 6.1, пункт 5). `visitorId` — `tg:<chat>` разговора. Без журнала: строку
   * решения закрывает один процесс, повтора нет; сетевой сбой — исход неизвестен, повтора нет.
   */
  async notifyCustomer(
    solutionId: string,
    visitorId: string,
    text: string,
    options: { offerContact?: boolean; check?: boolean } = {},
  ): Promise<string> {
    const match = /^tg:(-?\d{1,20})$/.exec(visitorId);
    const channel = this.deps.channels.forSolution(solutionId);
    if (!match || !channel || channel.status !== 'connected') return 'no_channel';
    if (this.deps.enabledFor && !this.deps.enabledFor(channel.userId)) return 'no_channel';
    const chatId = Number(match[1]);
    const chat = await this.deps.chats.get(channel.id, chatId);
    if (chat?.blockedAt) return 'blocked';
    if (options.check) return 'can_send';
    const outcome = await this.send(channel, chatId, text, null);
    // «Черновик»: ответ с формой или срок вышел — диалог заявки сразу за сообщением.
    if (outcome === 'sent' && options.offerContact) {
      const solution = await this.deps.bots()?.channelBot(solutionId, channel.userId);
      const language = solution ? await this.languageOf(this.deps.bots()!, solution) : 'ru';
      await this.startLead(channel, chatId, language);
    }
    return outcome;
  }

  /** Все фоновые обработки завершились (тесты). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private background(work: Promise<void>): void {
    const tracked = work.catch((error: unknown) => {
      this.log(`[telegram-channel] обработка упала: ${errorCode(error)}`);
    });
    this.pending.add(tracked);
    void tracked.finally(() => this.pending.delete(tracked));
  }

  /** Вебхук `POST /api/telegram/channel/<channelId>`. */
  async receive(channelId: string, secret: unknown, body: unknown): Promise<ReceiveResult> {
    const channel = this.deps.channels.get(channelId);
    if (
      !channel ||
      typeof secret !== 'string' ||
      !this.deps.channels.verifyWebhookSecret(channelId, secret)
    ) {
      return { status: 401 };
    }
    const update = (body ?? {}) as Update;
    const message = update.message;
    const updateId = update.update_id;
    const chatId = message?.chat?.id;
    // Группы, супергруппы и каналы — молча: ни ответа, ни модели, ни журнала (раздел 3).
    if (
      typeof updateId !== 'number' ||
      !message ||
      message.chat?.type !== 'private' ||
      typeof chatId !== 'number' ||
      !Number.isSafeInteger(chatId) ||
      chatId <= 0
    ) {
      return { status: 200, outcome: 'ignored' };
    }
    const bots = this.deps.bots();
    const journal = this.deps.journal();
    if (!bots || !journal) return { status: 500 };
    const solution = await bots.channelBot(channel.solutionId, channel.userId);
    if (!solution?.bot || channel.status !== 'connected') {
      return { status: 200, outcome: 'ignored' };
    }
    const language = await this.languageOf(bots, solution);
    const bot = solution.bot;
    const mainKeyboard = [...bot.quickReplies, LEAVE_REQUEST[language]];

    // Ограничения частоты (раздел 5): одно предупреждение за окно, дальше тишина; без модели.
    const chatKey = `${channel.id}:${chatId}`;
    if (this.perChat.isLimited(chatKey) || this.perChannel.isLimited(channel.id)) {
      if (!this.warned.hit(chatKey)) {
        this.background(
          this.sendPlain(
            channel,
            chatId,
            text(
              language,
              'Слишком много сообщений подряд. Подождите несколько минут.',
              'Too many messages in a row. Please wait a few minutes.',
            ),
          ),
        );
      }
      return { status: 200, outcome: 'rate_limited' };
    }
    this.perChat.record(chatKey);
    this.perChannel.record(channel.id);

    // Повтор Telegram обновления, обработанного без журнала, — второго ответа нет.
    const seenKey = `${channel.id}:${updateId}`;
    if (this.seen.has(seenKey)) return { status: 200, outcome: 'duplicate' };
    const remember = () => {
      this.seen.add(seenKey);
      if (this.seen.size > SEEN_UPDATES) this.seen.delete(this.seen.values().next().value!);
    };
    const known = await this.deps.chats.get(channel.id, chatId);

    // «Поделиться номером» вне диалога заявки — клиент назвал свой номер.
    const content =
      typeof message.text === 'string'
        ? message.text.trim()
        : known?.leadStep
          ? ''
          : (ownPhone(message) ?? '');

    // «/start» — новый диалог и приветствие, без модели и без обращения; диалог заявки сбрасывается.
    if (/^\/start(?:@\w+)?(?:\s|$)/i.test(content)) {
      const conversation = await bots.newConversation(solution, `tg:${chatId}`);
      await this.deps.chats.upsert(channel.id, chatId, conversation.id);
      await this.deps.chats.setLead(channel.id, chatId, null);
      remember();
      if (
        content.split(/\s+/)[1] === SITE_LEAD_START &&
        this.deps.siteLeads?.openTo(channel.userId)
      ) {
        const hello = text(
          language,
          `Здравствуйте! Вы оставили заявку на сайте — продолжим здесь. Нажмите «${SHARE_PHONE.ru}», чтобы я нашёл вашу заявку. Или просто задайте вопрос.`,
          `Hello! You left a request on the website — let us continue here. Tap "${SHARE_PHONE.en}" so that I can find it. Or just ask a question.`,
        );
        const share = { text: SHARE_PHONE[language], requestContact: true as const };
        this.background(this.sendPlain(channel, chatId, hello, [share, ...mainKeyboard]));
        return { status: 200, outcome: 'replied_without_model' };
      }
      const greeting =
        bot.greeting.trim() ||
        text(language, 'Здравствуйте! Чем помочь?', 'Hello! How can I help?');
      this.background(this.sendPlain(channel, chatId, greeting, mainKeyboard));
      return { status: 200, outcome: 'replied_without_model' };
    }

    // Разговор ведёт владелец («Ответить самому», docs/OWNER_TAKEOVER.md, 5): диалог заявки
    // прерывается — дальше текст клиента читает человек.
    const current = known ? await bots.getConversation(solution, known.conversationId) : null;
    if (known?.leadStep && current && bots.isHumanReplying(current)) {
      await this.deps.chats.setLead(channel.id, chatId, null);
      known.leadStep = null;
    }

    // Диалог заявки (раздел 4): вопросы формы — без модели и без обращения.
    if (known?.leadStep) {
      const outcome = await this.leadStep(
        channel,
        solution,
        known,
        message,
        language,
        mainKeyboard,
      );
      // Не имя, а вопрос: диалог заявки закрыт, сообщение — обычный вопрос (ниже, через журнал).
      if (outcome !== 'not_a_name') {
        remember();
        return { status: 200, outcome };
      }
    }
    if (content === LEAVE_REQUEST.ru || content === LEAVE_REQUEST.en) {
      const conversation =
        (known && (await bots.getConversation(solution, known.conversationId))) ??
        (await bots.newConversation(solution, `tg:${chatId}`));
      await this.deps.chats.upsert(channel.id, chatId, conversation.id);
      await this.startLead(channel, chatId, language);
      remember();
      return { status: 200, outcome: 'lead_step' };
    }

    // Не текст (фото, голос, файл, стикер) — вежливо, без модели и без обращения.
    if (!content) {
      remember();
      this.background(
        this.sendPlain(
          channel,
          chatId,
          text(
            language,
            'Я понимаю только текст. Напишите, пожалуйста, словами.',
            'I can only read text. Please write your question in words.',
          ),
        ),
      );
      return { status: 200, outcome: 'replied_without_model' };
    }

    // Текущий разговор чата (или новый); сообщение клиента — до записи в журнал и `200`.
    let conversation: BotConversation | null = current;
    if (!conversation) conversation = await bots.newConversation(solution, `tg:${chatId}`);
    // Клиент написал — значит, бот не заблокирован: отметка снимается (раздел 8).
    await this.deps.chats.upsert(channel.id, chatId, conversation.id);

    // Номер подтвердил Telegram: по нему находим заявку с сайта. До ответа агента — он сразу спросит.
    const shared = ownPhone(message);
    if (shared && this.deps.siteLeads?.openTo(channel.userId)) {
      await this.deps.siteLeads.link({
        userId: channel.userId,
        agentId: solution.id,
        conversationId: conversation.id,
        phone: shared,
      });
    }

    const executionId = `exec_${randomUUID()}`;
    const messageId = randomUUID();
    const truncated = content.length > BOT_LIMITS.message;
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
        idempotencyKey: `tg:${channel.id}:${updateId}`,
        inputMeta: { channel: 'telegram', messageId, chars: content.length, truncated },
        traceId: executionId,
      });
    } catch (error) {
      this.log(`[telegram-channel] канал ${channel.id}: приём не записан (${errorCode(error)})`);
      return { status: 500 };
    }
    if (accepted.duplicate) return { status: 200, outcome: 'duplicate' };
    try {
      await bots.saveChannelMessage(
        solution,
        conversation,
        truncated ? `${content.slice(0, BOT_LIMITS.message)}…` : content,
        messageId,
      );
    } catch (error) {
      // Сообщение не сохранилось — приём отменяется: повтор Telegram примет его заново.
      await journal.discard(executionId, channel.userId).catch(() => undefined);
      this.log(
        `[telegram-channel] канал ${channel.id}: сообщение не сохранено (${errorCode(error)})`,
      );
      return { status: 500 };
    }
    if (this.deps.autoProcess === false) return { status: 200, outcome: 'accepted' };
    this.background(
      this.process({
        id: executionId,
        userId: channel.userId,
        solutionId: solution.id,
        solutionVersion: solution.activeVersion ?? solution.currentVersion,
        triggerRef: `conversation:${conversation.id}`,
        idempotencyKey: `tg:${channel.id}:${updateId}`,
        inputMeta: { messageId },
        queuedAt: new Date().toISOString(),
      }),
    );
    return { status: 200, outcome: 'accepted' };
  }

  private async languageOf(bots: BotService, solution: Solution): Promise<Language> {
    return (await bots.channelLanguage(solution)) ?? 'ru';
  }

  /**
   * Обработка принятого исполнения: взять (один раз), ответить тем же путём, что на странице бота,
   * отправить, закрыть исполнение (если его не закрыл путь платформы).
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
        outputMeta: { channel: 'telegram', steps: 0 },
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
    const conversation = await bots.getConversation(solution, conversationId);
    const userMessage = conversation
      ? await bots.findMessage(solution, conversationId, messageId)
      : null;
    if (!conversation || !userMessage) {
      await fail('message_missing');
      return;
    }

    const reply = await bots.channelReply({
      solution,
      conversation,
      userMessage,
      executionId: execution.id,
      triggerRef: execution.triggerRef,
    });
    // Разговор ведёт владелец: агент молчит, исполнение — без ответа и без обращения.
    if (reply.skipped) {
      if (!reply.journaled) {
        await journal.finish(execution.id, execution.userId, {
          status: 'cancelled',
          stopReason: 'cancelled',
          costUsd: reply.costUsd,
          creditsUsd: reply.creditsUsd,
          outputMeta: { channel: 'telegram', steps: 0, skipped: 'owner_takeover' },
          error: null,
        });
      }
      return;
    }
    // Путь платформы закрыл исполнение сам; иначе — здесь. Обращение засчитывается, только если
    // модель вызывалась и ответила (platform/request-count.ts).
    if (!reply.journaled) {
      await journal.finish(execution.id, execution.userId, {
        status: reply.errorCode ? 'failed' : 'succeeded',
        stopReason: reply.errorCode ? 'error' : 'answer',
        costUsd: reply.costUsd,
        creditsUsd: reply.creditsUsd,
        outputMeta: {
          channel: 'telegram',
          steps: reply.modelCalled ? 1 : 0,
          chars: reply.text.length,
          offerContact: reply.offerContact,
          // На тарифе суточный потолок считает стоимость ответа (platform/bot-spend.ts).
          funding: reply.funding,
        },
        error: reply.errorCode ? { code: reply.errorCode } : null,
      });
    }
    // «Черновик»: ответ ждёт владельца — клиенту только «Ответ проверяет сотрудник» (раз в час).
    if (reply.awaitingReview) {
      if (reply.text) await this.deliver(journal, execution, channel, chat.chatId, reply, solution);
      return;
    }
    const sent = await this.deliver(journal, execution, channel, chat.chatId, reply, solution);
    // Нужен человек (модель, режим заявок, выключенный агент): диалог заявки — сразу за ответом.
    if (sent && reply.offerContact) await this.startLead(channel, chat.chatId, reply.language);
  }

  /** Диалог заявки: первый вопрос — имя. */
  private async startLead(channel: TelegramChannel, chatId: number, language: Language) {
    await this.deps.chats.setLead(channel.id, chatId, 'name');
    this.background(
      this.sendPlain(
        channel,
        chatId,
        text(
          language,
          'Оставьте контакт — вам ответят. Как к вам обращаться?',
          'Leave your contact and you will get a reply. What is your name?',
        ),
        [NO_THANKS[language]],
      ),
    );
  }

  /**
   * Шаг диалога заявки (раздел 4): имя → телефон или @ник («Поделиться номером» — только свой
   * номер) → заявка тем же путём, что форма страницы бота. «Нет, спасибо» — ничего не сохраняется.
   */
  private async leadStep(
    channel: TelegramChannel,
    solution: Solution,
    chat: TelegramChat,
    message: NonNullable<Update['message']>,
    language: Language,
    mainKeyboard: string[],
  ): Promise<'lead_step' | 'lead_created' | 'not_a_name'> {
    const bots = this.deps.bots()!;
    const reply = (body: string, keyboard: ReplyKeyboard) =>
      this.background(this.sendPlain(channel, chat.chatId, body, keyboard));
    const content = typeof message.text === 'string' ? message.text.trim() : '';
    if (content === NO_THANKS.ru || content === NO_THANKS.en) {
      await this.deps.chats.setLead(channel.id, chat.chatId, null);
      reply(
        text(
          language,
          `Хорошо. Если понадобится — нажмите «${LEAVE_REQUEST.ru}».`,
          `All right. If you need it, tap "${LEAVE_REQUEST.en}".`,
        ),
        mainKeyboard,
      );
      return 'lead_step';
    }
    if (chat.leadStep === 'name') {
      // Диалог мог начаться сам (модель предложила контакт), а клиент просто задаёт следующий вопрос
      // («а доставка есть?»): это не имя — диалог закрывается, на вопрос отвечает агент.
      if (content && !looksLikeName(content)) {
        await this.deps.chats.setLead(channel.id, chat.chatId, null);
        return 'not_a_name';
      }
      if (!content) {
        reply(text(language, 'Напишите, пожалуйста, имя словами.', 'Please type your name.'), [
          NO_THANKS[language],
        ]);
        return 'lead_step';
      }
      await this.deps.chats.setLead(
        channel.id,
        chat.chatId,
        'contact',
        content.slice(0, BOT_LIMITS.leadName),
      );
      const username =
        typeof message.from?.username === 'string' && /^\w{5,32}$/.test(message.from.username)
          ? `@${message.from.username}`
          : null;
      reply(
        text(
          language,
          'Телефон или @ник в Telegram для связи:',
          'Your phone number or Telegram @username:',
        ),
        [
          { text: SHARE_PHONE[language], requestContact: true },
          ...(username ? [username] : []),
          NO_THANKS[language],
        ],
      );
      return 'lead_step';
    }

    // Шаг «контакт»: номер из «Поделиться номером» (только свой) или текст.
    const contact = (ownPhone(message) ?? content).slice(0, BOT_LIMITS.leadContact);
    if (!contact) {
      reply(
        text(
          language,
          `Напишите телефон или @ник, или нажмите «${SHARE_PHONE.ru}».`,
          `Type your phone or @username, or tap "${SHARE_PHONE.en}".`,
        ),
        [{ text: SHARE_PHONE[language], requestContact: true }, NO_THANKS[language]],
      );
      return 'lead_step';
    }
    await this.deps.chats.setLead(channel.id, chat.chatId, null);
    if (this.leadsPerChat.hit(`${channel.id}:${chat.chatId}`)) {
      reply(
        text(
          language,
          'Заявок отсюда сейчас уже много. Попробуйте, пожалуйста, позже.',
          'Too many requests from this chat right now. Please try again later.',
        ),
        mainKeyboard,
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
      mainKeyboard,
    );
    return 'lead_created';
  }

  /**
   * Отправка ответа — шаг журнала `telegram_send` (не больше одной отправки на исполнение). `true` —
   * ответ доставлен.
   */
  private async deliver(
    journal: ExecutionJournal,
    execution: QueuedExecution,
    channel: TelegramChannel,
    chatId: number,
    answer: ChannelReply,
    solution: Solution,
  ): Promise<boolean> {
    const reply = answer.text;
    const reserved = await journal.reserveEffect(
      execution.id,
      execution.userId,
      TELEGRAM_SEND_STEP,
      'telegram.send_message',
      `legacy_bot_enablement:${solution.id}`,
    );
    if (reserved === 'exists') return false;
    const outcome = await this.send(channel, chatId, reply, [
      ...(solution.bot?.quickReplies ?? []),
      LEAVE_REQUEST[answer.language],
    ]);
    await journal.finishEffect(
      execution.id,
      execution.userId,
      TELEGRAM_SEND_STEP,
      outcome === 'sent' ? 'committed' : 'failed',
      { outcome, chars: reply.length },
    );
    return outcome === 'sent';
  }

  /** Ответ без модели и без журнала («/start», «понимаю только текст»). */
  private async sendPlain(
    channel: TelegramChannel,
    chatId: number,
    reply: string,
    keyboard: ReplyKeyboard = null,
  ): Promise<void> {
    await this.send(channel, chatId, reply, keyboard);
  }

  /**
   * Отправка с разбором ответа Telegram (раздел 8): 403 — этот чат заблокировал бота (отметка, канал
   * не трогается); 401 — токен больше не действует (`token_invalid`); 429 — одна попытка после
   * `retry_after`; сетевая ошибка — исход неизвестен, повтора нет (клиент не получит два ответа).
   */
  private async send(
    channel: TelegramChannel,
    chatId: number,
    reply: string,
    keyboard: ReplyKeyboard,
  ): Promise<string> {
    const token = this.deps.channels.tokenOf(channel.id);
    if (!token) return 'no_token';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await sendBotMessage(token, { chatId, text: reply, keyboard }, this.fetchImpl);
        await this.deps.channels.markOk(channel.id);
        return 'sent';
      } catch (error) {
        const code = errorCode(error);
        if (code === 'too_many_requests' && attempt === 0) {
          const wait = (error as TelegramBotApiError).retryAfter ?? 1;
          await this.sleep(Math.min(wait, MAX_RETRY_AFTER_S) * 1000);
          continue;
        }
        if (code === 'forbidden') {
          await this.deps.chats.markBlocked(channel.id, chatId);
        } else if (code === 'unauthorized') {
          if (await this.deps.channels.markTokenInvalid(channel.id, 'unauthorized')) {
            this.log(`[telegram-channel] канал ${channel.id}: токен больше не действует`);
            this.notify(channel, 'unauthorized');
          }
        } else {
          this.log(`[telegram-channel] канал ${channel.id}: ответ не отправлен (${code})`);
        }
        return code;
      }
    }
    return 'too_many_requests';
  }

  /**
   * Обход: принятые и не взятые исполнения канала (процесс перезапустился между `200` и обработкой)
   * доводятся; старше суток — закрываются без ответа.
   */
  /** Уведомление владельцу — в фоне: обработка сообщения его не ждёт. */
  private notify(channel: TelegramChannel, code: BrokenChannelCode): void {
    if (!this.deps.notifyBroken) return;
    this.background(this.deps.notifyBroken(channel, code));
  }

  /** Когда канал проверялся последний раз (память процесса; после перезапуска — заново). */
  private readonly webhookCheckedAt = new Map<string, number>();

  /**
   * Суточная проверка (раздел 8): у подключённых каналов вебхук смотрит на наш адрес. Чужой адрес —
   * `token_invalid` с кодом `webhook_taken`, пустой — `webhook_removed`, 401 — `unauthorized`; в каждом
   * случае одно уведомление владельцу. Сеть или Telegram не ответили — попытка в следующий раз.
   */
  async checkWebhooks(now: number = Date.now()): Promise<number> {
    const webhookUrl = this.deps.webhookUrl;
    if (!webhookUrl) return 0;
    let broken = 0;
    for (const channel of this.deps.channels.list()) {
      if (channel.status !== 'connected') continue;
      if (this.deps.enabledFor && !this.deps.enabledFor(channel.userId)) continue;
      const last = this.webhookCheckedAt.get(channel.id);
      if (last !== undefined && now - last < WEBHOOK_CHECK_MS) continue;
      const token = this.deps.channels.tokenOf(channel.id);
      if (!token) continue;
      let code: BrokenChannelCode | null = null;
      try {
        const { url } = await getBotWebhookInfo(token, this.fetchImpl);
        if (!url) code = 'webhook_removed';
        else if (url !== webhookUrl(channel.id)) code = 'webhook_taken';
      } catch (error) {
        if (errorCode(error) === 'unauthorized') code = 'unauthorized';
        else {
          this.log(
            `[telegram-channel] канал ${channel.id}: проверка вебхука не удалась (${errorCode(error)})`,
          );
          continue;
        }
      }
      this.webhookCheckedAt.set(channel.id, now);
      if (!code) continue;
      if (await this.deps.channels.markTokenInvalid(channel.id, code)) {
        this.log(`[telegram-channel] канал ${channel.id}: ${code}`);
        this.notify(channel, code);
        broken += 1;
      }
    }
    return broken;
  }

  async sweep(limit = 20): Promise<number> {
    const journal = this.deps.journal();
    if (!journal) return 0;
    const queued = await journal.listQueued({
      triggerKind: 'channel_event',
      olderThanMs: SWEEP_AFTER_MS,
      limit,
      keyPrefix: 'tg:',
    });
    let handled = 0;
    for (const execution of queued) {
      if (!execution.idempotencyKey?.startsWith('tg:')) continue;
      if (this.deps.enabledFor && !this.deps.enabledFor(execution.userId)) continue;
      if (Date.now() - Date.parse(execution.queuedAt) > STALE_EVENT_MS) {
        await journal.cancelQueued(execution.id, execution.userId, 'stale_event');
        continue;
      }
      await this.process(execution).catch((error: unknown) => {
        this.log(`[telegram-channel] обход: ${execution.id} не доведён (${errorCode(error)})`);
      });
      handled += 1;
    }
    return handled;
  }
}

/**
 * Похоже ли на имя в ответ на «Как к вам обращаться?»: без «?», не больше 4 слов и 40 знаков.
 * Иначе это вопрос или рассказ — его обрабатывает агент.
 */
export function looksLikeName(content: string): boolean {
  const text = content.trim();
  return !text.includes('?') && text.length <= 40 && text.split(/\s+/).length <= 4;
}

/** Только код ошибки: ни текста Telegram, ни адреса (в нём токен). */
function errorCode(error: unknown): string {
  if (error instanceof TelegramBotApiError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error';
}

let sweepTimer: NodeJS.Timeout | null = null;

/**
 * Обход каналов Telegram на сервере: первый — через 10 с после старта (хранилища успевают
 * подключиться к базе), дальше раз в минуту. Только с журналом в Postgres: в памяти после
 * перезапуска доводить нечего.
 */
export function startTelegramChannelSweep(
  runtime: TelegramChannelRuntime,
  stores: () => { journal?: ExecutionJournal | null } | null,
  intervalMs = SWEEP_AFTER_MS,
): void {
  if (sweepTimer) return;
  const run = () => {
    // Суточная проверка вебхуков — от журнала не зависит.
    void runtime.checkWebhooks().catch((error: unknown) => {
      console.error(`[telegram-channel] проверка вебхуков упала: ${errorCode(error)}`);
    });
    if (!(stores()?.journal instanceof PostgresExecutionJournal)) return;
    void runtime.sweep().catch((error: unknown) => {
      console.error(`[telegram-channel] обход упал: ${errorCode(error)}`);
    });
  };
  setTimeout(run, 10_000).unref();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref();
}
