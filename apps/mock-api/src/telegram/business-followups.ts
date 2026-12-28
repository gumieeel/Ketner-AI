/**
 * Напоминания замолчавшему клиенту в личном чате владельца (docs/PRODUCT_V2.md, 1.4, шаг 1e-2).
 *
 * Решение владельца (19.12.2026): бот сам пишет не больше одного раза, внутри окна 24 часа (шаг 1);
 * шаги 2 и 3 готовятся владельцу, отправляет он сам; «не пишите» — стоп сразу. Напоминания не
 * считаются обращениями тарифа.
 *
 * - **Когда цепочка появляется.** Ответ ушёл клиенту, этап — `qualify` или `price`: три шага от
 *   последнего сообщения клиента. Новое сообщение клиента отменяет ждущие шаги.
 * - **Сроки.** Шаг 1 — через 22 часа, шаги 2 и 3 — через 3 и 7 дней; только с 9:00 до 20:00 по времени
 *   бизнеса. Шаг 1 ночью: до утра, если окно позволяет, иначе — раньше, вечером; не вышло — владельцу.
 * - **Бот не навязывается.** Напоминал в этом разговоре за последние 7 дней — новая цепочка без шага 1.
 * - **Перед каждым шагом условия проверяются заново** (`blocker`): выключатель, настройка агента,
 *   этап, «не пишите», владелец ведёт разговор, подключение.
 * - **«Сам»** — шаг 1 уходит сразу; «Черновик» — ждёт владельца 2 часа. Шаги 2 и 3 ждут 7 дней.
 * - **Текст** — фраза модели по разговору внутри шаблона (builder/followup-writer.ts); сбой или фраза
 *   не прошла проверку — шаблон целиком.
 * - **Готовый текст** приходит владельцу в бот Ketner с кнопками (followup-notice.ts), один раз.
 *
 * Выключатель — `TELEGRAM_BUSINESS_FOLLOWUPS` (по умолчанию выключен) и настройка агента
 * `bot.followups.enabled` (нет — выключена). В журнал — только id напоминания и коды.
 */

import { randomUUID } from 'node:crypto';
import { humanReplying } from '../builder/owner-takeover.js';
import type { FollowupTurn } from '../builder/followup-writer.js';
import type { BuilderStore } from '../builder/store.js';
import type { BotConversation, BotMessage, Solution } from '../builder/types.js';
import { addDays, fromWallTime, wallTime } from '../builder/worker/time.js';
import type { Language } from '../types.js';
import type { TelegramBusinessChat, TelegramBusinessChatStore } from './business-chat-store.js';
import { REPLY_WINDOW_MS, type BusinessDelivery } from './business-replies.js';
import type { BusinessConnection, BusinessConnectionStore } from './business-store.js';
import { followupOwnerText, type FollowupNotice } from './followup-notice.js';
import type {
  Followup,
  FollowupSkipReason,
  FollowupStatus,
  FollowupStep,
  FollowupStore,
  NewFollowup,
} from './followup-store.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const FOLLOWUP_AFTER_MS: Record<FollowupStep, number> = {
  1: 22 * HOUR,
  2: 3 * DAY,
  3: 7 * DAY,
};
/** Писать клиенту — с 9:00 до 20:00 по времени бизнеса. */
export const FOLLOWUP_FROM_HOUR = 9;
export const FOLLOWUP_TO_HOUR = 20;
/** Шаг 1 уходит не раньше 12 и не позже 23,5 часа после сообщения клиента (окно — 24). */
const BOT_EARLIEST_MS = 12 * HOUR;
const BOT_LATEST_MS = 23.5 * HOUR;
/** Сколько готовый текст ждёт владельца: шаг бота (окно закрывается) и шаг владельца. */
export const BOT_DRAFT_TTL_MS = 2 * HOUR;
export const OWNER_DRAFT_TTL_MS = 7 * DAY;
/** Бот напоминал недавно — новая цепочка без автоматического шага. */
export const BOT_REPEAT_MS = 7 * DAY;
/** Срок прошёл давно (выключали, сервер стоял) — шаг владельцу уже не нужен. */
const STALE_MS = DAY;
const SWEEP_LIMIT = 20;

const DEFAULT_TIME_ZONE = 'Europe/Moscow';

export const followupsOn = (solution: Pick<Solution, 'bot'>) =>
  solution.bot?.followups?.enabled === true;

function quiet(ms: number, timeZone: string): boolean {
  const { hour } = wallTime(ms, timeZone);
  return hour < FOLLOWUP_FROM_HOUR || hour >= FOLLOWUP_TO_HOUR;
}

/** Ближайшее `ms` или позже, когда писать можно. */
function nextOpen(ms: number, timeZone: string): number {
  if (!quiet(ms, timeZone)) return ms;
  const wall = wallTime(ms, timeZone);
  const day = wall.hour >= FOLLOWUP_TO_HOUR ? addDays(wall, 1) : wall;
  const { year, month, day: date } = day;
  return (
    fromWallTime({ year, month, day: date, hour: FOLLOWUP_FROM_HOUR, minute: 0 }, timeZone) ??
    ms + 12 * HOUR
  );
}

/** Последнее время до `ms`, когда писать ещё можно: 19:45 того же или прошлого дня. */
function lastOpen(ms: number, timeZone: string): number | null {
  const wall = wallTime(ms, timeZone);
  const day = wall.hour < FOLLOWUP_FROM_HOUR ? addDays(wall, -1) : wall;
  const { year, month, day: date } = day;
  return fromWallTime({ year, month, day: date, hour: FOLLOWUP_TO_HOUR - 1, minute: 45 }, timeZone);
}

/** Сроки и отправитель трёх шагов от последнего сообщения клиента. */
export function planSteps(
  inboundMs: number,
  timeZone: string,
): Array<{ step: FollowupStep; dueMs: number; delivery: 'bot' | 'owner' }> {
  const later = ([2, 3] as const).map((step) => ({
    step,
    dueMs: nextOpen(inboundMs + FOLLOWUP_AFTER_MS[step], timeZone),
    delivery: 'owner' as const,
  }));
  const target = inboundMs + FOLLOWUP_AFTER_MS[1];
  const morning = nextOpen(target, timeZone);
  if (morning <= inboundMs + BOT_LATEST_MS) {
    return [{ step: 1, dueMs: morning, delivery: 'bot' }, ...later];
  }
  const evening = lastOpen(target, timeZone);
  if (evening !== null && evening >= inboundMs + BOT_EARLIEST_MS) {
    return [{ step: 1, dueMs: evening, delivery: 'bot' }, ...later];
  }
  return [{ step: 1, dueMs: morning, delivery: 'owner' }, ...later];
}

/** До какого времени готовый текст можно решить: срок ожидания, для шага бота — и окно Telegram. */
export function followupDeadline(
  row: Pick<Followup, 'delivery' | 'dueAt'>,
  lastInboundAt: string | null,
): number {
  const due = Date.parse(row.dueAt);
  if (row.delivery === 'owner') return due + OWNER_DRAFT_TTL_MS;
  return Math.min(due + BOT_DRAFT_TTL_MS, Date.parse(lastInboundAt ?? row.dueAt) + REPLY_WINDOW_MS);
}

const clock = (ms: number, timeZone: string) =>
  new Intl.DateTimeFormat('ru-RU', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(ms);

/** Язык напоминания — язык последнего сообщения клиента; не понять — язык агента. */
export function followupLanguage(customerText: string, fallback: Language): Language {
  if (/\p{Script=Cyrillic}/u.test(customerText)) return 'ru';
  return /\p{Script=Latin}{2}/u.test(customerText) ? 'en' : fallback;
}

/**
 * Готовый текст: без новых цен и обещаний, с простым способом отказаться. `line` — фраза модели о
 * разговоре вместо общих слов.
 */
export function followupText(
  step: FollowupStep,
  priced: boolean,
  language: Language,
  line: string | null = null,
): string {
  const ru = {
    hello: 'Здравствуйте! ',
    ask: priced ? 'Удалось подумать над нашим предложением? ' : 'Ваш вопрос ещё актуален? ',
    help: 'Если что-то хочется уточнить — напишите, поможем.',
    first: ' Если уже не нужно, просто ответьте «не актуально».',
    last: ' Больше напоминать не будем.',
  };
  const en = {
    hello: 'Hello! ',
    ask: priced ? 'Have you had a chance to think it over? ' : 'Is your question still relevant? ',
    help: 'If you would like to clarify anything, just write and we will help.',
    first: ' If you no longer need it, just reply "not interested".',
    last: ' We will not send any more reminders.',
  };
  const t = language === 'en' ? en : ru;
  return `${t.hello}${line ?? `${t.ask}${t.help}`}${step === 1 ? t.first : step === 3 ? t.last : ''}`;
}

export interface BusinessFollowupsDeps {
  followups: () => FollowupStore | null;
  solutions: () => Pick<
    BuilderStore,
    'getSolution' | 'getVersion' | 'getConversation' | 'botHistory' | 'addBotMessage'
  > | null;
  connections: () => BusinessConnectionStore | null;
  chats: () => TelegramBusinessChatStore | null;
  /** Отправка от имени владельца (`BusinessReplies.notifyCustomer`): окно, право, подпись. */
  send: (solutionId: string, visitorId: string, text: string) => Promise<BusinessDelivery>;
  /** Фраза модели по разговору; нет, `null` или исключение — шаблон. */
  write?: (
    solution: Solution,
    taskId: string,
    language: Language,
    turns: readonly FollowupTurn[],
  ) => Promise<{ line: string | null; code: string | null }>;
  /** Готовый текст — владельцу с кнопками решения. Сбой — исключение: текст ждёт и без сообщения. */
  notify?: (userId: string, notice: FollowupNotice) => Promise<void>;
  /** Выключатель `TELEGRAM_BUSINESS_FOLLOWUPS`. */
  enabled: () => boolean;
  /**
   * Владелец получает утренний список «Кому написать сегодня» (skills/nudges.ts): шаги 2 и 3 — там,
   * иначе об одном клиенте было бы два сообщения.
   */
  inMorningList?: (userId: string) => Promise<boolean>;
  /** Режим «Сам» разрешён (`TELEGRAM_BUSINESS_AUTO`). */
  autoEnabled: () => boolean;
  timeZoneOf?: (userId: string) => string | null;
  now?: () => number;
  log?: (line: string) => void;
}

/** Почему действие владельца не выполнено. */
export type FollowupRefusal = 'not_found' | 'decided' | 'not_sent';
export type FollowupDecision =
  | { ok: true }
  | {
      ok: false;
      code: FollowupRefusal;
      /** `not_sent` — почему. */
      reason?: FollowupSkipReason | 'error';
      /** `decided` — что с напоминанием сейчас. */
      status?: FollowupStatus;
    };

interface Context {
  solution: Solution;
  conversation: BotConversation;
  connection: BusinessConnection;
  chat: TelegramBusinessChat;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'error');

export class BusinessFollowups {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private sweeping = false;

  constructor(private readonly deps: BusinessFollowupsDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((line) => console.log(line));
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  private timeZone(solution: Solution): string {
    return (
      solution.bot?.worker?.timeZone ??
      this.deps.timeZoneOf?.(solution.ownerId) ??
      DEFAULT_TIME_ZONE
    );
  }

  /** Разговор, подключение и чат напоминания — или причина, по которой напоминать нельзя. */
  private async context(
    ownerId: string,
    solutionId: string,
    conversationId: string,
  ): Promise<Context | FollowupSkipReason> {
    const store = this.deps.solutions();
    const chats = this.deps.chats();
    const connections = this.deps.connections();
    if (!store || !chats || !connections) return 'disabled';
    const solution = await store.getSolution(ownerId, solutionId);
    if (!solution || solution.status !== 'active' || !followupsOn(solution)) return 'disabled';
    const conversation = await store.getConversation(solutionId, conversationId);
    if (!conversation) return 'closed';
    if (conversation.followupsOptOutAt) return 'opt_out';
    if (humanReplying(conversation, new Date(this.now()))) return 'taken_over';
    const stage = conversation.salesStage ?? null;
    if (stage === 'booked' || stage === 'handed_over' || stage === 'closed') return stage;
    if (stage === null) return 'closed';
    const chat = await chats.byConversation(conversationId);
    if (!chat || chat.ignoredAt) return 'closed';
    const connection = await connections.get(chat.connectionId);
    if (
      !connection ||
      connection.status !== 'connected' ||
      connection.mode === 'off' ||
      connection.userId !== ownerId ||
      connection.solutionId !== solutionId
    ) {
      return 'disabled';
    }
    return { solution, conversation, connection, chat };
  }

  // ─── События разговора (BotService) ─────────────────────────────────────────

  /** Ответ агента ушёл клиенту: цепочка от последнего сообщения клиента. */
  async replied(ownerId: string, solutionId: string, conversationId: string): Promise<void> {
    const store = this.deps.followups();
    if (!store || !this.deps.enabled()) return;
    const context = await this.context(ownerId, solutionId, conversationId);
    if (typeof context === 'string' || !context.chat.lastInboundAt) return;
    const history = await this.deps.solutions()!.botHistory(solutionId, conversationId, 50);
    const anchor = history.filter((message) => message.role === 'user').at(-1);
    if (!anchor) return;
    const inbound = Date.parse(context.chat.lastInboundAt);
    const since = new Date(this.now() - BOT_REPEAT_MS).toISOString();
    const reminded = await store.botSentSince(conversationId, since);
    const listed = (await this.deps.inMorningList?.(ownerId)) === true;
    const rows: NewFollowup[] = planSteps(inbound, this.timeZone(context.solution))
      .filter((item) => item.dueMs > this.now() && !(item.step === 1 && reminded))
      .filter((item) => item.step === 1 || !listed)
      .map((item) => ({
        userId: ownerId,
        solutionId,
        conversationId,
        anchorMessageId: anchor.id,
        step: item.step,
        dueAt: new Date(item.dueMs).toISOString(),
        delivery: item.delivery,
      }));
    await store.plan(rows, this.at());
  }

  /** Клиент написал: ждущие шаги не нужны. Работает и при выключенном выключателе. */
  async inbound(conversationId: string, optOut: boolean): Promise<void> {
    const store = this.deps.followups();
    if (!store) return;
    const at = this.at();
    if (optOut) await store.stop(conversationId, 'opt_out', at);
    await store.inbound(conversationId, at);
  }

  /**
   * Владелец написал клиенту из Telegram. `true` — он отправил готовое напоминание: шаг выполнен,
   * цепочка идёт дальше (бот молчит в чате 30 минут, как всегда).
   */
  async ownerWrote(conversationId: string): Promise<boolean> {
    return (await this.deps.followups()?.ownerWrote(conversationId, this.at())) ?? false;
  }

  /** Владелец ведёт разговор сам. */
  async handedOver(conversationId: string): Promise<void> {
    await this.deps.followups()?.stop(conversationId, 'handed_over', this.at());
  }

  // ─── Обход раз в минуту ─────────────────────────────────────────────────────

  async sweep(): Promise<number> {
    const store = this.deps.followups();
    if (!store || !this.deps.enabled() || this.sweeping) return 0;
    this.sweeping = true;
    try {
      const now = this.now();
      await store.expire(
        new Date(now - BOT_DRAFT_TTL_MS).toISOString(),
        new Date(now - OWNER_DRAFT_TTL_MS).toISOString(),
        this.at(),
      );
      const due = await store.due(this.at(), SWEEP_LIMIT);
      for (const row of due) {
        await this.process(store, row).catch((error: unknown) => {
          this.log(`[followup] ${row.id}: обход упал (${errorName(error)})`);
        });
      }
      return due.length;
    } finally {
      this.sweeping = false;
    }
  }

  private async process(store: FollowupStore, row: Followup): Promise<void> {
    const skip = async (reason: FollowupSkipReason) => {
      if (await store.skip(row.id, reason, this.at())) {
        this.log(`[followup] ${row.id}: шаг ${row.step} снят (${reason})`);
      }
    };
    let context = await this.context(row.userId, row.solutionId, row.conversationId);
    if (typeof context === 'string') return skip(context);
    if (row.step > 1 && (await this.deps.inMorningList?.(row.userId))) return skip('disabled');
    if (row.delivery === 'owner') {
      if (this.now() - Date.parse(row.dueAt) > STALE_MS) return skip('expired');
    } else {
      if (!this.windowOpen(context.chat)) return skip('window_closed');
      if (quiet(this.now(), this.timeZone(context.solution))) return skip('quiet_hours');
    }
    const content = await this.text(context, row);
    // Пока модель писала, владелец мог взять разговор, вернуть «Черновик» или выключить напоминания.
    context = await this.context(row.userId, row.solutionId, row.conversationId);
    if (typeof context === 'string') return skip(context);
    if (row.delivery === 'owner') {
      await this.prepare(store, row, context, content);
      return;
    }
    if (
      context.connection.mode !== 'auto' ||
      !this.deps.autoEnabled() ||
      !context.connection.canReply
    ) {
      await this.prepare(store, row, context, content);
      return;
    }
    await this.deliver(store, row, context, 'scheduled', content.text);
  }

  /** Текст ждёт владельца: строка — `drafted`, владельцу — сообщение с кнопками (один раз). */
  private async prepare(
    store: FollowupStore,
    row: Followup,
    context: Context,
    content: { text: string; question: string },
  ): Promise<void> {
    if (!(await store.draft(row.id, content.text, this.at()))) return;
    const { solution, conversation, chat } = context;
    const until = followupDeadline(row, chat.lastInboundAt);
    try {
      await this.deps.notify?.(row.userId, {
        id: row.id,
        delivery: row.delivery,
        solutionId: solution.id,
        conversationId: conversation.id,
        html: followupOwnerText({
          agentName: solution.name,
          delivery: row.delivery,
          chatId: chat.chatId,
          question: content.question,
          content: content.text,
          ...(row.delivery === 'bot' ? { until: clock(until, this.timeZone(solution)) } : {}),
        }),
      });
    } catch (error) {
      this.log(`[followup] ${row.id}: сообщение владельцу не ушло (${errorName(error)})`);
    }
  }

  private windowOpen(chat: TelegramBusinessChat): boolean {
    return (
      chat.lastInboundAt !== null && this.now() - Date.parse(chat.lastInboundAt) < REPLY_WINDOW_MS
    );
  }

  private async text(context: Context, row: Followup): Promise<{ text: string; question: string }> {
    const store = this.deps.solutions()!;
    const { solution, conversation } = context;
    const history = await store.botHistory(solution.id, conversation.id, 50);
    const last = history.filter((message) => message.role === 'user').at(-1);
    const version = await store.getVersion(
      solution.ownerId,
      solution.id,
      solution.activeVersion ?? solution.currentVersion,
    );
    const language = followupLanguage(last?.content ?? '', version?.config.language ?? 'ru');
    const line = await this.line(solution, row, language, history);
    return {
      text: followupText(row.step, conversation.salesStage === 'price', language, line),
      question: last?.content ?? '',
    };
  }

  /** Фраза модели; что бы ни случилось — `null`: шаблон уйдёт в срок. */
  private async line(
    solution: Solution,
    row: Followup,
    language: Language,
    history: readonly BotMessage[],
  ): Promise<string | null> {
    if (!this.deps.write) return null;
    const turns = history
      .filter((message) => message.status === 'complete' && message.author !== 'notice')
      .map((message): FollowupTurn => ({
        role: message.role === 'user' ? 'customer' : 'business',
        text: message.content,
      }));
    try {
      const written = await this.deps.write(solution, `followup-${row.id}`, language, turns);
      if (written.line === null) {
        this.log(`[followup] ${row.id}: шаблон вместо фразы модели (${written.code ?? 'error'})`);
      }
      return written.line;
    } catch (error) {
      this.log(`[followup] ${row.id}: шаблон вместо фразы модели (${errorName(error)})`);
      return null;
    }
  }

  /** Отправка шага бота: строка берётся до отправки, поэтому второго сообщения не бывает. */
  private async deliver(
    store: FollowupStore,
    row: Followup,
    context: Context,
    from: 'scheduled' | 'drafted',
    content: string,
  ): Promise<FollowupDecision> {
    if (!(await store.claim(row.id, from, content, this.at()))) {
      return this.decided(store, row);
    }
    const { solution, conversation } = context;
    const delivery = await this.deps.send(solution.id, conversation.visitorId, content);
    if (delivery !== 'sent') {
      this.log(`[followup] ${row.id}: не отправлено (${delivery})`);
      // Telegram не принял или обрыв — исход неизвестен: строка остаётся `failed`, без повтора.
      if (delivery === 'error') return { ok: false, code: 'not_sent', reason: 'error' };
      const reason: FollowupSkipReason =
        delivery === 'outside_window'
          ? 'window_closed'
          : delivery === 'ignored'
            ? 'closed'
            : 'disabled';
      await store.notSent(row.id, reason, this.at());
      return { ok: false, code: 'not_sent', reason };
    }
    const message: BotMessage = {
      id: randomUUID(),
      conversationId: conversation.id,
      solutionId: solution.id,
      ownerId: solution.ownerId,
      role: 'assistant',
      content,
      model: null,
      offerContact: false,
      creditsUsd: 0,
      status: 'complete',
      delivery,
      createdAt: this.at(),
    };
    await store.sent(row.id, message.id, this.at());
    // Строка в разговоре: ответ клиента «да, запишите» агент поймёт в контексте.
    await this.deps.solutions()!.addBotMessage(message);
    return { ok: true };
  }

  // ─── Решения владельца (кнопки в боте Ketner и «Входящие») ──────────────────

  /** Напоминание владельца; `solutionId` — из адреса кабинета: чужой агент — «не найдено». */
  private async owned(
    store: FollowupStore | null,
    ownerId: string,
    id: string,
    solutionId?: string,
  ): Promise<Followup | null> {
    const row = store ? await store.get(ownerId, id) : null;
    return row && (solutionId === undefined || row.solutionId === solutionId) ? row : null;
  }

  /** Решать нечего: что стало с напоминанием — для ответа владельцу. */
  private async decided(store: FollowupStore, row: Followup): Promise<FollowupDecision> {
    const now = await store.get(row.userId, row.id);
    return { ok: false, code: 'decided', ...(now ? { status: now.status } : {}) };
  }

  /** «Отправить» готовый шаг бота. Условия и окно проверяются снова. */
  async send(ownerId: string, id: string, solutionId?: string): Promise<FollowupDecision> {
    const store = this.deps.followups();
    const row = await this.owned(store, ownerId, id, solutionId);
    if (!store || !row || row.delivery !== 'bot') return { ok: false, code: 'not_found' };
    if (row.status !== 'drafted' || !row.content) return this.decided(store, row);
    const context = this.deps.enabled()
      ? await this.context(ownerId, row.solutionId, row.conversationId)
      : 'disabled';
    const reason =
      typeof context === 'string'
        ? context
        : this.windowOpen(context.chat)
          ? null
          : 'window_closed';
    if (typeof context === 'string' || reason) {
      await store.skip(row.id, reason!, this.at());
      return { ok: false, code: 'not_sent', reason: reason! };
    }
    return this.deliver(store, row, context, 'drafted', row.content);
  }

  /** «Отправил сам» — шаг владельца. */
  async ownerSent(ownerId: string, id: string, solutionId?: string): Promise<FollowupDecision> {
    const store = this.deps.followups();
    const row = await this.owned(store, ownerId, id, solutionId);
    if (!store || !row || row.delivery !== 'owner') return { ok: false, code: 'not_found' };
    return (await store.ownerSent(ownerId, id, this.at()))
      ? { ok: true }
      : this.decided(store, row);
  }

  /** «Не напоминать»: вся цепочка разговора снимается. */
  async dismiss(ownerId: string, id: string, solutionId?: string): Promise<FollowupDecision> {
    const store = this.deps.followups();
    const row = await this.owned(store, ownerId, id, solutionId);
    if (!store || !row) return { ok: false, code: 'not_found' };
    return (await store.stop(row.conversationId, 'closed', this.at())) > 0
      ? { ok: true }
      : this.decided(store, row);
  }
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Обход раз в минуту, один на процесс. */
export function startFollowupSweep(
  followups: () => BusinessFollowups | null,
  intervalMs = MINUTE,
): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    void followups()
      ?.sweep()
      .catch((error: unknown) => {
        console.error(`[followup] обход упал: ${errorName(error)}`);
      });
  }, intervalMs);
  sweepTimer.unref();
}
