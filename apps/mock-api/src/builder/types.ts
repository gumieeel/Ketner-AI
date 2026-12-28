/**
 * Builder (этап 6): решения на основе возможностей анализа. Первый тип — персональный помощник:
 * настройки (роль, инструкции, знания, примеры, правила) хранятся версиями, перед включением
 * текущая версия проходит тест-кейсы, а работает помощник в своём чате с автоматическим выбором
 * модели (Auto) через общий AI Gateway.
 */

import type { DiscountRule } from './discount-limit.js';
import type { WorkerSettings } from './worker/settings.js';
import type { Language } from '../types.js';
import type { AutomationTemplateId, BotAutomations } from './automations.js';
import type { SalesStage } from './sales-stage.js';

export type AssistantTone = 'friendly' | 'neutral' | 'formal' | 'concise';

export interface AssistantExample {
  input: string;
  output: string;
}

/** Настройки помощника — содержимое одной версии. */
export interface AssistantConfig {
  name: string;
  /** Кто он и для чего: 1–2 предложения. */
  purpose: string;
  /** Как работать: порядок действий, формат ответов. */
  instructions: string;
  tone: AssistantTone;
  /** Справочные данные: факты, цены, правила компании — вставленный текст. */
  knowledge: string;
  /** Примеры «вопрос → хороший ответ». */
  examples: AssistantExample[];
  /** Чего не делать никогда (в мастере — «Границы» → «Чего избегать»). */
  restrictions: string[];
  /**
   * «Границы» агента для клиентов (мастер, шаг «Настройка»): когда передавать разговор человеку и
   * какие ошибки недопустимы. Нет поля — границы не заданы (так у всех версий до этого шага).
   */
  boundaries?: AssistantBoundaries;
  language: Language;
}

export interface AssistantBoundaries {
  /** Когда передавать человеку: агент отвечает, что поможет сотрудник, и предлагает форму. */
  handoff: string[];
  /** Критические ошибки: чего агент не должен допустить ни при каких условиях. */
  critical: string[];
}

export type SolutionStatus = 'draft' | 'active' | 'paused';

export interface SolutionSource {
  analysisId: string;
  opportunityId: string;
  title: string;
}

/**
 * Значение колонки `solutions.type`. Вид решения (помощник, инструмент, процесс) выводится из него
 * (`KIND_BY_TYPE` в builder/templates.ts); `customer_bot` — помощник со своей страницей.
 */
export type SolutionType = 'assistant' | 'customer_bot' | 'tool' | 'workflow';

/**
 * Настройки бота для клиентов (этап B), не версионируются: меняются сразу, без повторной
 * проверки. Поведение бота — в настройках версии (`AssistantConfig`), как у помощника.
 */
export interface BotSettings {
  /** Адрес страницы бота: ketner.org/b/<slug>. */
  slug: string;
  /** Первое сообщение на странице бота. */
  greeting: string;
  /** Кнопки с частыми вопросами. */
  quickReplies: string[];
  /** Потолок расхода за сутки (UTC), кредитов; дальше бот только собирает заявки. */
  dailyCapCredits: number;
  /** Исправленные владельцем ответы: бот отвечает так на похожие вопросы. */
  corrections: Array<{ question: string; answer: string }>;
  /**
   * Переключатели шаблонов автоматизаций (builder/automations.ts). Нет поля — бот создан до
   * каталога: состояние выводится из `leadNotify` и значений по умолчанию.
   */
  automations?: BotAutomations;
  /**
   * Шаблоны, которые предлагал анализ («Как будет работать», docs/ANALYSIS_V2.md, 3.4): бот создан
   * из возможности. Только для подписи «По анализу» в мастере; переключатели — в `automations`.
   */
  automationsFromAnalysis?: AutomationTemplateId[];
  /**
   * Агент создан из заготовки сферы (builder/starters.ts, очередь D1): id заготовки. Только для
   * анонимной воронки в /admin (services/funnel-stats.ts); на работу агента не влияет.
   */
  starter?: string;
  /**
   * «Проверка агента»: прогон тест-кейсов сам после изменений настроек, исправлений или моделей Auto.
   * Нет поля или нет `enabled` — умолчание по тарифу (builder/auto-check.ts: с тарифом включена, без
   * тарифа выключена).
   */
  autoCheck?: BotAutoCheck;
  /**
   * Агент-работник: запись клиентов (docs/AGENT_WORKER_V1.md, 4; builder/worker/settings.ts). Пишет
   * только PUT …/worker: общий PUT настроек бота это поле не принимает и не меняет.
   */
  worker?: WorkerSettings;
  /**
   * «Черновик» (docs/DRAFT_MODE.md): ответ агента уходит клиенту только после владельца. Нет поля —
   * выключен. Срок решения — 5–120 минут (по умолчанию 15).
   */
  draftMode?: DraftModeSettings;
  /**
   * Напоминания замолчавшему клиенту в личном чате владельца (telegram/business-followups.ts). Нет
   * поля — выключены: сам клиентам агент не напоминает, пока владелец не включил.
   */
  followups?: { enabled: boolean };
  /** До какой скидки агент договаривается сам (builder/discount-limit.ts). Нет поля — ни до какой. */
  discount?: DiscountRule;
  /**
   * Старое поле шага «заявка → менеджер» (PR #80). Читается, пока нет `automations`; при первой
   * записи настроек переносится в `automations.lead_to_manager`. Нет и его — письмо да, Telegram нет.
   */
  leadNotify?: LeadNotifySettings;
}

export interface BotAutoCheck {
  /** Явный выбор владельца; нет — умолчание по тарифу. Сервер сам его не записывает. */
  enabled?: boolean;
  /**
   * Отпечаток моделей Auto на последнем завершённом прогоне (builder/auto-check.ts). Другой
   * отпечаток при ответе посетителю — модели сменились, проверка запускается снова. Пишет сервер.
   */
  models?: string;
}

export interface DraftModeSettings {
  enabled: boolean;
  minutes: number;
}

export type BotReplyDraftStatus =
  'pending' | 'sent' | 'edited' | 'expired' | 'superseded' | 'cancelled';

/** Черновик ответа агента (таблица `bot_reply_drafts`, миграция 0024). */
export interface BotReplyDraft {
  /** `dr` + 24 символа base32hex — влезает в `callback_data` Telegram. */
  id: string;
  ownerId: string;
  solutionId: string;
  conversationId: string;
  /** Последнее сообщение клиента, на которое отвечает черновик. */
  questionMessageId: string;
  content: string;
  offerContact: boolean;
  status: BotReplyDraftStatus;
  decideUntil: string;
  decidedAt: string | null;
  /** Ушедший клиенту ответ (`bot_messages.id`) — только у `sent` и `edited`. */
  sentMessageId: string | null;
  /** Сообщение владельцу в боте Ketner (снять кнопки после решения). */
  ownerChat: { chatId: number; messageId: number } | null;
  /** «Исправить» в Telegram: вопрос бота, ответом на который владелец пишет исправление. */
  editPromptMessageId: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface LeadNotifySettings {
  email: boolean;
  telegram: boolean;
}

export interface Solution {
  id: string;
  ownerId: string;
  type: SolutionType;
  /**
   * Шаблон решения (builder/templates.ts). Строка, а не `TemplateId`: запись, созданная шаблоном,
   * которого нет в этой версии кода, читается как есть и не подменяется другим шаблоном.
   */
  template: string;
  /** Только у `customer_bot`. */
  bot: BotSettings | null;
  status: SolutionStatus;
  name: string;
  /** Номер последней сохранённой версии настроек. */
  currentVersion: number;
  /** Версия, которая работает в чате; null — помощник ещё не включался. */
  activeVersion: number | null;
  source: SolutionSource | null;
  createdAt: string;
  updatedAt: string;
  /** Версия записи (защита от одновременной записи), не путать с версией настроек. */
  version: number;
}

/**
 * Настройки инструмента (вид `tool`). Поле `tool` — id шаблона: по нему настройки инструмента
 * отличаются от настроек помощника, у которых такого поля нет.
 */
export interface StudyToolConfig {
  tool: 'study_assistant';
  language: Language;
  /** Предмет по умолчанию для новых запусков; пусто — спросить при запуске. */
  subject: string;
}

export type ToolConfig = StudyToolConfig;

/** Содержимое версии настроек: помощника или инструмента — по виду решения. */
export type SolutionConfig = AssistantConfig | ToolConfig;

export function isToolConfig(config: SolutionConfig): config is ToolConfig {
  return 'tool' in config;
}

export interface SolutionVersion {
  solutionId: string;
  number: number;
  config: SolutionConfig;
  createdAt: string;
}

export interface TestCase {
  id: string;
  solutionId: string;
  position: number;
  /** Что спрашивают у помощника. */
  input: string;
  /** Каким должен быть ответ. */
  criteria: string[];
  createdAt: string;
  updatedAt: string;
}

export type Verdict = 'pass' | 'fail';

export interface TestResult {
  caseId: string;
  input: string;
  criteria: string[];
  status: 'pending' | 'running' | 'done' | 'failed';
  answer: string;
  model: { id: string; name: string } | null;
  judge: {
    verdict: Verdict;
    notes: string;
    criteria: Array<{ criterion: string; met: boolean; note: string }>;
  } | null;
  /** Вердикт пользователя: заменяет вердикт модели-судьи. */
  manual: Verdict | null;
  error: { code: string; message: string } | null;
  costUsd: number;
  creditsUsd: number;
}

export interface TestRun {
  id: string;
  solutionId: string;
  ownerId: string;
  /** Какая версия настроек проверялась. */
  versionNumber: number;
  /** Отпечаток набора кейсов: изменились кейсы — прогон устарел. */
  casesHash: string;
  status: 'running' | 'done';
  results: TestResult[];
  createdAt: string;
  finishedAt: string | null;
  version: number;
}

export interface ChatThread {
  id: string;
  solutionId: string;
  ownerId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  threadId: string;
  ownerId: string;
  role: 'user' | 'assistant';
  content: string;
  /** Какая модель ответила (Auto выбирает под задачу). */
  model: { id: string; name: string } | null;
  /** Картинка, если помощник её нарисовал (сервис изображений). */
  image: { id: string; url: string; downloadUrl: string; modelName: string } | null;
  status: 'complete' | 'error';
  createdAt: string;
}

/** Диалог посетителя со страницей бота: посетитель — анонимный id из его браузера. */
export interface BotConversation {
  id: string;
  solutionId: string;
  ownerId: string;
  visitorId: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  /**
   * «Ответить самому» (docs/OWNER_TAKEOVER.md): владелец ведёт разговор, агент молчит. Нет или
   * `null` — разговор у агента. Срок (30 минут без действий владельца) проверяет код.
   */
  takeover?: ConversationTakeover | null;
  /** Этап продажи в личном чате владельца (builder/sales-stage.ts); нет — разговор не продажный. */
  salesStage?: SalesStage | null;
  salesStageAt?: string | null;
  /** Клиент попросил не писать: напоминаний больше нет. */
  followupsOptOutAt?: string | null;
}

/** Владелец ведёт разговор сам: кто, с какого момента, последнее действие. */
export interface ConversationTakeover {
  by: string;
  since: string;
  activeAt: string;
}

/**
 * Автор сообщения `assistant`, если это не агент: ответ владельца («Ответить самому») или
 * уведомление клиенту о подключении человека и возврате агенту.
 */
export type BotMessageAuthor = 'owner' | 'notice';

export interface BotMessage {
  id: string;
  conversationId: string;
  solutionId: string;
  ownerId: string;
  role: 'user' | 'assistant';
  content: string;
  model: { id: string; name: string } | null;
  /** Бот предложил оставить контакт (не знает ответа, клиент просит человека, кончились кредиты). */
  offerContact: boolean;
  /**
   * Ответа на вопрос клиента нет в данных владельца (метка [[NO_ANSWER]] или offer_contact с
   * причиной `unknown_answer`): вопрос попадает в «Вопросы без ответа» еженедельной сводки.
   * Отмечается с этой версии; у прежних сообщений признака нет.
   */
  noAnswer?: boolean;
  /** Оценка ответа владельцем в «Диалогах» (👍/👎); нет — не оценён. Только у ответов агента. */
  rating?: BotMessageRating;
  /** Не агент: ответ владельца или уведомление (docs/OWNER_TAKEOVER.md, раздел 3). */
  author?: BotMessageAuthor;
  /** Уведомление: владелец подключился или разговор вернулся агенту. */
  notice?: 'takeover' | 'released';
  /** Доставка ответа владельца в канал (код `notifyCustomer`, `in_chat` — сайт). */
  delivery?: string;
  /**
   * «Черновик» (docs/DRAFT_MODE.md): ответ агента ушёл после проверки владельца — как есть (`sent`)
   * или с исправлением (`edited`). Клиент подписи не видит: это ответ компании.
   */
  reviewed?: 'sent' | 'edited';
  /** Списано с кредитов владельца, $. */
  creditsUsd: number;
  status: 'complete' | 'error';
  createdAt: string;
}

export type BotMessageRating = 'good' | 'bad';

export interface BotLead {
  id: string;
  solutionId: string;
  ownerId: string;
  conversationId: string | null;
  name: string;
  contact: string;
  question: string;
  status: 'new' | 'done';
  createdAt: string;
  updatedAt: string;
}
