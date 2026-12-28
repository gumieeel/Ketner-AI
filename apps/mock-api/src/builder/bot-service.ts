/**
 * Бот для клиентов (docs/AUTOMATION_PLAN.md, этап B).
 *
 * Публичная сторона: страница ketner.org/b/<адрес> без входа — посетитель пишет, бот отвечает
 * через общий AI Gateway за кредиты владельца (Auto, своя версия промпта, потолок цены ответа).
 * Не знает ответа, клиенту нужен человек, кончились кредиты или суточный потолок — бот
 * предлагает оставить контакт; заявка бесплатна и приходит владельцу на почту.
 *
 * Сторона владельца: настройки страницы (адрес, приветствие, кнопки, потолок, исправленные
 * ответы), расход за сегодня, диалоги, заявки и проба бота «как клиент» до включения.
 * Поведение бота — в версиях настроек и проверяется тест-кейсами, как у помощника.
 */

import { opsMonitor } from '../ops/runtime.js';
import type { FollowupTurn } from './followup-writer.js';
import type { PersonalVerdict } from './personal-check.js';
import { randomUUID } from 'node:crypto';
import { withFacts, type FactSourceOf, type KnownFact } from '../knowledge/facts.js';
import { withFound, type CustomerFiles } from '../skills/customer-files.js';
import { visitRules, withReviewLinks, type Reviews } from '../skills/reviews.js';
import type { OwnerEdit } from '../knowledge/learn.js';
import type { ScenarioConversations } from '../scenarios/conversations.js';
import { withNoTraining } from '../ai/no-training.js';
import { leadNotifyOf } from './lead-notify.js';
import { modelsChanged } from './auto-check.js';
import { botSolutionSpec } from './bot-spec.js';
import { diagramFromSpec, type ConnectionState, type Diagram } from './diagram.js';
import {
  applyAutomationsPatch,
  automationsView,
  AUTOMATION_TEMPLATES,
  type AutomationsPatch,
} from './automations.js';
import { toCredits } from '../services/entitlement.js';
import type { Language, PlanId } from '../types.js';
import {
  buildBotInstructions,
  type BotQuestion,
  parseBotReply,
  SLUG_PATTERN,
  withoutReasoning,
} from './bot-prompt.js';
import {
  applyContactNote,
  decideContact,
  handsOverInText,
  type ContactDecision,
  type ContactState,
} from './contact-policy.js';
import type { BuilderCaller, BuilderService } from './service.js';
import { asksNotToWrite, SALES_FROM, stageOfReply, type SalesStage } from './sales-stage.js';
import type { BuilderStore } from './store.js';
import type {
  AssistantConfig,
  BotConversation,
  BotLead,
  BotMessageRating,
  BotMessage,
  BotReplyDraft,
  BotSettings,
  Solution,
} from './types.js';
import { isToolConfig } from './types.js';
import {
  DRAFT_EMAIL_MS,
  DRAFT_HOLD_REPEAT_MS,
  DRAFT_MAX_MINUTES,
  DRAFT_STATS_DAYS,
  draftCustomerText,
  draftEmailText,
  draftModeOf,
  draftOutcome,
  draftOwnerText,
  draftRefusal,
  newDraftId,
} from './draft-mode.js';
import type { BotAgentAnswer, BotAgentInput } from './bot-agent.js';
import {
  breachText,
  discountBreach,
  type DiscountBreach,
  type DiscountRule,
} from './discount-limit.js';
import type { WorkerTurn, WorkerTurnInput } from './worker/runtime.js';
import { PlatformUnavailableError } from './bot-platform-error.js';
import { allowanceRefusal } from '../billing/build-allowance.js';
import type { TierAlerts } from '../billing/tier-alerts.js';
import type { CostBlock, CostOwnerAlerts } from '../billing/cost-guard.js';
import { decide, tierEnforced, type TierDecision, type TierUsage } from '../billing/tier-usage.js';
import type { ExecutionJournal } from '../platform/journal.js';
import {
  conversationChannel,
  humanReplying,
  isBusinessChat,
  modelTurn,
  staleBefore,
  takeoverAlertText,
  takeoverLinkOf,
  takeoverPromptText,
  telegramReplyId,
  deliveryNote,
  TAKEOVER_REPLY_CHARS,
  takeoverNotice,
  takeoverView,
  TAKEOVER_ALERT_MS,
} from './owner-takeover.js';

/** Строка «Обращений в этом месяце: N из M» для панели бота. */
function requestsView(decision: TierDecision) {
  return {
    tier: decision.tier,
    used: decision.used,
    included: decision.included,
    limit: decision.limit,
    state: decision.state,
    periodEnd: decision.periodEnd,
    // Включены ли тарифы: без них предупреждения в панели не нужны — ограничений ещё нет.
    enforced: tierEnforced(),
  };
}

/** С владельца за один ответ бота не списывается больше, $ (≈ 30 кредитов). */
export const BOT_REPLY_CAP_USD = 0.03;
/**
 * Потолок ответа модели, токенов — вместе с рассуждениями. При 600 рассуждающая модель (GLM-5.3)
 * тратила весь потолок на рассуждения, и клиент видел «Не получилось ответить». Не меньше, чем в
 * «Проверке агента» (`TEST_ANSWER_TOKENS`): иначе в проверке ответ есть, а у клиента нет. Краткость
 * ответа задаёт промпт, цену — `BOT_REPLY_CAP_USD`.
 */
export const BOT_REPLY_TOKENS = 1500;
/** Сколько последних сообщений диалога видит бот. */
export const BOT_HISTORY = 12;
export const BOT_LIMITS = {
  message: 1000,
  greeting: 300,
  quickReplies: 4,
  quickReply: 60,
  corrections: 30,
  correctionChars: 600,
  dailyCapMin: 50,
  dailyCapMax: 50_000,
  leadName: 80,
  leadContact: 120,
  leadQuestion: 1000,
} as const;

export interface BotOwner {
  userId: string;
  plan: PlanId;
  email?: string;
  isVip: boolean;
}

export interface BotServiceDeps {
  store: BuilderStore;
  builder: BuilderService;
  balanceUsd: (userId: string, plan: PlanId) => number;
  /** Владелец бота с действующим тарифом (null — аккаунта больше нет). */
  owner: (ownerId: string) => BotOwner | null;
  /**
   * Тариф и счётчик обращений (P3). Пока `TIER_ENFORCED = false`, решение только считается и
   * пишется в лог «как было бы»; ответы оплачивает баланс, как раньше.
   */
  tierUsage?: TierUsage;
  /**
   * Журнал исполнений (platform/journal.ts): по нему считаются расход за сегодня и суточный потолок
   * (platform/bot-spend.ts) — удаление разговора владельцем их не меняет. Прежний путь ответа на
   * странице бота тоже пишет сюда исполнение. Нет журнала (или он не прочитался) — расход по
   * сохранённым ответам бота, как раньше.
   */
  journal?: ExecutionJournal;
  /**
   * Письма владельцу об объёме тарифа (80% и режим заявок, раз за период). Только при включённых
   * тарифах; ошибка письма ответ посетителю не задерживает.
   */
  tierAlerts?: TierAlerts;
  /**
   * Сторож расходов (docs/COST_GUARD.md): суточный предел аккаунта владельца или сервиса достигнут —
   * агент не вызывает модель, а предлагает оставить заявку, как при потолке бота.
   */
  costCheck?: (userId: string) => CostBlock | null;
  /** Уведомление владельцу «предел аккаунта исчерпан» (раз в сутки на канал). */
  costAlerts?: CostOwnerAlerts;
  /**
   * Заявка сохранена: запись в Google Таблицу владельца (этап F, google/delivery.ts). Идёт в фоне —
   * ответ посетителю её не ждёт, сбой записи заявку не теряет.
   */
  onLeadCreated?: (lead: BotLead) => Promise<void>;
  /** Факты, подтверждённые владельцем (knowledge/facts.ts); не бросает. */
  facts?: FactSourceOf;
  /** Ответ клиента на «Как всё прошло?» (skills/reviews.ts); не бросает. */
  reviews?: Pick<Reviews, 'answer'>;
  /** Документы, которые владелец открыл клиентам (skills/customer-files.ts); не бросает. */
  files?: (ownerId: string) => Promise<CustomerFiles | null>;
  /** Владелец исправил черновик или ответил сам: что запомнить (knowledge/learn.ts); не бросает. */
  learn?: (edit: OwnerEdit) => Promise<void>;
  /** Сценарии в разговоре; вызовы не бросают. */
  scenarios?: Pick<ScenarioConversations, 'before' | 'after' | 'lead'>;
  /**
   * Шаг «заявка → менеджер» (builder/lead-notify.ts): письмо и Telegram владельцу о новой заявке
   * по настройке бота. Сбой канала заявку не теряет.
   */
  notifyLead?: (owner: BotOwner, solution: Solution, lead: BotLead) => Promise<unknown>;
  /** Привязан ли Telegram владельца (кабинет: подсказка у переключателя «в Telegram»). */
  telegramLinked?: (userId: string) => boolean;
  /**
   * Разговор удалён владельцем: забыть чат Telegram этого разговора (без базы каскада нет).
   * Следующее сообщение клиента начнёт новый разговор.
   */
  onConversationDeleted?: (conversationId: string) => Promise<void>;
  /**
   * Состояние Google Таблицы владельца для схемы (builder/diagram.ts): подключение и тариф. Нет
   * функции — «не подключена».
   */
  googleSheetState?: (userId: string) => ConnectionState;
  /**
   * Путь платформы (этап D, builder/bot-agent.ts) за флагом BOT_PLATFORM_RUNTIME. Нет или флаг
   * выключен для решения — прежний путь (builder.answer), без каких-либо изменений.
   */
  platform?: {
    enabled: (solutionId: string) => boolean;
    answer: (input: BotAgentInput) => Promise<BotAgentAnswer>;
  };
  /** Открыты ли владельцу возражения и предел скидки (builder/discount-limit.ts). */
  discounts?: (ownerId: string) => boolean;
  /** Агент-работник (docs/AGENT_WORKER_V1.md): инструменты записи на пути платформы. */
  worker?: { turn: (input: WorkerTurnInput) => Promise<WorkerTurn | null> };
  /**
   * «Ответить самому» (docs/OWNER_TAKEOVER.md): сообщение клиенту в его канал не в ответ на его
   * сообщение — `notifyCustomer` канала (код доставки `sent | blocked | no_channel | …`).
   */
  customers?: (
    channel: 'telegram' | 'whatsapp',
    solutionId: string,
    visitorId: string,
    text: string,
    /**
     * `offerContact` — «Черновик»: после сообщения диалог заявки (имя → телефон), как у ответа с
     * формой. `agent` — текст агента (не владельца): в личном чате Telegram Business первый такой
     * ответ подписан «— ИИ-помощник …».
     */
    options?: { offerContact?: boolean; agent?: boolean },
  ) => Promise<string>;
  /**
   * «Черновик» (docs/DRAFT_MODE.md): черновик владельцу в бот Ketner с кнопками, итог решения в том
   * же сообщении; без Telegram — письмо со ссылкой. Нет — черновики ждут только в кабинете.
   */
  drafts?: DraftNotices;
  /** Напоминания замолчавшему клиенту в личном чате (telegram/business-followups.ts). */
  followups?: () => {
    replied(ownerId: string, solutionId: string, conversationId: string): Promise<void>;
    inbound(conversationId: string, optOut: boolean): Promise<void>;
    ownerWrote(conversationId: string): Promise<boolean>;
    handedOver(conversationId: string): Promise<void>;
  } | null;
  /** Уведомление владельцу в Telegram (бот Ketner): клиент написал, пока разговор у владельца. */
  ownerAlert?: {
    canNotify: (userId: string) => boolean;
    /** `html` уже экранирован; `link` — ссылка на разговор (кнопка «Открыть в Ketner»). */
    notify: (userId: string, html: string, link: string) => Promise<void>;
    /** Ссылка на разговор в кабинете. */
    link: (solutionId: string, conversationId: string) => string;
  };
  now?: () => Date;
}

/** Каналы владельца для «Черновика» (routes/solutions.ts подключает бот Ketner и почту). */
export interface DraftNotices {
  canNotify(userId: string): boolean;
  /** Сообщение с кнопками «Отправить»/«Исправить» (`html` уже экранирован). `null` — не дошло. */
  notify(
    userId: string,
    html: string,
    draftId: string,
    link: string,
  ): Promise<{ chatId: number; messageId: number } | null>;
  /** Итог в том же сообщении, кнопки решения сняты. */
  close(chatId: number, messageId: number, html: string, link: string): Promise<void>;
  /** Письмо владельцу без Telegram (простой текст). */
  email?(userId: string, message: { subject: string; text: string }): Promise<void>;
  /** Разговор в кабинете. */
  link(solutionId: string, conversationId: string): string;
}

/** Черновик для кабинета: без служебных полей Telegram. */
export function draftView(draft: BotReplyDraft) {
  return {
    id: draft.id,
    conversationId: draft.conversationId,
    questionMessageId: draft.questionMessageId,
    content: draft.content,
    offerContact: draft.offerContact,
    status: draft.status,
    decideUntil: draft.decideUntil,
    createdAt: draft.createdAt,
  };
}

/** Ответ модели в общем виде: у прежнего пути `offerContact` нет, у платформы — признак эскалации. */
type BotAnswer = Awaited<ReturnType<BuilderService['answer']>> & {
  facts?: readonly KnownFact[];
  /** Что агент нашёл в документах владельца. */
  found?: readonly string[];
  offerContact?: boolean;
  /** Путь платформы: offer_contact с причиной `unknown_answer` — ответа нет в данных владельца. */
  noAnswer?: boolean;
  /** Исполнение записал и закрыл путь платформы (builder/bot-agent.ts). */
  journaled?: boolean;
};

/** Ответ канала (Telegram): текст для клиента и что записать в принятое исполнение. */
export interface ChannelReply {
  text: string;
  offerContact: boolean;
  /** Модель вызывалась — обращение засчитывается (если исполнение закрывает обработчик). */
  modelCalled: boolean;
  /** Исполнение уже закрыл путь платформы. */
  journaled: boolean;
  /**
   * Разговор у владельца («Ответить самому»): агент молчит, отправлять нечего. Исполнение закрывает
   * обработчик как `cancelled` (обращение не засчитывается).
   */
  skipped?: boolean;
  /**
   * «Черновик»: ответ ждёт владельца. `text` — «Ответ проверяет сотрудник» (раз в час на разговор)
   * или пусто: отправлять нечего, диалог заявки не начинается.
   */
  awaitingReview?: boolean;
  /** Сохранённый ответ агента (`bot_messages.id`): код доставки канала записывается к нему. */
  messageId?: string;
  costUsd: number;
  creditsUsd: number;
  errorCode: string | null;
  /** Источник оплаты ответа: на тарифе суточный потолок считает стоимость (platform/bot-spend.ts). */
  funding: 'tier' | 'balance';
  language: Language;
}

export type BotError = {
  ok: false;
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
};
type Ok<T> = { ok: true } & T;

const text = (language: Language, ru: string, en: string) => (language === 'en' ? en : ru);

/** Публичный вид сообщения: без владельца и расхода. */
export function publicBotMessage(message: BotMessage) {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    offerContact: message.offerContact,
    status: message.status,
    createdAt: message.createdAt,
    // Не агент: ответ сотрудника или уведомление (docs/OWNER_TAKEOVER.md, раздел 5).
    ...(message.author ? { author: message.author } : {}),
  };
}

/** Начало суток UTC: суточный потолок и «расход за сегодня». */
function dayStart(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  ).toISOString();
}

/**
 * Ответ клиенту — в монитор оповещений (docs/OPS_ALERTS.md): ошибка или пустой ответ модели —
 * сбой; ответ без модели (разговор у владельца) не считается.
 */
function noteReplyOutcome(reply: { errorCode: string | null; modelCalled: boolean }): void {
  if (reply.errorCode) void opsMonitor.replyOutcome(false, reply.errorCode);
  else if (reply.modelCalled) void opsMonitor.replyOutcome(true);
}

/** Откуда пишет клиент — поле «канал» сценария. */
function channelName(conversation: BotConversation, language: Language): string {
  if (isBusinessChat(conversation)) return text(language, 'личный Telegram', 'personal Telegram');
  if (conversation.visitorId.startsWith('tg:')) return 'Telegram';
  if (conversation.visitorId.startsWith('wa:')) return 'WhatsApp';
  return text(language, 'страница на сайте', 'web page');
}

export class BotService {
  private readonly now: () => Date;
  /** Последнее уведомление владельцу «клиент написал» по разговору (мс). */
  private readonly alerted = new Map<string, number>();
  /** Последнее письмо о черновике по агенту (мс): владельцу без Telegram — не чаще раза в 15 минут. */
  private readonly draftEmailed = new Map<string, number>();
  /** «Исправить» в Telegram: последний черновик, по которому владелец нажал кнопку. */
  private readonly draftPrompts = new Map<string, string>();

  constructor(private readonly deps: BotServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  // ─── Публичная страница ────────────────────────────────────────────────────

  /** Бот по адресу: черновик не виден; выключенный — виден как «временно не отвечает». */
  private async publicBot(slug: string): Promise<Solution | null> {
    if (!SLUG_PATTERN.test(slug)) return null;
    const solution = await this.deps.store.getSolutionBySlug(slug);
    if (!solution || solution.type !== 'customer_bot' || !solution.bot) return null;
    if (solution.status === 'draft' || solution.activeVersion === null) return null;
    return solution;
  }

  private async activeConfig(solution: Solution): Promise<AssistantConfig | null> {
    if (solution.activeVersion === null) return null;
    const version = await this.deps.store.getVersion(
      solution.ownerId,
      solution.id,
      solution.activeVersion,
    );
    return version && !isToolConfig(version.config) ? version.config : null;
  }

  async publicInfo(slug: string) {
    const solution = await this.publicBot(slug);
    if (!solution?.bot) return null;
    const config = await this.activeConfig(solution);
    return {
      slug: solution.bot.slug,
      name: config?.name ?? solution.name,
      greeting: solution.bot.greeting,
      quickReplies: solution.bot.quickReplies,
      language: config?.language ?? 'ru',
      status: solution.status === 'active' ? ('active' as const) : ('paused' as const),
    };
  }

  /** История диалога посетителя: страница бота восстанавливает переписку после перезагрузки. */
  async publicHistory(slug: string, visitorId: string, conversationId: string) {
    const solution = await this.publicBot(slug);
    if (!solution) return null;
    const conversation = await this.deps.store.getConversation(solution.id, conversationId);
    if (!conversation || conversation.visitorId !== visitorId) return null;
    const messages = await this.deps.store.botHistory(solution.id, conversation.id, 100);
    const human = humanReplying(conversation, this.now());
    return {
      messages: messages.map(publicBotMessage),
      humanReplying: human,
      // «Черновик»: ответ агента ждёт владельца — страница опрашивает историю.
      awaitingReview:
        !human && (await this.deps.store.pendingDraft(solution.id, conversation.id)) !== null,
    };
  }

  async send(
    slug: string,
    input: { visitorId: string; conversationId?: string | undefined; content: string },
    /** IP посетителя (clientIp): только для лимита записей агента-работника, не сохраняется. */
    visitorIp?: string,
  ): Promise<
    | Ok<{
        conversationId: string;
        /** `null` — разговор ведёт владелец, агент молчит (`humanReplying`). */
        message: ReturnType<typeof publicBotMessage> | null;
        humanReplying: boolean;
        /** «Черновик»: ответ агента ждёт владельца (`message: null`). */
        awaitingReview: boolean;
        /** Уведомления перед ответом (разговор вернулся агенту по сроку). */
        notices: Array<ReturnType<typeof publicBotMessage>>;
      }>
    | BotError
  > {
    const solution = await this.publicBot(slug);
    if (!solution?.bot) return notFound();
    const config = await this.activeConfig(solution);
    const language = config?.language ?? 'ru';
    // Разговор у владельца: сообщение сохраняется, агент молчит — даже у выключенного агента.
    const existing =
      input.conversationId !== undefined
        ? await this.deps.store.getConversation(solution.id, input.conversationId)
        : null;
    if (existing && existing.visitorId === input.visitorId && humanReplying(existing, this.now())) {
      await this.save(solution, existing, {
        role: 'user',
        content: input.content,
        model: null,
        offerContact: false,
        creditsUsd: 0,
        status: 'complete',
      });
      this.alertOwner(solution, existing, input.content);
      return {
        ok: true,
        conversationId: existing.id,
        message: null,
        humanReplying: true,
        awaitingReview: false,
        notices: [],
      };
    }
    if (solution.status !== 'active' || !config) {
      return {
        ok: false,
        status: 409,
        code: 'bot_paused',
        message: text(
          language,
          'Бот временно не отвечает. Оставьте контакт — вам ответят.',
          'The bot is not answering right now. Leave your contact and you will get a reply.',
        ),
      };
    }
    const owner = this.deps.owner(solution.ownerId);
    if (!owner) return notFound();

    // Диалог посетителя: чужой или неизвестный id — новый диалог.
    let conversation = existing;
    if (!conversation || conversation.visitorId !== input.visitorId) {
      conversation = await this.newConversation(solution, input.visitorId);
    }
    const userMessage = await this.save(solution, conversation, {
      role: 'user',
      content: input.content,
      model: null,
      offerContact: false,
      creditsUsd: 0,
      status: 'complete',
    });
    // Срок владельца истёк — разговор возвращается агенту, клиент видит уведомление.
    const released = await this.releaseExpired(solution, conversation, language);
    const reply = await this.respond(
      solution,
      config,
      owner,
      conversation,
      userMessage,
      {
        triggerKind: 'public_page',
        triggerRef: `conversation:${conversation.id}`,
        idempotencyKey: `bot_message:${userMessage.id}`,
      },
      undefined,
      false,
      visitorIp,
    );
    noteReplyOutcome(reply);
    return {
      ok: true,
      conversationId: conversation.id,
      message: reply.saved ? publicBotMessage(reply.saved) : null,
      humanReplying: reply.saved === null && !reply.draft,
      awaitingReview: reply.draft !== undefined,
      notices: released ? [publicBotMessage(released)] : [],
    };
  }

  /** Новый диалог посетителя (страница бота: id браузера; Telegram: `tg:<chat.id>`). */
  async newConversation(solution: Solution, visitorId: string): Promise<BotConversation> {
    const iso = this.now().toISOString();
    const conversation: BotConversation = {
      id: randomUUID(),
      solutionId: solution.id,
      ownerId: solution.ownerId,
      visitorId,
      messageCount: 0,
      createdAt: iso,
      updatedAt: iso,
    };
    await this.deps.store.createConversation(conversation);
    return conversation;
  }

  /** Сообщение клиента в диалоге канала (Telegram) — сохраняется до ответа `200` источнику. */
  async saveChannelMessage(
    solution: Solution,
    conversation: BotConversation,
    content: string,
    id: string,
  ): Promise<BotMessage> {
    return this.save(
      solution,
      conversation,
      {
        role: 'user',
        content,
        model: null,
        offerContact: false,
        creditsUsd: 0,
        status: 'complete',
      },
      id,
    );
  }

  /** Код доставки ответа агента, отправленного каналом (личный чат в режиме «Сам», шаг 1d). */
  async recordDelivery(solution: Solution, messageId: string, delivery: string): Promise<void> {
    await this.deps.store.setBotMessageDelivery(solution.id, messageId, delivery);
  }

  // ─── Этапы продажи в личном чате (builder/sales-stage.ts, PRODUCT_V2.md, 1.4) ─

  /**
   * Клиент написал в личном чате: «не пишите» — напоминаний больше нет, разговор закрыт; другое
   * сообщение открывает закрытый разговор снова (просьба не писать остаётся).
   */
  async noteSalesInbound(solutionId: string, conversationId: string, text: string): Promise<void> {
    const at = this.now().toISOString();
    const optOut = asksNotToWrite(text);
    await this.noteSales(async () => {
      if (optOut) {
        await this.deps.store.optOutFollowups(solutionId, conversationId, at);
        await this.setStage(solutionId, conversationId, 'closed', at);
      } else {
        const { store } = this.deps;
        await store.setSalesStage(solutionId, conversationId, 'qualify', ['closed'], at);
      }
    });
    // Отдельно: сбой этапа не должен оставить ждущее напоминание тому, кто уже ответил.
    await this.noteSales(async () => {
      await this.deps.followups?.()?.inbound(conversationId, optOut);
    });
  }

  /** Ответ агента (или правка владельца) ушёл клиенту: уточняем, назвали цену или передали человеку. */
  async noteSalesReply(
    solution: Solution,
    conversationId: string,
    text: string,
    offerContact: boolean,
  ): Promise<void> {
    await this.noteSales(async () => {
      await this.setStage(solution.id, conversationId, stageOfReply(text, offerContact));
      await this.deps.followups?.()?.replied(solution.ownerId, solution.id, conversationId);
    });
  }

  /** Владелец ведёт личный чат сам: написал клиенту из Telegram или нажал «Ответить самому». */
  async noteSalesHandover(solutionId: string, conversationId: string): Promise<void> {
    await this.noteSales(async () => {
      await this.setStage(solutionId, conversationId, 'handed_over');
      await this.deps.followups?.()?.handedOver(conversationId);
    });
  }

  /**
   * Владелец написал клиенту из Telegram: отправил готовое напоминание — этап прежний, иначе —
   * разговор передан ему.
   */
  async noteOwnerWrote(solutionId: string, conversationId: string): Promise<void> {
    let reminded = false;
    await this.noteSales(async () => {
      reminded = (await this.deps.followups?.()?.ownerWrote(conversationId)) ?? false;
    });
    if (!reminded) await this.noteSalesHandover(solutionId, conversationId);
  }

  private async setStage(
    solutionId: string,
    conversationId: string,
    stage: SalesStage,
    at = this.now().toISOString(),
  ): Promise<void> {
    await this.deps.store.setSalesStage(solutionId, conversationId, stage, SALES_FROM[stage], at);
  }

  /** Этап — отметка для напоминаний и отчёта: его сбой не должен мешать ответу клиенту. */
  private async noteSales(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      console.error('[sales] этап разговора не записан:', error);
    }
  }

  /** Сообщение диалога по id (обработчик канала после перезапуска). */
  async findMessage(
    solution: Solution,
    conversationId: string,
    messageId: string,
  ): Promise<BotMessage | null> {
    const history = await this.deps.store.botHistory(solution.id, conversationId, 100);
    return history.find((item) => item.id === messageId) ?? null;
  }

  /**
   * Проверка «личное» перед первым ответом в новом личном чате владельца (Telegram Business, шаг
   * 1c-2b). `verdict: null` — агент выключен (`code: 'no_agent'`), модель не ответила или ответ не
   * прочитался: чат не берётся и не исключается. Модель — без обучения на запросах: текст может быть
   * личным.
   */
  async checkBusinessChat(
    solution: Solution,
    text: string,
    taskId: string,
  ): Promise<{ verdict: PersonalVerdict | null; code: string | null }> {
    const config = await this.activeConfig(solution);
    const owner = this.deps.owner(solution.ownerId);
    if (!config || !owner || solution.status !== 'active')
      return { verdict: null, code: 'no_agent' };
    const checked = await withNoTraining(() =>
      this.deps.builder.personalCheck(
        {
          userId: owner.userId,
          plan: owner.plan,
          ...(owner.email ? { email: owner.email } : {}),
          isVip: owner.isVip,
          anonymous: false,
          language: config.language,
        },
        { taskId, agentName: config.name || solution.name, purpose: config.purpose, text },
      ),
    );
    return { verdict: checked.verdict, code: checked.code };
  }

  /**
   * Фраза напоминания по разговору (шаг 1e-3b); `null` — берётся шаблон. Сбой модели напоминанию не
   * мешает; причина — в `code`, без текста. Разговор — из личного чата: без обучения на запросах.
   */
  async followupLine(
    solution: Solution,
    taskId: string,
    language: Language,
    turns: readonly FollowupTurn[],
  ): Promise<{ line: string | null; code: string | null }> {
    const config = await this.activeConfig(solution);
    const owner = this.deps.owner(solution.ownerId);
    if (!config || !owner) return { line: null, code: 'no_agent' };
    const written = await withNoTraining(() =>
      this.deps.builder.followupLine(
        {
          userId: owner.userId,
          plan: owner.plan,
          ...(owner.email ? { email: owner.email } : {}),
          isVip: owner.isVip,
          anonymous: false,
          language,
        },
        {
          taskId,
          language,
          agentName: config.name || solution.name,
          purpose: config.purpose,
          turns,
        },
      ),
    );
    return { line: written.line, code: written.code };
  }

  /** Язык включённой версии агента (тексты канала без модели). */
  async channelLanguage(solution: Solution): Promise<Language | null> {
    return (await this.activeConfig(solution))?.language ?? null;
  }

  async getConversation(solution: Solution, conversationId: string) {
    return this.deps.store.getConversation(solution.id, conversationId);
  }

  /** Решение для канала: агент для клиентов, не черновик (выключенный — тоже, он принимает заявки). */
  async channelBot(solutionId: string, ownerId: string): Promise<Solution | null> {
    const solution = await this.deps.store.getSolution(ownerId, solutionId);
    if (!solution || solution.type !== 'customer_bot' || !solution.bot) return null;
    if (solution.status === 'draft' || solution.activeVersion === null) return null;
    return solution;
  }

  /**
   * Ответ канала (Telegram, docs/TELEGRAM_CHANNEL.md, раздел 3) на уже сохранённое сообщение
   * клиента — в исполнении, которое обработчик принял до `200` и взял (`claim`). Та же логика, что у
   * страницы бота: суточный потолок, тариф и счётчик, форма заявки, ответ модели.
   *
   * `journaled` — исполнение закрыл путь платформы; иначе его закрывает обработчик (`modelCalled` —
   * засчитать обращение).
   */
  async channelReply(input: {
    solution: Solution;
    conversation: BotConversation;
    userMessage: BotMessage;
    executionId: string;
    triggerRef: string;
    /** Строго по теме бизнеса (WhatsApp, docs/WHATSAPP_CHANNEL.md, раздел 9a). */
    strictTopic?: boolean;
    /**
     * Личный чат владельца в режиме «Сам» (docs/PRODUCT_V2.md, 1.6, шаг 1d): ответ агента
     * сохраняется и уходит сразу, без черновика. Без флага личный чат — всегда «Черновик».
     */
    autoSend?: boolean;
  }): Promise<ChannelReply> {
    const { solution, conversation, userMessage } = input;
    const config = await this.activeConfig(solution);
    const language = config?.language ?? 'ru';
    const skipped = (): ChannelReply => ({
      text: '',
      offerContact: false,
      modelCalled: false,
      journaled: false,
      skipped: true,
      costUsd: 0,
      creditsUsd: 0,
      errorCode: null,
      funding: 'balance',
      language,
    });
    // Разговор у владельца: агент молчит, владельцу — уведомление (docs/OWNER_TAKEOVER.md, 5).
    if (humanReplying(conversation, this.now())) {
      this.alertOwner(solution, conversation, userMessage.content);
      return skipped();
    }
    const released = await this.releaseExpired(solution, conversation, language);
    const withNotice = (reply: string) => (released ? `${released.content}\n\n${reply}` : reply);
    const owner = this.deps.owner(solution.ownerId);
    if (solution.status !== 'active' || !config || !owner) {
      return {
        text: withNotice(
          text(
            language,
            'Сейчас бот не отвечает. Оставьте имя и телефон — вам перезвонят.',
            'The bot is not answering right now. Leave your name and phone number and you will get a call back.',
          ),
        ),
        offerContact: true,
        modelCalled: false,
        journaled: false,
        costUsd: 0,
        creditsUsd: 0,
        errorCode: null,
        funding: 'balance',
        language,
      };
    }
    const reply = await this.respond(
      solution,
      config,
      owner,
      conversation,
      userMessage,
      { triggerKind: 'channel_event', triggerRef: input.triggerRef },
      input.executionId,
      input.strictTopic === true,
      undefined,
      input.autoSend === true,
    );
    noteReplyOutcome(reply);
    // «Черновик»: ответ ждёт владельца; клиенту — «Ответ проверяет сотрудник» раз в час.
    if (reply.draft && !reply.saved) {
      return {
        text: reply.hold
          ? withNotice(draftCustomerText.holding(language))
          : released
            ? released.content
            : '',
        offerContact: false,
        modelCalled: reply.modelCalled,
        journaled: reply.journaled,
        awaitingReview: true,
        costUsd: reply.costUsd,
        creditsUsd: reply.creditsUsd ?? 0,
        errorCode: null,
        funding: reply.funding,
        language,
      };
    }
    // Владелец взял разговор, пока модель отвечала: ответ агента не отправляется (раздел 5).
    if (!reply.saved) {
      return {
        ...skipped(),
        modelCalled: reply.modelCalled,
        journaled: reply.journaled,
        costUsd: reply.costUsd,
        funding: reply.funding,
      };
    }
    return {
      text: withNotice(reply.saved.content),
      offerContact: reply.saved.offerContact,
      messageId: reply.saved.id,
      modelCalled: reply.modelCalled,
      journaled: reply.journaled,
      costUsd: reply.costUsd,
      creditsUsd: reply.saved.creditsUsd,
      errorCode: reply.errorCode,
      funding: reply.funding,
      language,
    };
  }

  /**
   * Общая часть ответа посетителю (страница бота и каналы): потолок, тариф, форма заявки, модель.
   * Сообщение посетителя уже сохранено; история — без него.
   */
  private async respond(
    solution: Solution,
    config: AssistantConfig,
    owner: BotOwner,
    conversation: BotConversation,
    userMessage: BotMessage,
    trigger: Pick<BotAgentInput, 'triggerKind' | 'triggerRef' | 'idempotencyKey'>,
    runningExecutionId?: string,
    strictTopic = false,
    visitorIp?: string,
    autoSend = false,
  ): Promise<{
    /** `null` — владелец взял разговор, пока модель отвечала, или ответ ждёт владельца (`draft`). */
    saved: BotMessage | null;
    /** «Черновик»: ответ агента не сохранён в разговоре, а ждёт владельца. */
    draft?: BotReplyDraft;
    /** Клиенту канала — «Ответ проверяет сотрудник» (первый черновик за час). */
    hold?: boolean;
    /** Стоимость ответа модели для «расхода» (черновик: сообщения в разговоре нет). */
    creditsUsd?: number;
    modelCalled: boolean;
    journaled: boolean;
    costUsd: number;
    errorCode: string | null;
    funding: 'tier' | 'balance';
  }> {
    const bot = solution.bot!;
    const language = config.language;
    const history = (
      await this.deps.store.botHistory(solution.id, conversation.id, BOT_HISTORY + 1)
    )
      .filter((item) => item.id !== userMessage.id)
      .slice(-BOT_HISTORY);
    // Сценарии владельца (docs/CORE_V3.md): первое сообщение их запускает, вопросы задаёт агент.
    // До проверки объёма: строке в таблице и уведомлению модель не нужна.
    const scenario = {
      userId: owner.userId,
      agentId: solution.id,
      conversationId: conversation.id,
    };
    const questions =
      (await this.deps.scenarios?.before({
        ...scenario,
        // Личный чат: до первого ответа агента могли быть сообщения, на которые он не отвечал.
        first: !history.some((item) => item.role === 'assistant'),
        text: userMessage.content,
        channel: channelName(conversation, language),
        ...(/^wa:\d+$/.test(conversation.visitorId)
          ? { phone: conversation.visitorId.slice(3) }
          : {}),
      })) ?? [];
    // Клиент ответил, как прошёл визит: владелец узнаёт сразу, даже если модель сейчас не ответит.
    const visit =
      (await this.deps.reviews?.answer({
        userId: solution.ownerId,
        agentId: solution.id,
        conversationId: conversation.id,
        text: userMessage.content,
      })) ?? null;
    // Была ли уже форма заявки и оставлена ли заявка: показывать форму решает сервер
    // (builder/contact-policy.ts), модель только говорит, что нужен человек.
    const contactState = await this.deps.store.contactState(solution.id, conversation.id);
    // Личный чат владельца: ни формы, ни кнопки «Оставить заявку» там нет — просить контакт нечем.
    const personal = isBusinessChat(conversation);
    const contact = (wantsOffer: boolean): ContactDecision =>
      personal
        ? { offerContact: wantsOffer, note: null }
        : decideContact(wantsOffer, contactState, userMessage.content);

    // До вызова модели: суточный потолок бота (по стоимости ответов, из журнала), тариф и счётчик
    // обращений (P3). Тарифы выключены — решение только в лог «как было бы», а ответ оплачивает
    // баланс, как раньше.
    const usage = await this.todayUsage(solution.id);
    const overCap = toCredits(usage.creditsUsd) >= bot.dailyCapCredits;
    const tierUsage = this.deps.tierUsage;
    // Счётчик не прочитан (журнал недоступен): пока тарифы выключены — ответ как раньше; включены —
    // форма заявки без вызова модели (посетитель не видит ошибку, деньги не тратятся).
    let decision: TierDecision | null = null;
    let tierUnknown = false;
    if (tierUsage) {
      try {
        decision = await tierUsage.decision(owner.userId);
      } catch (error) {
        tierUnknown = tierEnforced();
        console.error('[tiers] решение не посчитано:', error);
      }
    }
    const tierFunded = decision !== null && tierEnforced();
    const funding = tierFunded ? ('tier' as const) : ('balance' as const);
    if (decision && !tierFunded) tierUsage!.shadow(owner.userId, decision);
    const blockedByTier = tierUnknown || (tierFunded && decision?.action !== 'answer');
    // Режим заявок: владелец узнаёт об этом письмом (один раз за период).
    if (tierFunded && decision?.action === 'leads_only') this.alert(owner.userId, decision);
    // Сторож расходов: суточный предел аккаунта или сервиса — без модели, как потолок бота.
    const costBlock = this.deps.costCheck?.(owner.userId) ?? null;
    if (costBlock?.scope === 'account') {
      void this.deps.costAlerts?.notify(costBlock).catch((error: unknown) => {
        console.error('[cost-guard] уведомление владельцу не отправлено:', error);
      });
    }
    const lowBalance =
      !tierFunded &&
      !tierUnknown &&
      this.deps.balanceUsd(owner.userId, owner.plan) < BOT_REPLY_CAP_USD;
    if (overCap || lowBalance || blockedByTier || costBlock) {
      const offer = contact(true);
      const saved = await this.save(solution, conversation, {
        role: 'assistant',
        content: offer.note
          ? applyContactNote(
              text(language, 'Сейчас я не могу ответить сам.', 'I cannot answer right now.'),
              offer.note,
              language,
            )
          : text(
              language,
              'Сейчас я не могу ответить сам. Оставьте, пожалуйста, имя и телефон или мессенджер — вам ответят.',
              'I cannot answer right now. Please leave your name and phone or messenger, and you will get a reply.',
            ),
        model: null,
        offerContact: offer.offerContact,
        creditsUsd: 0,
        status: 'complete',
      });
      return {
        saved,
        modelCalled: false,
        journaled: false,
        costUsd: 0,
        errorCode: null,
        funding,
      };
    }

    const caller: BuilderCaller = {
      userId: owner.userId,
      plan: owner.plan,
      ...(owner.email ? { email: owner.email } : {}),
      isVip: owner.isVip,
      anonymous: false,
      language,
    };
    // Уведомления о подключении человека модель не видит, ответы сотрудника — с пометкой.
    const dialog = [
      ...history
        .filter((item) => item.status === 'complete')
        .flatMap((item) => {
          const turn = modelTurn(item, language);
          return turn ? [turn] : [];
        }),
      { role: 'user' as const, content: userMessage.content },
    ];
    // Агент-работник: инструменты записи — только на пути платформы (у прежнего пути их нет).
    const worker =
      this.deps.platform?.enabled(solution.id) && this.deps.worker
        ? await this.deps.worker.turn({
            userId: owner.userId,
            solutionId: solution.id,
            bot,
            language,
            conversationId: conversation.id,
            visitorId: conversation.visitorId,
            message: userMessage.content,
            ...(visitorIp ? { ip: visitorIp } : {}),
          })
        : null;
    const answer = await this.answerBot(
      solution,
      config,
      solution.activeVersion ?? solution.currentVersion,
      caller,
      `bot:${conversation.id}`,
      dialog,
      trigger,
      tierFunded ? 'tier' : undefined,
      personal ? undefined : contactState,
      runningExecutionId,
      strictTopic,
      worker,
      personal,
      questions,
      visit ? visitRules(visit.service, language) : undefined,
    );
    // На тарифе баланс не списывается; суточный потолок бота считается по стоимости ответа.
    const replyCostUsd = tierFunded ? answer.costUsd : answer.creditsUsd;
    // Пока модель отвечала, владелец взял разговор: ответ агента не сохраняется и не уходит.
    const latest = await this.deps.store.getConversation(solution.id, conversation.id);
    if (latest && humanReplying(latest, this.now())) {
      return {
        saved: null,
        modelCalled: answer.model !== null,
        journaled: answer.journaled === true,
        costUsd: answer.costUsd,
        errorCode: null,
        funding,
      };
    }
    // Что клиент сказал, сценарий разбирает в фоне: ответ этого не ждёт.
    if (questions.length > 0) {
      void this.deps.scenarios?.after({
        ...scenario,
        language,
        turns: dialog.map((turn) => ({
          role: turn.role === 'user' ? 'customer' : 'business',
          text: turn.content,
        })),
      });
    }
    // Только рассуждения модели без ответа (оборвался на них) — как пустой ответ.
    if (answer.error || !withoutReasoning(answer.text).trim()) {
      const offer = contact(true);
      const saved = await this.save(solution, conversation, {
        role: 'assistant',
        content: offer.note
          ? applyContactNote(
              text(
                language,
                'Не получилось ответить. Попробуйте ещё раз.',
                'Could not answer. Try again.',
              ),
              offer.note,
              language,
            )
          : text(
              language,
              'Не получилось ответить. Попробуйте ещё раз или оставьте контакт — вам ответят.',
              'Could not answer. Try again or leave your contact and you will get a reply.',
            ),
        model: answer.model,
        offerContact: offer.offerContact,
        creditsUsd: replyCostUsd,
        status: 'error',
      });
      return {
        saved,
        modelCalled: answer.model !== null,
        journaled: answer.journaled === true,
        costUsd: answer.costUsd,
        errorCode: answer.error?.code ?? 'empty_reply',
        funding,
      };
    }
    const parsed = parseBotReply(answer.text);
    // Модель передала вопрос человеку текстом («уточнит администратор», «leave your contact»), но
    // без метки [[CONTACT]] или offer_contact: клиенту обещан сотрудник — форма всё равно нужна.
    // Показать ли её, решает decideContact (не больше раза за разговор).
    // Слова о визите владелец уже получил: ещё раз просить контакт незачем.
    const offer = contact(
      !visit?.first &&
        (parsed.offerContact || answer.offerContact === true || handsOverInText(parsed.text)),
    );
    const said = withReviewLinks(parsed.text, visit?.links ?? [], language);
    // «Ответа нет в данных владельца» — для сводки владельцу, форму не показывает.
    const noAnswer = parsed.noAnswer || answer.noAnswer === true;
    // «Черновик» (docs/DRAFT_MODE.md): ответ модели не сохраняется и не уходит, а ждёт владельца.
    // Обращение засчитывается: модель работала.
    // Личный чат владельца (Telegram Business, шаг 1c-2a) — «Черновик» с самым долгим сроком:
    // истёкший черновик там клиенту ничего не шлёт (docs/PRODUCT_V2.md, 1.6). Режим «Сам» (1d) —
    // ответ сразу.
    const draftMode = personal
      ? autoSend
        ? null
        : { enabled: true as const, minutes: DRAFT_MAX_MINUTES }
      : draftModeOf(bot);
    const breach = this.breachIn(solution, config, answer, dialog, parsed.text);
    const reason = breach ? breachText(breach) : undefined;
    if (draftMode) {
      const started = await this.startDraft(
        solution,
        conversation,
        userMessage,
        applyContactNote(said, offer.note, language),
        offer.offerContact,
        draftMode.minutes,
        reason,
      );
      tierUsage?.noteCounted(owner.userId);
      if (tierFunded && decision?.tier) {
        this.alert(owner.userId, decide(decision.tier, decision.used + 1, decision.periodEnd));
      }
      return {
        saved: null,
        draft: started.draft,
        hold: started.hold,
        creditsUsd: replyCostUsd,
        modelCalled: true,
        journaled: answer.journaled === true,
        costUsd: answer.costUsd,
        errorCode: null,
        funding,
      };
    }
    // Скидка больше разрешённой: ответ ждёт владельца, клиенту — «уточню» (docs/SKILLS_V4.md, 2.3).
    const held = reason
      ? await this.startDraft(
          solution,
          conversation,
          userMessage,
          applyContactNote(parsed.text, offer.note, language),
          offer.offerContact,
          DRAFT_MAX_MINUTES,
          reason,
        )
      : null;
    const shown = held
      ? { ...contact(true), text: draftCustomerText.discount(language, personal) }
      : { ...offer, text: said };
    const saved = await this.save(solution, conversation, {
      role: 'assistant',
      content: applyContactNote(shown.text, shown.note, language),
      model: answer.model,
      offerContact: shown.offerContact,
      ...(noAnswer ? { noAnswer: true } : {}),
      creditsUsd: replyCostUsd,
      status: 'complete',
    });
    tierUsage?.noteCounted(owner.userId);
    // Модели Auto сменились с последней проверки — проверить агента снова (builder/auto-check.ts).
    if (
      this.deps.builder.autoCheckOn(owner.userId, bot) &&
      modelsChanged(bot, this.deps.builder.autoModels())
    )
      this.deps.builder.scheduleAutoCheck(caller, solution.id, ['models']);
    // Засчитанный ответ на тарифе: перешли 80% (или в льготный объём) — письмо владельцу один раз.
    if (tierFunded && decision?.tier) {
      this.alert(owner.userId, decide(decision.tier, decision.used + 1, decision.periodEnd));
    }
    return {
      saved,
      ...(held ? { draft: held.draft } : {}),
      modelCalled: true,
      journaled: answer.journaled === true,
      costUsd: answer.costUsd,
      errorCode: null,
      funding,
    };
  }

  /**
   * Ответы и расход бота за сегодня (UTC) — суточный потолок и «сегодня» в кабинете. Из журнала
   * исполнений (platform/bot-spend.ts): удалённый разговор не уменьшает расход. Журнала нет или он
   * не прочитался — по сохранённым ответам бота, как до журнала.
   */
  private async todayUsage(solutionId: string): Promise<{ replies: number; creditsUsd: number }> {
    const since = dayStart(this.now());
    const journal = this.deps.journal;
    if (journal) {
      try {
        const spend = await journal.botSpendSince(solutionId, since);
        return { replies: spend.replies, creditsUsd: spend.spendUsd };
      } catch (error) {
        console.error(
          '[bot] расход за сегодня не прочитан из журнала, считаю по сообщениям:',
          error,
        );
      }
    }
    return this.deps.store.botUsageSince(solutionId, since);
  }

  /** Письмо об объёме тарифа — без ожидания: ответ посетителю не ждёт почту и хранилище. */
  private alert(userId: string, decision: TierDecision): void {
    void this.deps.tierAlerts?.check(userId, decision).catch((error: unknown) => {
      console.error('[tiers] письмо об объёме не отправлено:', error);
    });
  }

  /**
   * Ответ бота. Флаг пути платформы выключен (по умолчанию) — ровно прежний вызов builder.answer.
   * Включён — ядро цикла агента (builder/bot-agent.ts) с тем же промптом, потолками и учётом; если
   * путь платформы недоступен до первого вызова модели (журнал не записался), ответ идёт прежним путём.
   */
  private async answerBot(
    solution: Solution,
    config: AssistantConfig,
    version: number,
    caller: BuilderCaller,
    gatewayConversationId: string,
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
    trigger: Pick<BotAgentInput, 'triggerKind' | 'triggerRef' | 'idempotencyKey'>,
    funding?: BotAgentInput['funding'],
    contactState?: ContactState,
    runningExecutionId?: string,
    strictTopic = false,
    worker: WorkerTurn | null = null,
    personal = false,
    questions: readonly BotQuestion[] = [],
    visit?: string,
  ): Promise<BotAnswer> {
    const facts = (await this.deps.facts?.(solution.ownerId, solution.id)) ?? [];
    const open = (await this.deps.files?.(solution.ownerId)) ?? null;
    const found: string[] = [];
    const files = open && {
      ...open,
      search: async (query: string) => {
        const pieces = await open.search(query);
        found.push(...pieces);
        return pieces;
      },
    };
    const question = messages.findLast(({ role }) => role === 'user')?.content ?? '';
    const ready = (await files?.search(question)) ?? [];
    const price = this.deps.discounts?.(solution.ownerId)
      ? { rule: solution.bot?.discount ?? null }
      : undefined;
    const platform = this.deps.platform;
    if (platform && solution.bot && platform.enabled(solution.id)) {
      try {
        const answer = await platform.answer({
          caller,
          solutionId: solution.id,
          version,
          config,
          bot: solution.bot,
          ...(facts.length > 0 ? { facts } : {}),
          ...(files ? { files: { ...files, ready } } : {}),
          gatewayConversationId,
          ...trigger,
          messages,
          maxOutputTokens: BOT_REPLY_TOKENS,
          replyCapUsd: BOT_REPLY_CAP_USD,
          ...(funding ? { funding } : {}),
          ...(contactState ? { contactState } : {}),
          ...(runningExecutionId ? { runningExecutionId } : {}),
          ...(strictTopic ? { strictTopic } : {}),
          ...(personal ? { personal } : {}),
          ...(questions.length > 0 ? { questions } : {}),
          ...(price ? { price } : {}),
          ...(visit ? { visit } : {}),
          ...(worker ? { worker } : {}),
        });
        // Путь платформы сам закрывает исполнение (в том числе принятое каналом).
        return { ...answer, facts, found, journaled: true };
      } catch (error) {
        if (!(error instanceof PlatformUnavailableError)) throw error;
        console.error(`[bot] путь платформы недоступен, ответ прежним путём: ${error.message}`);
      }
    }
    // Прежний путь тоже оставляет исполнение в журнале (кроме пробы владельца и исполнения, которое
    // закрывает канал): по журналу считаются суточный потолок и обращения тарифа.
    const executionId =
      runningExecutionId === undefined && trigger.triggerKind !== 'manual'
        ? await this.startLegacyExecution(caller.userId, solution.id, version, trigger, messages)
        : null;
    let answer: Awaited<ReturnType<BuilderService['answer']>> | null = null;
    try {
      answer = await this.deps.builder.answer(
        caller,
        null,
        gatewayConversationId,
        buildBotInstructions(
          withFacts(withFound(config, ready), facts),
          solution.bot!,
          contactState,
          {
            strictTopic,
            personal,
            questions,
            price,
            visit,
          },
        ),
        messages,
        {
          solutionId: solution.id,
          maxOutputTokens: BOT_REPLY_TOKENS,
          maxChargeUsd: BOT_REPLY_CAP_USD,
          replaceSystemPrompt: true,
          ...(funding ? { funding } : {}),
        },
      );
    } finally {
      if (executionId)
        await this.finishLegacyExecution(executionId, caller.userId, answer, funding);
    }
    return { ...answer, facts, found, journaled: executionId !== null };
  }

  /** Обещает ли ответ скидку, которой владелец не разрешал; закрыто или нет — `null`. */
  private breachIn(
    solution: Solution,
    config: AssistantConfig,
    { facts = [], found = [] }: BotAnswer,
    dialog: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>,
    reply: string,
  ): DiscountBreach | null {
    const { bot } = solution;
    if (!bot || !this.deps.discounts?.(solution.ownerId)) return null;
    const own = [
      config.knowledge,
      config.instructions,
      ...config.examples.map(({ output }) => output),
      ...bot.corrections.map(({ answer }) => answer),
      ...(bot.worker?.services ?? []).map(({ name, price }) => `${name} ${price ?? ''}`),
      ...facts.map(({ text: known }) => known),
      ...found,
    ];
    return discountBreach(reply, {
      rule: bot.discount ?? null,
      owner: own.filter(Boolean).join('\n'),
      customer: dialog.filter(({ role }) => role === 'user').map(({ content }) => content),
    });
  }

  /**
   * Исполнение прежнего пути в журнале (как у пути платформы, без снимка спецификации). Журнал не
   * записался или такое исполнение уже есть — ответ всё равно идёт, без строки журнала.
   */
  private async startLegacyExecution(
    userId: string,
    solutionId: string,
    version: number,
    trigger: Pick<BotAgentInput, 'triggerKind' | 'triggerRef' | 'idempotencyKey'>,
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  ): Promise<string | null> {
    const journal = this.deps.journal;
    if (!journal) return null;
    const id = `exec_${randomUUID()}`;
    try {
      const started = await journal.start({
        id,
        userId,
        solutionId,
        solutionVersion: version,
        deploymentId: null,
        triggerKind: trigger.triggerKind,
        triggerRef: trigger.triggerRef,
        ...(trigger.idempotencyKey ? { idempotencyKey: trigger.idempotencyKey } : {}),
        inputMeta: {
          messages: messages.length,
          lastUserChars: messages.at(-1)?.content.length ?? 0,
        },
        traceId: id,
      });
      return started.duplicate ? null : id;
    } catch (error) {
      console.error('[bot] исполнение прежнего пути не записано в журнал:', error);
      return null;
    }
  }

  private async finishLegacyExecution(
    executionId: string,
    userId: string,
    answer: Awaited<ReturnType<BuilderService['answer']>> | null,
    funding: BotAgentInput['funding'],
  ): Promise<void> {
    const failed = !answer || answer.error !== null || !withoutReasoning(answer.text).trim();
    try {
      await this.deps.journal!.finish(executionId, userId, {
        status: failed ? 'failed' : 'succeeded',
        stopReason: failed ? 'error' : 'answer',
        costUsd: answer?.costUsd ?? 0,
        creditsUsd: answer?.creditsUsd ?? 0,
        outputMeta: {
          path: 'legacy',
          // Модель вызывалась — обращение засчитывается (platform/request-count.ts).
          steps: answer?.model ? 1 : 0,
          chars: answer?.text.length ?? 0,
          funding: funding ?? 'balance',
        },
        error: failed ? { code: answer?.error?.code ?? (answer ? 'empty_reply' : 'error') } : null,
      });
    } catch (error) {
      console.error(`[bot] исполнение ${executionId} не закрыто в журнале:`, error);
    }
  }

  private async save(
    solution: Solution,
    conversation: BotConversation,
    message: Omit<BotMessage, 'id' | 'conversationId' | 'solutionId' | 'ownerId' | 'createdAt'>,
    id: string = randomUUID(),
    createdAt: string = this.now().toISOString(),
  ): Promise<BotMessage> {
    const saved: BotMessage = {
      id,
      conversationId: conversation.id,
      solutionId: solution.id,
      ownerId: solution.ownerId,
      createdAt,
      ...message,
    };
    await this.deps.store.addBotMessage(saved);
    // «Не пишите» — в любом канале и кто бы сейчас ни отвечал: первыми больше не пишем.
    if (saved.role === 'user' && asksNotToWrite(saved.content)) {
      await this.noteSales(() =>
        this.deps.store.optOutFollowups(solution.id, conversation.id, createdAt),
      );
    }
    return saved;
  }

  // ─── «Ответить самому» (docs/OWNER_TAKEOVER.md) ─────────────────────────────

  /** Разговор сейчас ведёт владелец (часы сервиса — те же, что у ответа агента). */
  isHumanReplying(conversation: BotConversation): boolean {
    return humanReplying(conversation, this.now());
  }

  /**
   * Срок владельца истёк (30 минут без действий): разговор возвращается агенту, уведомление
   * сохраняется в разговоре. Условие на прочитанную активность не затирает свежий ответ владельца.
   * Возвращает уведомление, если разговор вернулся сейчас.
   */
  private async releaseExpired(
    solution: Solution,
    conversation: BotConversation,
    language: Language,
  ): Promise<BotMessage | null> {
    const takeover = conversation.takeover;
    if (!takeover || humanReplying(conversation, this.now())) return null;
    const released = await this.deps.store.releaseConversation(
      solution.id,
      conversation.id,
      takeover.activeAt,
    );
    if (!released) return null;
    return this.saveNotice(solution, conversation, 'released', language);
  }

  private async saveNotice(
    solution: Solution,
    conversation: BotConversation,
    kind: 'takeover' | 'released',
    language: Language,
    createdAt?: string,
  ): Promise<BotMessage> {
    const config = await this.activeConfig(solution);
    return this.save(
      solution,
      conversation,
      {
        role: 'assistant',
        content: takeoverNotice(kind, config?.name ?? solution.name, language),
        model: null,
        offerContact: false,
        creditsUsd: 0,
        status: 'complete',
        author: 'notice',
        notice: kind,
      },
      undefined,
      createdAt,
    );
  }

  /** Сообщение не от агента — в канал клиента: Telegram и WhatsApp `notifyCustomer`, сайт — уже в чате. */
  private async deliverToCustomer(
    solution: Solution,
    conversation: BotConversation,
    content: string,
    options: { offerContact?: boolean; agent?: boolean } = {},
  ): Promise<string> {
    const channel = conversationChannel(conversation);
    if (channel === 'web') return 'in_chat';
    if (!this.deps.customers) return 'no_channel';
    const extra = {
      ...(options.offerContact ? { offerContact: true } : {}),
      ...(options.agent && isBusinessChat(conversation) ? { agent: true } : {}),
    };
    try {
      return await this.deps.customers(
        channel,
        solution.id,
        conversation.visitorId,
        content,
        ...(Object.keys(extra).length > 0 ? [extra] : []),
      );
    } catch (error) {
      console.error('[takeover] сообщение клиенту не отправлено:', error);
      return 'error';
    }
  }

  /** Клиент написал, пока разговор у владельца: Telegram владельцу, не чаще раза в 5 минут. */
  private alertOwner(solution: Solution, conversation: BotConversation, question: string): void {
    const alert = this.deps.ownerAlert;
    if (!alert || !alert.canNotify(solution.ownerId)) return;
    const now = this.now().getTime();
    const last = this.alerted.get(conversation.id);
    if (last !== undefined && now - last < TAKEOVER_ALERT_MS) return;
    this.alerted.set(conversation.id, now);
    // Старые отметки не копятся: остаются только свежие.
    if (this.alerted.size > 1000) {
      for (const [key, at] of this.alerted)
        if (now - at >= TAKEOVER_ALERT_MS) this.alerted.delete(key);
    }
    const link = alert.link(solution.id, conversation.id);
    void alert
      .notify(solution.ownerId, takeoverAlertText(solution.name, question, link), link)
      .catch((error: unknown) => {
        console.error('[takeover] уведомление владельцу не отправлено:', error);
      });
  }

  /**
   * Разговор владельца, где можно ответить самому: свой бот, свой разговор. WhatsApp — тоже; вне
   * окна 24 часа доставка вернёт `outside_window` (WhatsApp `notifyCustomer`).
   */
  private async takeoverTarget(
    ownerId: string,
    id: string,
    conversationId: string,
  ): Promise<{ solution: Solution; conversation: BotConversation; language: Language } | BotError> {
    const solution = await this.ownBot(ownerId, id);
    const conversation = solution
      ? await this.deps.store.getConversation(solution.id, conversationId)
      : null;
    if (!solution || !conversation || conversation.ownerId !== ownerId) {
      return { ok: false, status: 404, code: 'not_found', message: 'Диалог не найден' };
    }
    const language = (await this.activeConfig(solution))?.language ?? 'ru';
    return { solution, conversation, language };
  }

  /**
   * Взять разговор (или продлить): агент молчит. Новое подключение — уведомление клиенту в его
   * канал и в разговор.
   */
  async takeOver(
    ownerId: string,
    id: string,
    conversationId: string,
  ): Promise<
    | Ok<{
        takeover: { since: string; until: string };
        notice: BotMessage | null;
        conversation: BotConversation;
      }>
    | BotError
  > {
    const target = await this.takeoverTarget(ownerId, id, conversationId);
    if ('ok' in target) return target;
    const now = this.now();
    const result = await this.deps.store.takeOverConversation(
      ownerId,
      target.solution.id,
      conversationId,
      now.toISOString(),
      staleBefore(now),
    );
    if (!result) return { ok: false, status: 404, code: 'not_found', message: 'Диалог не найден' };
    // «Черновик»: ждущий черновик отменяется — дальше отвечает владелец (DRAFT_MODE.md, раздел 2).
    await this.cancelDrafts(target.solution, { conversationId }, 'takeover');
    if (isBusinessChat(result.conversation))
      await this.noteSalesHandover(target.solution.id, conversationId);
    let notice: BotMessage | null = null;
    // Личный чат владельца: клиент и так пишет владельцу — уведомления «подключился сотрудник» нет.
    if (result.started && !isBusinessChat(result.conversation)) {
      notice = await this.saveNotice(
        target.solution,
        result.conversation,
        'takeover',
        target.language,
        now.toISOString(),
      );
      const delivery = await this.deliverToCustomer(
        target.solution,
        result.conversation,
        notice.content,
      );
      if (delivery !== 'in_chat') {
        await this.deps.store.setBotMessageDelivery(target.solution.id, notice.id, delivery);
        notice = { ...notice, delivery };
      }
    }
    return {
      ok: true,
      // Только что взят или продлён: активность — `now`, срок не истёк.
      takeover: takeoverView(result.conversation, now)!,
      notice,
      conversation: result.conversation,
    };
  }

  /** Вернуть разговор агенту: уведомление клиенту, если разговор был у владельца. */
  async release(
    ownerId: string,
    id: string,
    conversationId: string,
  ): Promise<Ok<{ notice: BotMessage | null }> | BotError> {
    const target = await this.takeoverTarget(ownerId, id, conversationId);
    if ('ok' in target) return target;
    const wasActive = humanReplying(target.conversation, this.now());
    const released = await this.deps.store.releaseConversation(
      target.solution.id,
      conversationId,
      null,
    );
    // Срок уже истёк: клиенту уведомление придёт перед следующим ответом агента — не сейчас.
    // Личный чат владельца: уведомлений нет.
    if (!released || !wasActive || isBusinessChat(target.conversation))
      return { ok: true, notice: null };
    let notice = await this.saveNotice(
      target.solution,
      target.conversation,
      'released',
      target.language,
    );
    const delivery = await this.deliverToCustomer(
      target.solution,
      target.conversation,
      notice.content,
    );
    if (delivery !== 'in_chat') {
      await this.deps.store.setBotMessageDelivery(target.solution.id, notice.id, delivery);
      notice = { ...notice, delivery };
    }
    return { ok: true, notice };
  }

  /**
   * Ответ владельца клиенту: берёт разговор (если он ещё не у владельца), сохраняется в разговоре и
   * уходит в канал клиента. Повтор с тем же `clientMessageId` второй раз не отправляется.
   */
  async ownerReply(
    ownerId: string,
    id: string,
    conversationId: string,
    input: { content: string; clientMessageId: string },
  ): Promise<
    | Ok<{
        message: BotMessage;
        notice: BotMessage | null;
        takeover: { since: string; until: string };
        duplicate: boolean;
      }>
    | BotError
  > {
    const messageId = `own_${input.clientMessageId}`;
    const target = await this.takeoverTarget(ownerId, id, conversationId);
    if ('ok' in target) return target;
    const { solution } = target;
    const repeated = await this.findMessage(solution, conversationId, messageId);
    const taken = await this.takeOver(ownerId, id, conversationId);
    if (!taken.ok) return taken;
    if (repeated) {
      return {
        ok: true,
        message: repeated,
        notice: taken.notice,
        takeover: taken.takeover,
        duplicate: true,
      };
    }
    // Уведомление о подключении — раньше ответа в истории разговора.
    const at = new Date(this.now().getTime() + (taken.notice ? 1 : 0)).toISOString();
    const message: BotMessage = {
      id: messageId,
      conversationId,
      solutionId: solution.id,
      ownerId: solution.ownerId,
      role: 'assistant',
      content: input.content,
      model: null,
      offerContact: false,
      creditsUsd: 0,
      status: 'complete',
      author: 'owner',
      createdAt: at,
    };
    if (!(await this.deps.store.addBotMessageOnce(message))) {
      // Тот же id сохранил параллельный запрос: он и отправит.
      const existing = await this.findMessage(solution, conversationId, messageId);
      if (!existing || existing.author !== 'owner') {
        return { ok: false, status: 409, code: 'conflict', message: 'Повторите отправку.' };
      }
      return {
        ok: true,
        message: existing,
        notice: taken.notice,
        takeover: taken.takeover,
        duplicate: true,
      };
    }
    const delivery = await this.deliverToCustomer(solution, taken.conversation, input.content);
    await this.deps.store.setBotMessageDelivery(solution.id, messageId, delivery);
    // Владелец ответил: следующее сообщение клиента — снова уведомление (с телефона владелец иначе
    // не узнал бы об ответе клиента в ближайшие 5 минут).
    this.alerted.delete(conversationId);
    void this.learn(solution, message, { source: 'owner_reply', ref: messageId, draft: null });
    return {
      ok: true,
      message: { ...message, delivery },
      notice: taken.notice,
      takeover: taken.takeover,
      duplicate: false,
    };
  }

  // ─── Ответ из Telegram (docs/OWNER_TAKEOVER.md, раздел 13) ─────────────────

  /**
   * Разговор, о котором сообщение бота Ketner (уведомление или вопрос «Ответить клиенту»): ссылка в
   * его тексте лишь указывает разговор, а право — как в кабинете: свой бот, свой разговор.
   */
  private async telegramTarget(
    ownerId: string,
    botText: string | undefined,
  ): Promise<
    | { solution: Solution; conversation: BotConversation; language: Language; link: string }
    | BotError
    | null
  > {
    const found = takeoverLinkOf(botText);
    if (!found) return null;
    const target = await this.takeoverTarget(ownerId, found.solutionId, found.conversationId);
    if ('ok' in target) return target;
    const link =
      this.deps.ownerAlert?.link(target.solution.id, target.conversation.id) ??
      `/solutions/${target.solution.id}?conversation=${target.conversation.id}`;
    return { ...target, link };
  }

  /** «✍️ Ответить клиенту»: текст вопроса с `force_reply` (HTML) или отказ. `null` — не про это. */
  async telegramReplyPrompt(
    ownerId: string,
    botText: string | undefined,
  ): Promise<{ ok: true; html: string } | { ok: false; message: string } | null> {
    const target = await this.telegramTarget(ownerId, botText);
    if (!target) return null;
    if ('ok' in target) return { ok: false, message: telegramRefusal(target) };
    return { ok: true, html: takeoverPromptText(target.solution.name, target.link) };
  }

  /**
   * Ответ владельца на уведомление или на вопрос «Ответить клиенту»: то же, что ответ из кабинета
   * (берёт разговор, сохраняется, уходит в канал клиента). Повтор того же сообщения Telegram —
   * тот же `clientMessageId`, второй раз не отправляется. `null` — ответ не на такое сообщение.
   */
  async telegramReply(
    ownerId: string,
    botText: string | undefined,
    content: string | undefined,
    key: { chatId: number | string; messageId: number },
  ): Promise<{ ok: boolean; message: string } | null> {
    const found = takeoverLinkOf(botText);
    if (!found) return null;
    const text = content?.trim() ?? '';
    if (!text) {
      return { ok: false, message: 'Пока можно ответить клиенту только текстом.' };
    }
    if (text.length > TAKEOVER_REPLY_CHARS) {
      return {
        ok: false,
        message: `Ответ длиннее ${TAKEOVER_REPLY_CHARS} символов (${text.length}). Сократите и ответьте ещё раз.`,
      };
    }
    const target = await this.telegramTarget(ownerId, botText);
    if (!target) return null;
    if ('ok' in target) return { ok: false, message: telegramRefusal(target) };
    const result = await this.ownerReply(ownerId, target.solution.id, target.conversation.id, {
      content: text,
      clientMessageId: telegramReplyId(key.chatId, key.messageId),
    });
    if (!result.ok) return { ok: false, message: telegramRefusal(result) };
    if (result.duplicate) return { ok: true, message: 'Этот ответ уже отправлен.' };
    const resumed = result.notice
      ? '\nРазговор снова ведёте вы: агент молчит, пока вы не вернёте его агенту.'
      : '';
    return { ok: true, message: `${deliveryNote(result.message.delivery)}${resumed}` };
  }

  /** «↩️ Вернуть агенту» из уведомления. `null` — не про это. */
  async telegramRelease(
    ownerId: string,
    botText: string | undefined,
  ): Promise<{ ok: boolean; message: string } | null> {
    const target = await this.telegramTarget(ownerId, botText);
    if (!target) return null;
    if ('ok' in target) return { ok: false, message: telegramRefusal(target) };
    const result = await this.release(ownerId, target.solution.id, target.conversation.id);
    if (!result.ok) return { ok: false, message: telegramRefusal(result) };
    return {
      ok: true,
      message: result.notice
        ? 'Разговор возвращён агенту, клиенту — уведомление.'
        : 'Разговор уже у агента.',
    };
  }

  // ─── «Черновик» (docs/DRAFT_MODE.md) ───────────────────────────────────────

  /**
   * Ответ агента становится ждущим черновиком (прежний ждущий в разговоре — `superseded`), владельцу
   * — сообщение с кнопками. `hold` — первый черновик разговора за час: клиенту канала «Ответ
   * проверяет сотрудник».
   */
  private async startDraft(
    solution: Solution,
    conversation: BotConversation,
    question: BotMessage,
    content: string,
    offerContact: boolean,
    minutes: number,
    reason?: string,
  ): Promise<{ draft: BotReplyDraft; hold: boolean }> {
    const now = this.now();
    const iso = now.toISOString();
    const last = await this.deps.store.lastDraftAt(solution.id, conversation.id);
    const draft: BotReplyDraft = {
      id: newDraftId(),
      ownerId: solution.ownerId,
      solutionId: solution.id,
      conversationId: conversation.id,
      questionMessageId: question.id,
      content: content.slice(0, 4000),
      offerContact,
      status: 'pending',
      decideUntil: new Date(now.getTime() + minutes * 60_000).toISOString(),
      decidedAt: null,
      sentMessageId: null,
      ownerChat: null,
      editPromptMessageId: null,
      createdAt: iso,
      updatedAt: iso,
    };
    const { superseded } = await this.deps.store.createDraft(draft);
    for (const old of superseded) await this.closeOwnerMessage(solution, old);
    await this.notifyDraftOwner(solution, draft, question.content, minutes, reason);
    return {
      draft,
      // В личный чат «Ответ проверяет сотрудник» не уходит.
      hold:
        !isBusinessChat(conversation) &&
        (last === null || now.getTime() - Date.parse(last) >= DRAFT_HOLD_REPEAT_MS),
    };
  }

  /** Владельцу: бот Ketner с кнопками; без Telegram — письмо (не чаще раза в 15 минут на агента). */
  private async notifyDraftOwner(
    solution: Solution,
    draft: BotReplyDraft,
    question: string,
    minutes: number,
    reason?: string,
  ): Promise<void> {
    const channel = this.deps.drafts;
    if (!channel) return;
    const link = channel.link(solution.id, draft.conversationId);
    try {
      if (channel.canNotify(solution.ownerId)) {
        const sent = await channel.notify(
          solution.ownerId,
          draftOwnerText({
            botName: solution.name,
            question,
            content: draft.content,
            minutes,
            reason,
          }),
          draft.id,
          link,
        );
        if (sent) {
          await this.deps.store.setDraftOwnerMessage(draft.id, sent.chatId, sent.messageId);
          draft.ownerChat = sent;
        }
        return;
      }
      if (!channel.email) return;
      const now = this.now().getTime();
      const last = this.draftEmailed.get(solution.id);
      if (last !== undefined && now - last < DRAFT_EMAIL_MS) return;
      this.draftEmailed.set(solution.id, now);
      await channel.email(solution.ownerId, draftEmailText(solution.name, link, reason));
    } catch (error) {
      console.error('[draft] уведомление владельцу не отправлено:', error);
    }
  }

  /** Итог в сообщении владельцу, кнопки сняты. Сбой — в лог: решение уже записано. */
  private async closeOwnerMessage(
    solution: Solution,
    draft: BotReplyDraft,
    reason?: 'takeover' | 'off',
  ): Promise<void> {
    const channel = this.deps.drafts;
    if (!channel || !draft.ownerChat) return;
    try {
      const question = await this.findMessage(
        solution,
        draft.conversationId,
        draft.questionMessageId,
      );
      await channel.close(
        draft.ownerChat.chatId,
        draft.ownerChat.messageId,
        draftOwnerText({
          botName: solution.name,
          question: question?.content ?? '',
          content: draft.content,
          minutes: 0,
          outcome: draftOutcome(draft.status, reason),
        }),
        channel.link(solution.id, draft.conversationId),
      );
    } catch (error) {
      console.error('[draft] итог в сообщении владельцу не записан:', error);
    }
  }

  /**
   * Клиент ждал ответа, а его не будет (срок вышел, «Черновик» выключен): сообщение с предложением
   * оставить контакт — в разговоре и в канале клиента (Telegram и WhatsApp — с диалогом заявки).
   */
  private async offerContactAfterDraft(solution: Solution, draft: BotReplyDraft): Promise<void> {
    const conversation = await this.deps.store.getConversation(solution.id, draft.conversationId);
    // Личный чат владельца: молчание лучше чужой фразы (docs/PRODUCT_V2.md, 1.6).
    if (!conversation || isBusinessChat(conversation)) return;
    const language = (await this.activeConfig(solution))?.language ?? 'ru';
    const state = await this.deps.store.contactState(solution.id, conversation.id);
    const content = draftCustomerText.expired(language);
    const saved = await this.save(solution, conversation, {
      role: 'assistant',
      content,
      model: null,
      offerContact: !state.leadLeft,
      creditsUsd: 0,
      status: 'complete',
    });
    const delivery = await this.deliverToCustomer(solution, conversation, content, {
      offerContact: !state.leadLeft,
    });
    if (delivery !== 'in_chat')
      await this.deps.store.setBotMessageDelivery(solution.id, saved.id, delivery);
  }

  /** Отменить ждущие черновики (взял разговор, выключил «Черновик»). */
  private async cancelDrafts(
    solution: Solution,
    where: { conversationId: string } | { solutionId: string },
    reason: 'takeover' | 'off',
  ): Promise<void> {
    const closed = await this.deps.store.closeDrafts(where, 'cancelled', this.now().toISOString());
    for (const draft of closed) {
      // Владелец ответит сам — предложения контакта нет; выключил «Черновик» — клиент ждал ответа.
      if (reason === 'off') await this.offerContactAfterDraft(solution, draft);
      await this.closeOwnerMessage(solution, draft, reason);
    }
  }

  /**
   * Обход сроков (раз в минуту): истёкшие черновики — `expired`, клиенту предложение оставить
   * контакт, кнопки у владельца сняты. Сбой отправки — в лог, без повтора (статус уже записан).
   */
  async expireDrafts(limit = 50): Promise<number> {
    const closed = await this.deps.store.closeDrafts(
      { due: true },
      'expired',
      this.now().toISOString(),
      limit,
    );
    for (const draft of closed) {
      try {
        const solution = await this.deps.store.getSolution(draft.ownerId, draft.solutionId);
        if (!solution) continue;
        await this.offerContactAfterDraft(solution, draft);
        await this.closeOwnerMessage(solution, draft);
      } catch (error) {
        console.error(`[draft] черновик ${draft.id}: срок вышел, клиенту не отправлено:`, error);
      }
    }
    return closed.length;
  }

  /** Ждущие черновики агента и счётчики за 7 дней («пора выключать»). */
  async drafts(ownerId: string, id: string) {
    const solution = await this.ownBot(ownerId, id);
    if (!solution) return null;
    const since = new Date(this.now().getTime() - DRAFT_STATS_DAYS * 86_400_000).toISOString();
    return {
      enabled: draftModeOf(solution.bot) !== null,
      drafts: (await this.deps.store.listPendingDrafts(ownerId, id)).map(draftView),
      stats: { days: DRAFT_STATS_DAYS, ...(await this.deps.store.draftStats(id, since)) },
    };
  }

  /**
   * Решение владельца (кабинет или кнопка в Telegram): «Отправить» — ответ агента как есть,
   * «Исправить» — текст владельца. Одна команда в хранилище; доставка в канал — после записи.
   * `solutionId` — из адреса кабинета (чужой агент — «не найден»), у кнопки его нет.
   */
  async decideDraft(
    ownerId: string,
    draftId: string,
    action: { kind: 'send' } | { kind: 'edit'; content: string },
    solutionId?: string,
  ): Promise<Ok<{ message: BotMessage; draft: BotReplyDraft }> | BotError> {
    const notFoundDraft: BotError = {
      ok: false,
      status: 404,
      code: 'not_found',
      message: draftRefusal('not_found'),
    };
    const found = await this.deps.store.getDraft(ownerId, draftId);
    if (!found || (solutionId !== undefined && found.solutionId !== solutionId))
      return notFoundDraft;
    const solution = await this.ownBot(ownerId, found.solutionId);
    const conversation = solution
      ? await this.deps.store.getConversation(solution.id, found.conversationId)
      : null;
    if (!solution || !conversation) return notFoundDraft;
    const edited = action.kind === 'edit';
    const content = edited ? action.content : found.content;
    // Исправленный владельцем ответ — без формы заявки: текст писал человек.
    const offerContact = edited ? false : found.offerContact;
    const message: BotMessage = {
      id: randomUUID(),
      conversationId: conversation.id,
      solutionId: solution.id,
      ownerId: solution.ownerId,
      role: 'assistant',
      content,
      model: null,
      offerContact,
      reviewed: edited ? 'edited' : 'sent',
      creditsUsd: 0,
      status: 'complete',
      createdAt: this.now().toISOString(),
    };
    const result = await this.deps.store.decideDraft(
      ownerId,
      draftId,
      edited ? 'edited' : 'sent',
      message,
    );
    if (!result.ok) {
      if (result.reason === 'not_found') return notFoundDraft;
      const expired =
        result.reason === 'expired' ||
        result.draft?.status === 'expired' ||
        (result.draft?.status === 'pending' && result.draft.decideUntil <= message.createdAt);
      return {
        ok: false,
        status: 409,
        code: expired ? 'draft_expired' : 'draft_decided',
        message: draftRefusal(expired ? 'expired' : 'decided', result.draft ?? undefined),
      };
    }
    const delivery = await this.deliverToCustomer(solution, conversation, content, {
      offerContact,
      agent: !edited,
    });
    if (delivery !== 'in_chat')
      await this.deps.store.setBotMessageDelivery(solution.id, message.id, delivery);
    if (delivery === 'sent' && isBusinessChat(conversation))
      await this.noteSalesReply(solution, conversation.id, content, offerContact);
    await this.closeOwnerMessage(solution, result.draft);
    if (edited) {
      void this.learn(solution, message, {
        source: 'draft_edit',
        ref: draftId,
        draft: found.content,
        questionId: found.questionMessageId,
      });
    }
    return {
      ok: true,
      message: delivery === 'in_chat' ? message : { ...message, delivery },
      draft: result.draft,
    };
  }

  /** В фоне: клиент ответ уже получил. Вопрос клиента нужен, чтобы понять, о чём ответ. */
  private async learn(
    solution: Solution,
    said: BotMessage,
    edit: Pick<OwnerEdit, 'source' | 'ref' | 'draft'> & { questionId?: string },
  ): Promise<void> {
    if (!this.deps.learn) return;
    try {
      const { questionId, ...from } = edit;
      const history = await this.deps.store.botHistory(solution.id, said.conversationId, 30);
      const asked = history.filter(({ role }) => role === 'user');
      const question = asked.find(({ id }) => id === questionId) ?? asked.at(-1);
      await this.deps.learn({
        ...from,
        userId: solution.ownerId,
        agentId: solution.id,
        question: question?.content ?? null,
        owner: said.content,
      });
    } catch (error) {
      console.error(`[learn] ${edit.ref}: ${error instanceof Error ? error.name : 'unknown'}`);
    }
  }

  /** «Исправить» в Telegram: можно ли ещё (ждёт, срок не вышел). */
  async draftEditable(ownerId: string, draftId: string): Promise<{ ok: true } | BotError> {
    const draft = await this.deps.store.getDraft(ownerId, draftId);
    if (!draft)
      return { ok: false, status: 404, code: 'not_found', message: draftRefusal('not_found') };
    const expired =
      draft.status === 'expired' ||
      (draft.status === 'pending' && draft.decideUntil <= this.now().toISOString());
    if (expired)
      return { ok: false, status: 409, code: 'draft_expired', message: draftRefusal('expired') };
    if (draft.status !== 'pending')
      return {
        ok: false,
        status: 409,
        code: 'draft_decided',
        message: draftRefusal('decided', draft),
      };
    return { ok: true };
  }

  /** Вопрос «Напишите ответ…» отправлен: ответ владельца на него — исправление. */
  async rememberDraftPrompt(ownerId: string, draftId: string, promptMessageId: number) {
    const saved = await this.deps.store.setDraftEditPrompt(ownerId, draftId, promptMessageId);
    if (saved) this.draftPrompts.set(ownerId, draftId);
    return saved;
  }

  /** Владелец нажал «Исправить», а черновик ещё ждёт: написал не ответом — бот подскажет. */
  async awaitingDraftEdit(ownerId: string): Promise<boolean> {
    const draftId = this.draftPrompts.get(ownerId);
    if (!draftId) return false;
    if ((await this.draftEditable(ownerId, draftId)).ok) return true;
    this.draftPrompts.delete(ownerId);
    return false;
  }

  /**
   * Ответ владельца на вопрос «Исправить» в Telegram. `null` — это не ответ на ждущий вопрос
   * (бот разбирается сам). Срок проверяется в момент ответа.
   */
  async draftEditFromTelegram(
    ownerId: string,
    chatId: number,
    promptMessageId: number,
    content: string,
  ): Promise<{ ok: boolean; message: string } | null> {
    const draft = await this.deps.store.draftByEditPrompt(ownerId, chatId, promptMessageId);
    if (!draft) return null;
    const text = content.trim();
    if (!text) return { ok: false, message: 'Напишите ответ текстом — ответом на сообщение бота.' };
    if (text.length > 1000) {
      return {
        ok: false,
        message: `Ответ длиннее 1000 символов (${text.length}). Сократите и ответьте ещё раз на то же сообщение.`,
      };
    }
    const result = await this.decideDraft(ownerId, draft.id, { kind: 'edit', content: text });
    if (!result.ok) return { ok: false, message: result.message };
    return { ok: true, message: '✏️ Исправленный ответ отправлен клиенту.' };
  }

  async createLead(
    slug: string,
    input: {
      visitorId: string;
      conversationId?: string | undefined;
      name: string;
      contact: string;
      question: string;
    },
  ): Promise<Ok<{ leadId: string }> | BotError> {
    // Заявку можно оставить и у выключенного бота: клиент не должен теряться.
    const solution = await this.publicBot(slug);
    if (!solution) return notFound();
    const conversation = input.conversationId
      ? await this.deps.store.getConversation(solution.id, input.conversationId)
      : null;
    const lead = await this.storeLead(
      solution,
      conversation && conversation.visitorId === input.visitorId ? conversation.id : null,
      input,
    );
    return { ok: true, leadId: lead.id };
  }

  /**
   * Заявка из канала (Telegram, диалог заявки, docs/TELEGRAM_CHANNEL.md, раздел 4): тот же путь, что
   * у формы на странице бота — таблица, уведомление менеджеру.
   */
  async createChannelLead(
    solution: Solution,
    conversationId: string,
    input: { name: string; contact: string; question: string },
  ): Promise<BotLead> {
    return this.storeLead(solution, conversationId, input);
  }

  /** Последний вопрос клиента в диалоге (для заявки из канала). */
  async lastQuestion(solution: Solution, conversationId: string): Promise<string> {
    const history = await this.deps.store.botHistory(solution.id, conversationId, BOT_HISTORY);
    const last = [...history].reverse().find((item) => item.role === 'user');
    return last?.content.slice(0, BOT_LIMITS.leadQuestion) ?? '';
  }

  private async storeLead(
    solution: Solution,
    conversationId: string | null,
    input: { name: string; contact: string; question: string },
  ): Promise<BotLead> {
    const iso = this.now().toISOString();
    const lead: BotLead = {
      id: randomUUID(),
      solutionId: solution.id,
      ownerId: solution.ownerId,
      conversationId,
      name: input.name,
      contact: input.contact,
      question: input.question,
      status: 'new',
      createdAt: iso,
      updatedAt: iso,
    };
    await this.deps.store.createLead(lead);
    void this.deps.onLeadCreated?.(lead).catch((error: unknown) => {
      console.error(`[bot] заявка ${lead.id}: запись в таблицу не начата`, error);
    });
    void this.deps.scenarios?.lead(lead);
    // Шаг «заявка → менеджер» — в фоне: заявка уже сохранена, посетитель не ждёт почту и Telegram
    // (таймаут Telegram — до 15 с). Итог каждого канала — строка в логе (builder/lead-notify.ts).
    const owner = this.deps.owner(solution.ownerId);
    if (owner && this.deps.notifyLead) {
      void this.deps.notifyLead(owner, solution, lead).catch((error: unknown) => {
        console.error(`[bot] уведомление о заявке ${lead.id} не отправлено`, error);
      });
    }
    return lead;
  }

  // ─── Владелец ──────────────────────────────────────────────────────────────

  private async ownBot(ownerId: string, id: string): Promise<Solution | null> {
    const solution = await this.deps.store.getSolution(ownerId, id);
    return solution && solution.type === 'customer_bot' && solution.bot ? solution : null;
  }

  async overview(ownerId: string, id: string) {
    const solution = await this.ownBot(ownerId, id);
    if (!solution?.bot) return null;
    const usage = await this.todayUsage(solution.id);
    return {
      // Шаг «заявка → менеджер»: каналы — из каталога автоматизаций или старого `leadNotify`.
      // Переключатели каталога — отдельным полем, не в `settings`: форма настроек отправляет
      // `settings` обратно целиком и не должна затирать ими переключатели.
      settings: { ...settingsOnly(solution.bot), leadNotify: leadNotifyOf(solution.bot) },
      leadNotify: { telegramLinked: this.deps.telegramLinked?.(ownerId) ?? false },
      automations: automationsView(solution.bot),
      // Умения открыты: в настройках есть предел скидки.
      discountOpen: this.deps.discounts?.(ownerId) ?? false,
      today: {
        replies: usage.replies,
        credits: toCredits(usage.creditsUsd),
        newLeads: await this.deps.store.countNewLeads(ownerId, id),
      },
      // Обращения в этом месяце по тарифу (P3); нет сервиса тарифов — поля нет.
      ...(this.deps.tierUsage
        ? { requests: requestsView(await this.deps.tierUsage.decision(ownerId)) }
        : {}),
    };
  }

  /**
   * Схема бота только для чтения (docs/BUILDER_V1.md, раздел 5): из спецификации, выведенной из
   * настроек и переключателей, с состоянием подключений.
   */
  async diagram(ownerId: string, id: string, language: Language): Promise<Diagram | null> {
    const solution = await this.ownBot(ownerId, id);
    if (!solution?.bot) return null;
    const channels = leadNotifyOf(solution.bot);
    const email = Boolean(this.deps.owner(ownerId)?.email);
    const telegram = this.deps.telegramLinked?.(ownerId) ?? false;
    return diagramFromSpec(
      botSolutionSpec(solution),
      {
        google_sheets: this.deps.googleSheetState?.(ownerId) ?? 'not_connected',
        owner_email: channels.email ? (email ? 'connected' : 'not_connected') : 'off',
        owner_telegram: channels.telegram ? (telegram ? 'connected' : 'not_connected') : 'off',
      },
      language,
    );
  }

  async updateSettings(
    caller: BuilderCaller,
    id: string,
    patch: BotSettingsPatch,
  ): Promise<Ok<{ settings: BotSettings }> | BotError> {
    const { automations: automationsPatch, leadNotify, discount, ...rest } = patch;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const solution = await this.ownBot(caller.userId, id);
      if (!solution?.bot) return notFound();
      // Переключатели — всегда в новом виде: старое `leadNotify` переносится при любой записи.
      const automations = applyAutomationsPatch(solution.bot, {
        ...(automationsPatch ? { automations: automationsPatch } : {}),
        ...(leadNotify ? { leadNotify } : {}),
      });
      if (!automations.ok) return automationRefusal(caller.language, automations);
      const { leadNotify: _migrated, discount: current, ...kept } = solution.bot;
      const limit = discount === undefined ? current : discount;
      const { autoCheck, ...plain } = rest;
      const next: BotSettings = {
        ...kept,
        ...plain,
        // Отпечаток моделей пишет только сервер: из запроса — только переключатель.
        ...(autoCheck ? { autoCheck: { ...kept.autoCheck, enabled: autoCheck.enabled } } : {}),
        automations: automations.automations,
        ...(limit ? { discount: limit } : {}),
      };
      if (next.slug !== solution.bot.slug) {
        if (!SLUG_PATTERN.test(next.slug)) {
          return {
            ok: false,
            status: 400,
            code: 'invalid_slug',
            message: text(
              caller.language,
              'Адрес: 3–40 символов, латинские буквы, цифры и дефис.',
              'Address: 3–40 characters, Latin letters, digits and hyphens.',
            ),
          };
        }
        if (await this.deps.store.slugTaken(next.slug)) {
          return {
            ok: false,
            status: 409,
            code: 'slug_taken',
            message: text(caller.language, 'Этот адрес уже занят.', 'This address is taken.'),
          };
        }
      }
      let updated: Solution | null;
      try {
        updated = await this.deps.store.updateSolution(
          { ...solution, bot: next, updatedAt: this.now().toISOString() },
          solution.version,
        );
      } catch {
        // Гонка за адрес: его заняли между проверкой и записью.
        return {
          ok: false,
          status: 409,
          code: 'slug_taken',
          message: text(caller.language, 'Этот адрес уже занят.', 'This address is taken.'),
        };
      }
      if (updated?.bot) {
        // «Черновик» выключен: ждущие черновики отменяются, их клиентам — предложение контакта.
        if (solution.bot.draftMode?.enabled && !updated.bot.draftMode?.enabled)
          await this.cancelDrafts(updated, { solutionId: id }, 'off');
        // Исправления меняют ответы агента: проверить его снова (builder/auto-check.ts).
        if (JSON.stringify(updated.bot.corrections) !== JSON.stringify(solution.bot.corrections))
          this.deps.builder.scheduleAutoCheck(caller, id, ['corrections']);
        return { ok: true, settings: updated.bot };
      }
    }
    return {
      ok: false,
      status: 409,
      code: 'conflict',
      message: text(
        caller.language,
        'Агент только что изменился. Обновите страницу.',
        'The agent has just changed. Reload the page.',
      ),
    };
  }

  /**
   * Проба «как клиент» до включения и после правок: текущая (не включённая) версия настроек,
   * за кредиты владельца, ничего не сохраняется.
   */
  async preview(
    caller: BuilderCaller,
    id: string,
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  ): Promise<
    | Ok<{ content: string; offerContact: boolean; chargedCredits: number; model: string | null }>
    | BotError
  > {
    const solution = await this.ownBot(caller.userId, id);
    if (!solution?.bot) return notFound();
    const version = await this.deps.store.getVersion(
      caller.userId,
      solution.id,
      solution.currentVersion,
    );
    if (!version || isToolConfig(version.config)) return notFound();
    // Проба «как клиент» платит бесплатный лимит создания и проверки, а не баланс (P2).
    const allowance = this.deps.builder.allowance;
    const reservation = await allowance.reserve(caller.userId, BOT_REPLY_CAP_USD);
    if (!reservation.ok) {
      const refusal = allowanceRefusal(caller.language, reservation);
      return {
        ok: false,
        status: refusal.status,
        code: refusal.code,
        message: refusal.message,
      };
    }
    let spentUsd = BOT_REPLY_CAP_USD;
    let answer: BotAnswer;
    try {
      answer = await this.answerBot(
        solution,
        version.config,
        solution.currentVersion,
        { ...caller, language: version.config.language },
        `bot:preview:${solution.id}`,
        messages.slice(-BOT_HISTORY),
        { triggerKind: 'manual', triggerRef: `preview:${solution.id}` },
        'allowance',
      );
      spentUsd = answer.costUsd;
    } finally {
      await allowance.settle(reservation.ticket, spentUsd);
    }
    if (answer.error) {
      return { ok: false, status: 502, code: answer.error.code, message: answer.error.message };
    }
    const parsed = parseBotReply(answer.text);
    const breach = this.breachIn(solution, version.config, answer, messages, parsed.text);
    return {
      ok: true,
      content: breach ? draftCustomerText.discount(version.config.language, false) : parsed.text,
      offerContact: breach !== null || parsed.offerContact || answer.offerContact === true,
      chargedCredits: toCredits(answer.creditsUsd),
      model: answer.model?.name ?? null,
    };
  }

  async conversations(ownerId: string, id: string) {
    if (!(await this.ownBot(ownerId, id))) return null;
    const now = this.now();
    const items = await this.deps.store.listConversations(ownerId, id, 100);
    return items.map((item) => ({ ...item, takeover: takeoverView(item, now) }));
  }

  async conversationMessages(ownerId: string, id: string, conversationId: string) {
    const solution = await this.ownBot(ownerId, id);
    if (!solution) return null;
    const messages = await this.deps.store.listBotMessages(ownerId, id, conversationId);
    if (messages.length === 0) return null;
    const conversation = await this.deps.store.getConversation(solution.id, conversationId);
    const draft = await this.deps.store.pendingDraft(solution.id, conversationId);
    return {
      messages,
      takeover: conversation ? takeoverView(conversation, this.now()) : null,
      channel: conversation ? conversationChannel(conversation) : ('web' as const),
      // Личный чат владельца (Telegram Business): «Не отвечать в этом чате» в кабинете.
      personalTelegram: conversation ? isBusinessChat(conversation) : false,
      draft: draft ? draftView(draft) : null,
    };
  }

  /**
   * «Удалить разговор» в кабинете: сообщения, заявки из разговора и чат Telegram. Копии заявок,
   * уже отправленные владельцу (почта, Telegram, Google Таблица), остаются у него.
   */
  async deleteConversation(ownerId: string, id: string, conversationId: string) {
    if (!(await this.ownBot(ownerId, id))) return null;
    const removed = await this.deps.store.deleteConversation(ownerId, id, conversationId);
    if (removed) await this.deps.onConversationDeleted?.(conversationId);
    return removed;
  }

  async leads(ownerId: string, id: string) {
    if (!(await this.ownBot(ownerId, id))) return null;
    return this.deps.store.listLeads(ownerId, id, 200);
  }

  /** 👍/👎 владельца ответу агента в «Диалогах»; `null` — снять оценку. */
  async rateMessage(
    ownerId: string,
    id: string,
    conversationId: string,
    messageId: string,
    rating: BotMessageRating | null,
  ) {
    if (!(await this.ownBot(ownerId, id))) return null;
    return this.deps.store.rateBotMessage(ownerId, id, conversationId, messageId, rating);
  }

  async setLeadStatus(ownerId: string, id: string, leadId: string, status: BotLead['status']) {
    if (!(await this.ownBot(ownerId, id))) return null;
    return this.deps.store.setLeadStatus(ownerId, id, leadId, status, this.now().toISOString());
  }
}

function notFound(): BotError {
  return { ok: false, status: 404, code: 'bot_not_found', message: 'Бот не найден' };
}

/** Изменение настроек бота из запроса владельца. */
export type BotSettingsPatch = Partial<Omit<BotSettings, 'automations' | 'discount'>> & {
  /** `null` — убрать. */
  discount?: DiscountRule | null;
  automations?: AutomationsPatch;
};

/** Настройки бота без переключателей автоматизаций (они в overview отдельным полем). */
function settingsOnly(bot: BotSettings): Omit<BotSettings, 'automations'> {
  const { automations: _own, ...rest } = bot;
  return rest;
}

function automationRefusal(
  language: Language,
  refusal: { code: string; template: keyof typeof AUTOMATION_TEMPLATES },
): BotError {
  const title = AUTOMATION_TEMPLATES[refusal.template].title[language];
  if (refusal.code === 'automation_unavailable') {
    const note = AUTOMATION_TEMPLATES[refusal.template].unavailableNote?.[language] ?? '';
    return {
      ok: false,
      status: 409,
      code: refusal.code,
      message: text(
        language,
        `«${title}» пока не включается. ${note}`.trim(),
        `"${title}" cannot be turned on yet. ${note}`.trim(),
      ),
    };
  }
  if (refusal.code === 'automation_needs_confirmation') {
    return {
      ok: false,
      status: 409,
      code: refusal.code,
      message: text(
        language,
        `«${title}» включается только с вашим подтверждением.`,
        `"${title}" is turned on only with your confirmation.`,
      ),
    };
  }
  return {
    ok: false,
    status: 403,
    code: refusal.code,
    message: text(
      language,
      `«${title}» нельзя включить: такие действия Ketner не выполняет.`,
      `"${title}" cannot be turned on: Ketner does not perform such actions.`,
    ),
  };
}

/** Отказ сервиса — словами для владельца в Telegram. */
function telegramRefusal(error: BotError): string {
  if (error.status === 404)
    return 'Разговор не найден — возможно, он удалён. Откройте «Диалоги» в кабинете.';
  return error.message;
}
