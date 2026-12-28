/**
 * Telegram Business, шаг 1c-2a (docs/PRODUCT_V2.md, 1.4–1.6): сообщения клиентов в личных чатах
 * владельца → разговор Ketner → черновик ответа владельцу → после «Отправить» ответ уходит клиенту
 * от имени владельца (`sendMessage` с `business_connection_id`).
 *
 * По умолчанию «Черновик»: без решения владельца клиенту ничего не уходит. Истёкший черновик клиенту
 * ничего не шлёт; «Ответ проверяет сотрудник» и автоматические фразы бота в личный чат не отправляются
 * (молчание владельца лучше чужой фразы, 1.6).
 *
 * Режим «Сам» (шаг 1d): при выключателе `TELEGRAM_BUSINESS_AUTO` ответ агента уходит сразу — тем же
 * `notifyCustomer` (подпись, окно, право), шаг журнала `telegram_business_send` (повтор обработки
 * второго сообщения клиенту не шлёт). Не ответ модели (потолок, тариф, сбой) — тишина, как раньше.
 * Сверх частоты «Сам» (6 ответов на чат за 10 минут, 60 на подключение за час), без права отвечать или
 * при выключенном выключателе — черновик.
 *
 * Порядок приёма (как в канале Telegram, docs/TELEGRAM_CHANNEL.md, раздел 3):
 * 1. подключение действующее, агент выбран, режим не «Выкл.»; чат личный;
 * 2. сообщение самого владельца (`from.id` = владелец подключения, не от бота и не автоответ
 *    Telegram) — только время: агент молчит в этом чате 30 минут;
 * 3. клиент: время последнего входящего (окно 24 часа); чат исключён или владелец писал сам меньше
 *    30 минут назад — тишина; не текст — тишина; ограничения частоты — тишина;
 * 4. новый чат (разговора ещё нет) — проверка «личное» моделью (шаг 1c-2b,
 *    builder/personal-check.ts): «личное» — чат исключается, текст не сохраняется; «не понять» или
 *    сбой — ничего не сохраняется, следующее сообщение проверяется снова;
 * 5. разговор чата (или новый, visitor_id `tgb:<chat_id>`), исполнение `queued` с ключом
 *    `tgb:<подключение>:<update_id>` (повтор Telegram второго черновика не даёт), сообщение клиента;
 * 6. обработка в фоне: `BotService.channelReply` (черновик и кнопки владельцу — тем же путём, что у
 *    сайта и канала Telegram). Обход раз в минуту доводит принятые и не взятые исполнения.
 *
 * Доставка (`notifyCustomer`): только действующему подключению этого агента, с правом `can_reply`,
 * в окне 24 часа после последнего сообщения клиента. Первый ответ агента в чате — с подписью
 * «— ИИ-помощник <агент>» (решение владельца 19.12.2026); ответ, исправленный владельцем, — без неё.
 *
 * Модели — без обучения на запросах (ai/no-training.ts), как у почты и WhatsApp: это личная переписка
 * владельца, и до проверки «личное» в неё попадают и письма близких.
 *
 * В журнал — только короткий id подключения и коды: ни текста, ни имён, ни id чатов.
 */

import { createHash, randomUUID } from 'node:crypto';
import { withNoTraining } from '../ai/no-training.js';
import { BOT_LIMITS, type BotService } from '../builder/bot-service.js';
import type { BotConversation } from '../builder/types.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import {
  PostgresExecutionJournal,
  type ExecutionJournal,
  type QueuedExecution,
} from '../platform/journal.js';
import type { TelegramBusinessChat, TelegramBusinessChatStore } from './business-chat-store.js';
import type { TelegramBusinessMessage } from './business-observer.js';
import type { BusinessConnection, BusinessConnectionStore } from './business-store.js';

/** Владелец написал сам — агент молчит в этом чате столько (1.6, п. 5; как «Ответить самому»). */
export const OWNER_PAUSE_MS = 30 * 60_000;
/** Окно Telegram: отвечать можно, пока последнее сообщение клиента не старше суток (1.2, п. 5). */
export const REPLY_WINDOW_MS = 24 * 60 * 60_000;
/** Принятое и не взятое дольше этого — его доводит обход. */
export const BUSINESS_SWEEP_AFTER_MS = 60_000;
/** Принятое событие старше суток закрывается без ответа. */
const STALE_EVENT_MS = 24 * 60 * 60_000;

/** Ограничения частоты: окно 10 минут, без ответа клиенту (в личном чате бот не пишет сам). */
const RATE_WINDOW_MS = 10 * 60_000;
const PER_CHAT_MESSAGES = 20;
const PER_CONNECTION_MESSAGES = 300;
/** Проверок «личное» на подключение за окно (каждая — вызов модели за счёт Ketner). */
const PER_CONNECTION_CHECKS = 60;
/** «Сам»: ответов без владельца на чат за 10 минут и на подключение за час; сверх — черновик. */
export const AUTO_PER_CHAT = 6;
export const AUTO_PER_CONNECTION = 60;
const AUTO_CONNECTION_WINDOW_MS = 60 * 60_000;
/** Шаг журнала: ответ агента в режиме «Сам» отправлен клиенту (один раз на исполнение). */
const BUSINESS_SEND_STEP = 'telegram_business_send';

/** Подпись первого ответа агента в чате (решение владельца 19.12.2026, раздел 7, п. 1). */
export function aiSignature(agentName: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = agentName.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
  const name = flat.replace(/\s+/g, ' ').trim().slice(0, 60);
  return name ? `— ИИ-помощник ${name}` : '— ИИ-помощник';
}

export type BusinessMessageOutcome =
  | 'no_agent'
  | 'not_private'
  | 'owner_message'
  | 'ignored_chat'
  | 'owner_active'
  | 'not_text'
  | 'rate_limited'
  | 'personal'
  | 'unsure'
  | 'check_failed'
  | 'unavailable'
  | 'duplicate'
  | 'accepted'
  | 'failed';

export type BusinessDelivery =
  | 'sent'
  /** Ответ на `check`: написать можно, ничего не отправлено. */
  | 'can_send'
  | 'no_channel'
  | 'no_rights'
  | 'outside_window'
  | 'ignored'
  | 'needs_owner'
  | 'error';

export interface BusinessRepliesDeps {
  connections: () => BusinessConnectionStore | null;
  chats: () => TelegramBusinessChatStore | null;
  bots: () => BotService | null;
  journal: () => ExecutionJournal | null;
  /** `sendMessage` от имени владельца (простой текст); `false` — Telegram не принял. */
  send: (connectionId: string, chatId: number, text: string) => Promise<boolean>;
  log?: (line: string) => void;
  now?: () => number;
  /** `false` — после приёма обработка не запускается (тесты: процесс «умер» до обработки). */
  autoProcess?: boolean;
  /** Пауза перед повтором проверки «личное» (тесты — без ожидания). */
  sleep?: (ms: number) => Promise<void>;
  /** Выключатель режима «Сам» (`TELEGRAM_BUSINESS_AUTO`); нет — выключен. */
  autoEnabled?: () => boolean;
}

/** Повторы проверки «личное», когда у владельца уже идёт другой вызов модели (лимит параллельности). */
const CHECK_RETRIES = 2;
const CHECK_RETRY_MS = 2_000;

const shortId = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 8);

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error';
}

export class BusinessReplies {
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly perChat: RateLimiter;
  private readonly perConnection: RateLimiter;
  private readonly checks: RateLimiter;
  private readonly autoPerChat: RateLimiter;
  private readonly autoPerConnection: RateLimiter;
  /** Идущие обработки (тесты ждут их). */
  readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: BusinessRepliesDeps) {
    this.log = deps.log ?? ((line) => console.log(line));
    this.now = deps.now ?? Date.now;
    this.perChat = new RateLimiter(RATE_WINDOW_MS, PER_CHAT_MESSAGES, this.now);
    this.perConnection = new RateLimiter(RATE_WINDOW_MS, PER_CONNECTION_MESSAGES, this.now);
    this.checks = new RateLimiter(RATE_WINDOW_MS, PER_CONNECTION_CHECKS, this.now);
    this.autoPerChat = new RateLimiter(RATE_WINDOW_MS, AUTO_PER_CHAT, this.now);
    this.autoPerConnection = new RateLimiter(
      AUTO_CONNECTION_WINDOW_MS,
      AUTO_PER_CONNECTION,
      this.now,
    );
  }

  /**
   * Отвечать ли в этом чате сразу («Сам»): режим подключения, выключатель, право отвечать и частота.
   * Иначе — черновик.
   */
  private autoSend(connection: BusinessConnection, chatId: number): boolean {
    if (connection.mode !== 'auto') return false;
    if (!(this.deps.autoEnabled?.() ?? false) || !connection.canReply) return false;
    const chatKey = `${connection.id}:${chatId}`;
    if (this.autoPerChat.isLimited(chatKey) || this.autoPerConnection.isLimited(connection.id)) {
      this.log(`[telegram-business] ${shortId(connection.id)}: «Сам» — частота, черновик`);
      return false;
    }
    return true;
  }

  /** Можно ли писать клиенту без решения владельца: «Сам», выключатель, владелец не в разговоре. */
  private alone(connection: BusinessConnection, chat: TelegramBusinessChat): boolean {
    if (connection.mode !== 'auto' || !(this.deps.autoEnabled?.() ?? false)) return false;
    return !chat.ownerOutboundAt || this.now() - Date.parse(chat.ownerOutboundAt) >= OWNER_PAUSE_MS;
  }

  /** Все фоновые обработки завершились (тесты). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private background(work: Promise<void>): void {
    const tracked = work.catch((error: unknown) => {
      this.log(`[telegram-business] обработка упала: ${errorCode(error)}`);
    });
    this.pending.add(tracked);
    void tracked.finally(() => this.pending.delete(tracked));
  }

  /** Новое сообщение в чате владельца (`business_message`). Ошибки — в журнал, не наружу. */
  async onMessage(
    updateId: number,
    message: TelegramBusinessMessage,
  ): Promise<BusinessMessageOutcome> {
    try {
      return await this.receive(updateId, message);
    } catch (error) {
      this.log(`[telegram-business] сообщение не принято: ${errorCode(error)}`);
      return 'failed';
    }
  }

  private async receive(
    updateId: number,
    message: TelegramBusinessMessage,
  ): Promise<BusinessMessageOutcome> {
    const connections = this.deps.connections();
    const chats = this.deps.chats();
    const connectionId = message.business_connection_id;
    if (!connections || !chats || !connectionId) return 'unavailable';
    const connection = await connections.get(connectionId);
    if (
      !connection ||
      connection.status !== 'connected' ||
      !connection.userId ||
      !connection.solutionId ||
      connection.mode === 'off'
    ) {
      return 'no_agent';
    }
    const chatId = Number(message.chat.id);
    if (message.chat.type !== 'private' || !Number.isSafeInteger(chatId) || chatId <= 0) {
      return 'not_private';
    }
    const at = new Date(this.now()).toISOString();
    if (message.from?.id === connection.tgUserId) {
      // Ответ, отправленный ботом от имени владельца, и автоответ Telegram «нет в сети» — не сам
      // владелец: паузы нет.
      if (!message.sender_business_bot && !message.is_from_offline) {
        await chats.noteOwnerOutbound(connection.id, chatId, at);
        const own = await chats.get(connection.id, chatId);
        if (own?.conversationId) {
          await this.deps.bots()?.noteOwnerWrote(connection.solutionId, own.conversationId);
        }
      }
      return 'owner_message';
    }
    const chat = await chats.noteInbound(connection.id, chatId, at);
    const content = typeof message.text === 'string' ? message.text.trim() : '';
    // «Не пишите» действует и тогда, когда агент молчит (владелец отвечает сам, частота).
    if (chat.conversationId && content) {
      const { solutionId } = connection;
      await this.deps.bots()?.noteSalesInbound(solutionId, chat.conversationId, content);
    }
    if (chat.ignoredAt) return 'ignored_chat';
    if (chat.ownerOutboundAt && this.now() - Date.parse(chat.ownerOutboundAt) < OWNER_PAUSE_MS) {
      return 'owner_active';
    }
    if (!content) return 'not_text';
    const chatKey = `${connection.id}:${chatId}`;
    if (this.perChat.isLimited(chatKey) || this.perConnection.isLimited(connection.id)) {
      return 'rate_limited';
    }
    this.perChat.record(chatKey);
    this.perConnection.record(connection.id);

    const bots = this.deps.bots();
    const journal = this.deps.journal();
    if (!bots || !journal) return 'unavailable';
    const solution = await bots.channelBot(connection.solutionId, connection.userId);
    if (!solution?.bot) return 'no_agent';

    // Новый чат: сначала проверка «личное» (1.6, п. 2). Чат, за который агент уже взялся, не
    // проверяется — в том числе после смены агента.
    if (!chat.conversationId) {
      if (this.checks.isLimited(connection.id)) return 'rate_limited';
      this.checks.record(connection.id);
      let checked = await bots.checkBusinessChat(solution, content, `tgb-check-${randomUUID()}`);
      // Владелец на тарифе с одним вызовом за раз: пока пишется черновик другого чата, проверка
      // получает `concurrency_limit` — подождать и повторить, а не терять сообщение клиента.
      for (let retry = 1; retry <= CHECK_RETRIES && checked.code === 'concurrency_limit'; retry++) {
        await (this.deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))))(
          CHECK_RETRY_MS * retry,
        );
        checked = await bots.checkBusinessChat(solution, content, `tgb-check-${randomUUID()}`);
      }
      if (checked.verdict === 'personal') {
        await chats.ignore(connection.id, chatId, 'personal', at);
        this.log(`[telegram-business] ${shortId(connection.id)}: новый чат — личное, исключён`);
        return 'personal';
      }
      if (checked.verdict === 'unsure') return 'unsure';
      if (checked.verdict !== 'business') {
        this.log(
          `[telegram-business] ${shortId(connection.id)}: проверка «личное» не прошла (${checked.code ?? 'error'})`,
        );
        return checked.code === 'no_agent' ? 'no_agent' : 'check_failed';
      }
    }

    // Разговор чата; агент сменился (разговор другого решения) — новый.
    let conversation: BotConversation | null = chat.conversationId
      ? await bots.getConversation(solution, chat.conversationId)
      : null;
    if (!conversation) {
      conversation = await bots.newConversation(solution, `tgb:${chatId}`);
      await chats.setConversation(connection.id, chatId, conversation.id);
      await bots.noteSalesInbound(solution.id, conversation.id, content);
    }

    const executionId = `exec_${randomUUID()}`;
    const messageId = randomUUID();
    const truncated = content.length > BOT_LIMITS.message;
    const idempotencyKey = `tgb:${connection.id}:${updateId}`;
    const accepted = await journal.enqueue({
      id: executionId,
      userId: connection.userId,
      solutionId: solution.id,
      solutionVersion: solution.activeVersion ?? solution.currentVersion,
      deploymentId: null,
      triggerKind: 'channel_event',
      triggerRef: `conversation:${conversation.id}`,
      idempotencyKey,
      inputMeta: { channel: 'telegram_business', messageId, chars: content.length, truncated },
      traceId: executionId,
    });
    if (accepted.duplicate) return 'duplicate';
    try {
      await bots.saveChannelMessage(
        solution,
        conversation,
        truncated ? `${content.slice(0, BOT_LIMITS.message)}…` : content,
        messageId,
      );
    } catch (error) {
      await journal.discard(executionId, connection.userId).catch(() => undefined);
      throw error;
    }
    if (this.deps.autoProcess === false) return 'accepted';
    this.background(
      this.process({
        id: executionId,
        userId: connection.userId,
        solutionId: solution.id,
        solutionVersion: solution.activeVersion ?? solution.currentVersion,
        triggerRef: `conversation:${conversation.id}`,
        idempotencyKey,
        inputMeta: { messageId },
        queuedAt: at,
      }),
    );
    return 'accepted';
  }

  /**
   * Обработка принятого исполнения: взять (один раз), ответ агента путём `channelReply`, закрыть
   * исполнение. «Черновик» — клиенту отсюда не уходит ничего, ответ отправит владелец кнопкой;
   * «Сам» — ответ уходит сразу (шаг журнала `telegram_business_send`).
   */
  async process(execution: QueuedExecution): Promise<void> {
    const journal = this.deps.journal();
    const bots = this.deps.bots();
    const chats = this.deps.chats();
    const connections = this.deps.connections();
    if (!journal || !bots || !chats || !connections) return;
    if (!(await journal.claim(execution.id, execution.userId, null))) return;
    const finish = async (
      status: 'failed' | 'cancelled',
      code: string,
      cost: { costUsd: number; creditsUsd: number } = { costUsd: 0, creditsUsd: 0 },
    ) =>
      journal.finish(execution.id, execution.userId, {
        status,
        stopReason: status === 'failed' ? 'error' : 'cancelled',
        ...cost,
        outputMeta: {
          channel: 'telegram_business',
          steps: 0,
          ...(status === 'cancelled' ? { skipped: code } : {}),
        },
        error: status === 'failed' ? { code } : null,
      });

    const conversationId = execution.triggerRef.replace(/^conversation:/, '');
    const messageId =
      typeof execution.inputMeta.messageId === 'string' ? execution.inputMeta.messageId : '';
    const chat = await chats.byConversation(conversationId);
    const connection = chat ? await connections.get(chat.connectionId) : null;
    const solution = await bots.channelBot(execution.solutionId, execution.userId);
    if (
      !chat ||
      !connection ||
      connection.status !== 'connected' ||
      connection.solutionId !== execution.solutionId ||
      connection.mode === 'off' ||
      !solution
    ) {
      await finish('failed', 'channel_unavailable');
      return;
    }
    if (chat.ignoredAt) {
      await finish('cancelled', 'chat_ignored');
      return;
    }
    const conversation = await bots.getConversation(solution, conversationId);
    const userMessage = conversation
      ? await bots.findMessage(solution, conversationId, messageId)
      : null;
    if (!conversation || !userMessage) {
      await finish('failed', 'message_missing');
      return;
    }
    const autoSend = this.autoSend(connection, chat.chatId);
    const reply = await withNoTraining(() =>
      bots.channelReply({
        solution,
        conversation,
        userMessage,
        executionId: execution.id,
        triggerRef: execution.triggerRef,
        ...(autoSend ? { autoSend: true } : {}),
      }),
    );
    if (reply.skipped) {
      if (!reply.journaled) {
        await finish('cancelled', 'owner_takeover', {
          costUsd: reply.costUsd,
          creditsUsd: reply.creditsUsd,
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
          channel: 'telegram_business',
          steps: reply.modelCalled ? 1 : 0,
          draft: reply.awaitingReview === true,
          ...(autoSend ? { auto: true } : {}),
          funding: reply.funding,
        },
        error: reply.errorCode ? { code: reply.errorCode } : null,
      });
    }
    // «Сам»: ответ модели уходит клиенту сразу. Только настоящий ответ — фразы без модели (потолок,
    // тариф) и сбой в личный чат не отправляются.
    if (
      autoSend &&
      !reply.awaitingReview &&
      reply.modelCalled &&
      !reply.errorCode &&
      reply.messageId &&
      reply.text.trim()
    ) {
      const reserved = await journal.reserveEffect(
        execution.id,
        execution.userId,
        BUSINESS_SEND_STEP,
        'telegram_business.send_message',
        `legacy_bot_enablement:${solution.id}`,
      );
      if (reserved === 'exists') return;
      this.autoPerChat.record(`${connection.id}:${chat.chatId}`);
      this.autoPerConnection.record(connection.id);
      const delivery = await this.notifyCustomer(solution.id, conversation.visitorId, reply.text, {
        agent: true,
      });
      await journal.finishEffect(
        execution.id,
        execution.userId,
        BUSINESS_SEND_STEP,
        delivery === 'sent' ? 'committed' : 'failed',
        { outcome: delivery, chars: reply.text.length },
      );
      await bots.recordDelivery(solution, reply.messageId, delivery);
      if (delivery === 'sent') {
        await bots.noteSalesReply(solution, conversation.id, reply.text, reply.offerContact);
      }
      if (delivery !== 'sent') {
        this.log(
          `[telegram-business] ${shortId(connection.id)}: «Сам» — не отправлено (${delivery})`,
        );
      }
      return;
    }
    // Не черновик (агент выключен, потолок, ошибка модели): в личный чат автоматическая фраза не
    // уходит — владелец ответит сам.
    if (!reply.awaitingReview) {
      this.log(
        `[telegram-business] ${shortId(connection.id)}: ответа агента нет (${reply.errorCode ?? 'no_draft'})`,
      );
    }
  }

  /**
   * Сообщение клиенту от имени владельца: решение по черновику («Отправить» / «Исправить») или ответ
   * владельца из Ketner. `agent` — текст агента: первый в чате получает подпись. `automatic` —
   * владелец это сообщение не решал (напоминание о записи): уходит только в режиме «Сам» и если он не
   * пишет клиенту прямо сейчас, иначе `needs_owner`.
   */
  async notifyCustomer(
    solutionId: string,
    visitorId: string,
    text: string,
    options: { agent?: boolean; automatic?: boolean; check?: boolean } = {},
  ): Promise<BusinessDelivery> {
    const match = /^tgb:(\d{1,20})$/.exec(visitorId);
    const connections = this.deps.connections();
    const chats = this.deps.chats();
    if (!match || !connections || !chats) return 'no_channel';
    const chatId = Number(match[1]);
    // Подключение — то, где этот клиент писал (агент может отвечать в двух Telegram-аккаунтах);
    // писал в обоих — где позже.
    let connection: BusinessConnection | null = null;
    let chat: TelegramBusinessChat | null = null;
    for (const candidate of await connections.connectedForSolution(solutionId)) {
      const row = await chats.get(candidate.id, chatId);
      if (row && (!chat || (row.lastInboundAt ?? '') > (chat.lastInboundAt ?? ''))) {
        connection = candidate;
        chat = row;
      }
    }
    if (!connection || !chat || connection.mode === 'off' || !connection.userId) {
      return 'no_channel';
    }
    if (!connection.canReply) return 'no_rights';
    if (chat.ignoredAt) return 'ignored';
    if (!chat.lastInboundAt || this.now() - Date.parse(chat.lastInboundAt) >= REPLY_WINDOW_MS) {
      return 'outside_window';
    }
    if (options.automatic && !this.alone(connection, chat)) return 'needs_owner';
    if (options.check) return 'can_send';
    let body = text;
    let signedAt: string | null = null;
    if (options.agent) {
      const at = new Date(this.now()).toISOString();
      if (await chats.claimSignature(connection.id, chatId, at)) {
        signedAt = at;
        const solution = await this.deps.bots()?.channelBot(solutionId, connection.userId);
        body = `${text}\n\n${aiSignature(solution?.name ?? '')}`;
      }
    }
    try {
      if (await this.deps.send(connection.id, chatId, body)) return 'sent';
    } catch (error) {
      this.log(
        `[telegram-business] ${shortId(connection.id)}: не отправлено (${errorCode(error)})`,
      );
    }
    if (signedAt) await chats.releaseSignature(connection.id, chatId, signedAt);
    return 'error';
  }

  /**
   * «Отвечать в этом чате» (шаг 1c-3): исключение снимается, и агент сразу берётся за чат — заводится
   * разговор, иначе следующее сообщение снова прошло бы проверку «личное» и чат исключился бы опять.
   * Только владельцу подключения. `false` — чата нет или он не был исключён.
   */
  async allowChat(userId: string, connectionId: string, chatId: number): Promise<boolean> {
    const connections = this.deps.connections();
    const chats = this.deps.chats();
    if (!connections || !chats) return false;
    const connection = await connections.get(connectionId);
    if (!connection || connection.userId !== userId) return false;
    if (!(await chats.unignore(connection.id, chatId))) return false;
    const chat = await chats.get(connection.id, chatId);
    const bots = this.deps.bots();
    if (chat && !chat.conversationId && connection.solutionId && bots) {
      const solution = await bots.channelBot(connection.solutionId, userId);
      if (solution?.bot) {
        const conversation = await bots.newConversation(solution, `tgb:${chatId}`);
        await chats.setConversation(connection.id, chatId, conversation.id);
      }
    }
    return true;
  }

  /**
   * «Не отвечать в этом чате» из разговора Ketner (шаг 1c-3): чат исключается, агент молчит, черновиков
   * нет. Только владельцу подключения. `false` — разговор не из личного чата владельца.
   */
  async ignoreConversation(userId: string, conversationId: string): Promise<boolean> {
    const connections = this.deps.connections();
    const chats = this.deps.chats();
    if (!connections || !chats) return false;
    const chat = await chats.byConversation(conversationId);
    const connection = chat ? await connections.get(chat.connectionId) : null;
    if (!chat || !connection || connection.userId !== userId) return false;
    await chats.ignore(connection.id, chat.chatId, 'owner', new Date(this.now()).toISOString());
    return true;
  }

  /** Принятые и не взятые исполнения (процесс перезапустился): довести; старше суток — закрыть. */
  async sweep(limit = 20): Promise<number> {
    const journal = this.deps.journal();
    if (!journal) return 0;
    const queued = await journal.listQueued({
      triggerKind: 'channel_event',
      olderThanMs: BUSINESS_SWEEP_AFTER_MS,
      limit,
      // Фильтр в запросе: иначе 20 исполнений канала Telegram заслоняли бы личные чаты (#240).
      keyPrefix: 'tgb:',
    });
    let handled = 0;
    for (const execution of queued) {
      if (!execution.idempotencyKey?.startsWith('tgb:')) continue;
      // Часы журнала — настоящие (`queuedAt` пишет журнал), поэтому и здесь Date.now().
      if (Date.now() - Date.parse(execution.queuedAt) > STALE_EVENT_MS) {
        await journal.cancelQueued(execution.id, execution.userId, 'stale_event');
        continue;
      }
      await this.process(execution).catch((error: unknown) => {
        this.log(`[telegram-business] обход: исполнение не доведено (${errorCode(error)})`);
      });
      handled += 1;
    }
    return handled;
  }
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Обход раз в минуту, только с журналом в Postgres (в памяти после перезапуска доводить нечего). */
export function startBusinessRepliesSweep(
  replies: () => BusinessReplies | null,
  journal: () => ExecutionJournal | null,
  intervalMs = BUSINESS_SWEEP_AFTER_MS,
): void {
  if (sweepTimer) return;
  const run = () => {
    const runtime = replies();
    if (!runtime || !(journal() instanceof PostgresExecutionJournal)) return;
    void runtime.sweep().catch((error: unknown) => {
      console.error(`[telegram-business] обход упал: ${errorCode(error)}`);
    });
  };
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref();
}
