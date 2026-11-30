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
import type { BotService } from '../builder/bot-service.js';
import { BOT_LIMITS } from '../builder/bot-service.js';
import type { BotConversation, Solution } from '../builder/types.js';
import type { Language } from '../types.js';
import {
  PostgresExecutionJournal,
  type ExecutionJournal,
  type QueuedExecution,
} from '../platform/journal.js';
import { TelegramBotApiError, sendBotMessage, type ReplyKeyboard } from './bot-api.js';
import type { TelegramChannel, TelegramChannelStore } from './channel-store.js';
import type { TelegramChatStore } from './chat-store.js';

export const TELEGRAM_SEND_STEP = 'telegram_send';
/** Принятое и не взятое дольше этого — его доводит обход (живой обработчик берёт сразу). */
export const SWEEP_AFTER_MS = 60_000;
/** Принятое событие старше суток закрывается без ответа (раздел 3). */
export const STALE_EVENT_MS = 24 * 60 * 60 * 1000;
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
  /** `false` — после `200` обработка не запускается (тесты: процесс «умер» до обработки). */
  autoProcess?: boolean;
}

/** Обновление Telegram — только нужные поля; остальное не читается. */
interface Update {
  update_id?: unknown;
  message?: {
    message_id?: unknown;
    text?: unknown;
    chat?: { id?: unknown; type?: unknown };
  };
}

export type ReceiveResult =
  | { status: 200; outcome: 'ignored' | 'duplicate' | 'accepted' | 'replied_without_model' }
  | { status: 401 }
  | { status: 500 };

const text = (language: Language, ru: string, en: string) => (language === 'en' ? en : ru);

export class TelegramChannelRuntime {
  private readonly fetchImpl: typeof fetch;
  private readonly log: (message: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Идущие обработки (тесты ждут их). */
  readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: TelegramChannelRuntimeDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.log = deps.log ?? ((message) => console.warn(message));
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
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
    const language = solution.bot ? await this.languageOf(bots, solution) : 'ru';

    // Не текст (фото, голос, файл, стикер) — вежливо, без модели и без обращения.
    if (typeof message.text !== 'string' || !message.text.trim()) {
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
    const content = message.text.trim();

    // «/start» — новый диалог и приветствие, без модели и без обращения.
    if (/^\/start(?:@\w+)?(?:\s|$)/i.test(content)) {
      const conversation = await bots.newConversation(solution, `tg:${chatId}`);
      await this.deps.chats.upsert(channel.id, chatId, conversation.id);
      const greeting =
        solution.bot.greeting.trim() ||
        text(language, 'Здравствуйте! Чем помочь?', 'Hello! How can I help?');
      this.background(this.sendPlain(channel, chatId, greeting, solution.bot.quickReplies));
      return { status: 200, outcome: 'replied_without_model' };
    }

    // Текущий разговор чата (или новый); сообщение клиента — до записи в журнал и `200`.
    const known = await this.deps.chats.get(channel.id, chatId);
    let conversation: BotConversation | null = known
      ? await bots.getConversation(solution, known.conversationId)
      : null;
    if (!conversation) conversation = await bots.newConversation(solution, `tg:${chatId}`);
    // Клиент написал — значит, бот не заблокирован: отметка снимается (раздел 8).
    await this.deps.chats.upsert(channel.id, chatId, conversation.id);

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
        },
        error: reply.errorCode ? { code: reply.errorCode } : null,
      });
    }
    await this.deliver(journal, execution, channel, chat.chatId, reply.text, solution);
  }

  /** Отправка ответа — шаг журнала `telegram_send` (не больше одной отправки на исполнение). */
  private async deliver(
    journal: ExecutionJournal,
    execution: QueuedExecution,
    channel: TelegramChannel,
    chatId: number,
    reply: string,
    solution: Solution,
  ): Promise<void> {
    const reserved = await journal.reserveEffect(
      execution.id,
      execution.userId,
      TELEGRAM_SEND_STEP,
      'telegram.send_message',
      `legacy_bot_enablement:${solution.id}`,
    );
    if (reserved === 'exists') return;
    const outcome = await this.send(channel, chatId, reply, solution.bot?.quickReplies ?? null);
    await journal.finishEffect(
      execution.id,
      execution.userId,
      TELEGRAM_SEND_STEP,
      outcome === 'sent' ? 'committed' : 'failed',
      { outcome, chars: reply.length },
    );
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
  async sweep(limit = 20): Promise<number> {
    const journal = this.deps.journal();
    if (!journal) return 0;
    const queued = await journal.listQueued({
      triggerKind: 'channel_event',
      olderThanMs: SWEEP_AFTER_MS,
      limit,
    });
    let handled = 0;
    for (const execution of queued) {
      if (!execution.idempotencyKey?.startsWith('tg:')) continue;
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
    if (!(stores()?.journal instanceof PostgresExecutionJournal)) return;
    void runtime.sweep().catch((error: unknown) => {
      console.error(`[telegram-channel] обход упал: ${errorCode(error)}`);
    });
  };
  setTimeout(run, 10_000).unref();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref();
}
