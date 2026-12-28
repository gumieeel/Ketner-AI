/**
 * Хранилище Builder: помощники, версии настроек, тест-кейсы, прогоны, чат.
 *
 * Postgres — таблицы миграции `0004_solutions`; каждый запрос привязан к владельцу (`user_id`),
 * чужая запись не видна. Локально и в тестах — та же логика в памяти.
 */

import type { SqlRunner } from '../code/postgres-driver.js';
import type {
  AssistantConfig,
  BotConversation,
  BotLead,
  BotMessage,
  ChatMessage,
  ChatThread,
  Solution,
  SolutionVersion,
  TestCase,
  TestRun,
  BotMessageRating,
  BotReplyDraft,
  BotReplyDraftStatus,
} from './types.js';
import type { ContactState } from './contact-policy.js';
import type { SalesStage } from './sales-stage.js';

/** Опубликованный бот: чей, какой и по какому адресу. */
export interface PublishedBot {
  ownerId: string;
  solutionId: string;
  name: string;
  slug: string;
}

export interface BuilderStore {
  createSolution(solution: Solution, version: SolutionVersion, cases: TestCase[]): Promise<void>;
  getSolution(ownerId: string, id: string): Promise<Solution | null>;
  listSolutions(ownerId: string): Promise<Solution[]>;
  /** Записать, только если версия записи — `expectedVersion`; иначе null. */
  updateSolution(solution: Solution, expectedVersion: number): Promise<Solution | null>;
  deleteSolution(ownerId: string, id: string): Promise<boolean>;

  addVersion(ownerId: string, version: SolutionVersion): Promise<boolean>;
  getVersion(ownerId: string, solutionId: string, number: number): Promise<SolutionVersion | null>;
  listVersions(ownerId: string, solutionId: string): Promise<SolutionVersion[]>;

  listCases(ownerId: string, solutionId: string): Promise<TestCase[]>;
  /** Создать или изменить кейс помощника этого владельца. */
  saveCase(ownerId: string, item: TestCase): Promise<boolean>;
  deleteCase(ownerId: string, solutionId: string, caseId: string): Promise<boolean>;

  createRun(run: TestRun): Promise<boolean>;
  getRun(ownerId: string, id: string): Promise<TestRun | null>;
  latestRun(ownerId: string, solutionId: string): Promise<TestRun | null>;
  updateRun(run: TestRun, expectedVersion: number): Promise<TestRun | null>;

  createThread(thread: ChatThread): Promise<boolean>;
  getThread(ownerId: string, id: string): Promise<ChatThread | null>;
  listThreads(ownerId: string, solutionId: string): Promise<ChatThread[]>;
  touchThread(ownerId: string, id: string, at: string, title?: string): Promise<void>;
  addMessage(message: ChatMessage): Promise<boolean>;
  /** Последние `limit` сообщений по времени (старые — первыми). */
  listMessages(ownerId: string, threadId: string, limit: number): Promise<ChatMessage[]>;

  // ─── Бот для клиентов (этап B) ─────────────────────────────────────────────
  /** Бот по адресу страницы — без владельца: публичная страница бота. */
  getSolutionBySlug(slug: string): Promise<Solution | null>;
  /**
   * Опубликованные боты всех аккаунтов: страница бота отвечает посетителям (тип customer_bot,
   * статус active, есть включённая версия). Для сводки тарифов администратора.
   */
  listPublishedBots(): Promise<PublishedBot[]>;
  slugTaken(slug: string): Promise<boolean>;
  createConversation(conversation: BotConversation): Promise<void>;
  /** Диалог этого бота (публичная сторона знает только бот и id диалога). */
  getConversation(solutionId: string, id: string): Promise<BotConversation | null>;
  /** Сохранить сообщение и обновить счётчик и время диалога. */
  addBotMessage(message: BotMessage): Promise<void>;
  /**
   * То же, но сообщение с таким id уже есть — ничего не меняется и `false` (ответ владельца с
   * `clientMessageId`: повтор запроса не отправляется второй раз).
   */
  addBotMessageOnce(message: BotMessage): Promise<boolean>;
  /** Итог доставки ответа владельца в канал (`data.delivery`). */
  setBotMessageDelivery(solutionId: string, messageId: string, delivery: string): Promise<void>;
  /**
   * «Ответить самому» (docs/OWNER_TAKEOVER.md, раздел 2): разговор владельца переходит к нему.
   * Уже у него и `owner_active_at >= staleBefore` — только новая активность (`started: false`);
   * иначе — новое подключение с `now`. Чужой или нет такого — `null`.
   */
  takeOverConversation(
    ownerId: string,
    solutionId: string,
    conversationId: string,
    now: string,
    staleBefore: string,
  ): Promise<{ conversation: BotConversation; started: boolean } | null>;
  /**
   * Вернуть разговор агенту. `activeAt` — только если последняя активность владельца всё ещё она
   * (возврат по сроку не затирает свежий ответ). `true` — разговор был у владельца и вернулся.
   */
  releaseConversation(
    solutionId: string,
    conversationId: string,
    activeAt: string | null,
  ): Promise<boolean>;
  /**
   * Этап продажи (builder/sales-stage.ts) — одной командой, только если нынешний этап входит в
   * `from` (`null` — этапа не было). `true` — этап сменился.
   */
  setSalesStage(
    solutionId: string,
    conversationId: string,
    stage: SalesStage,
    from: ReadonlyArray<SalesStage | null>,
    at: string,
  ): Promise<boolean>;
  /** Клиент попросил не писать: первая отметка остаётся. */
  optOutFollowups(solutionId: string, conversationId: string, at: string): Promise<void>;
  /** Последние `limit` сообщений диалога (старые — первыми). */
  botHistory(solutionId: string, conversationId: string, limit: number): Promise<BotMessage[]>;
  /** Показывалась ли в разговоре форма заявки и оставлена ли заявка (builder/contact-policy.ts). */
  contactState(solutionId: string, conversationId: string): Promise<ContactState>;
  listConversations(ownerId: string, solutionId: string, limit: number): Promise<BotConversation[]>;
  listBotMessages(
    ownerId: string,
    solutionId: string,
    conversationId: string,
  ): Promise<BotMessage[]>;
  /**
   * Удалить разговор владельца: сообщения и заявки из этого разговора — вместе с ним (одной
   * командой). Чат Telegram (`telegram_chats`) уходит каскадом базы. Нет такого — `null`.
   * Журнал исполнений не трогается: в нём нет текста, только ссылка `conversation:<id>` и итоги,
   * по которым считаются обращения тарифа.
   */
  deleteConversation(
    ownerId: string,
    solutionId: string,
    conversationId: string,
  ): Promise<{ leads: number } | null>;
  /**
   * Оценка ответа агента владельцем (👍/👎 в «Диалогах»), `null` — снять. Только ответ агента
   * (`assistant` без `author`: не ответ сотрудника и не уведомление) в разговоре этого решения
   * владельца; иначе `null`. Хранится в `data` сообщения.
   */
  rateBotMessage(
    ownerId: string,
    solutionId: string,
    conversationId: string,
    messageId: string,
    rating: BotMessageRating | null,
  ): Promise<BotMessage | null>;
  /**
   * Ответы бота и списанные кредиты начиная с `since` (ISO), по сохранённым сообщениям. Запасной
   * путь: суточный потолок и «сегодня» считаются по журналу исполнений (platform/bot-spend.ts), а
   * сюда — только без журнала или когда он не прочитался. Удаление разговора уменьшает эту сумму.
   */
  botUsageSince(
    solutionId: string,
    since: string,
  ): Promise<{ replies: number; creditsUsd: number }>;
  createLead(lead: BotLead): Promise<void>;
  listLeads(ownerId: string, solutionId: string, limit: number): Promise<BotLead[]>;
  setLeadStatus(
    ownerId: string,
    solutionId: string,
    leadId: string,
    status: BotLead['status'],
    at: string,
  ): Promise<BotLead | null>;
  countNewLeads(ownerId: string, solutionId: string): Promise<number>;
  /** Заявка владельца по id (доставка в Google Таблицу, google/delivery.ts). */
  getLead(ownerId: string, leadId: string): Promise<BotLead | null>;
  /**
   * Сколько заявок пришло за `[from, to)` у каждого решения всех владельцев — еженедельная сводка
   * (builder/weekly-leads.ts). Решения без заявок не попадают.
   */
  leadCountsBetween(from: string, to: string): Promise<LeadCount[]>;
  /** Первые `limit` заявок решения за `[from, to)`, по времени (индекс `bot_leads_solution`). */
  listLeadsBetween(solutionId: string, from: string, to: string, limit: number): Promise<BotLead[]>;
  /**
   * Сколько ответов «ответа нет в данных владельца» (`noAnswer`) было за `[from, to)` у каждого
   * решения всех владельцев — «Вопросы без ответа» еженедельной сводки. Решения без них не попадают.
   */
  unansweredCountsBetween(from: string, to: string): Promise<LeadCount[]>;
  /**
   * Сколько раз агент ответил клиентам за `[from, to)` у каждого решения — отчёт о пользе в
   * еженедельной сводке. Считаются ответы модели и отправленные черновики; ответы владельца,
   * уведомления, ошибки и заготовки без модели («Сейчас я не могу ответить сам») — нет.
   */
  answerCountsBetween(from: string, to: string): Promise<LeadCount[]>;
  /**
   * Вехи воронки (/admin) по аккаунтам `ownerIds`; решения `skipSolutionIds` (канарейка) не
   * считаются. Аккаунт без решений в ответ не входит. Удалённые решения не учитываются.
   */
  funnelFacts(
    ownerIds: readonly string[],
    skipSolutionIds: readonly string[],
  ): Promise<FunnelFact[]>;
  /**
   * Вопросы клиентов, на которые у решения не нашлось ответа за `[from, to)`: последнее сообщение
   * клиента перед таким ответом, новые первыми, не больше `limit`.
   */
  listUnansweredBetween(
    solutionId: string,
    from: string,
    to: string,
    limit: number,
  ): Promise<UnansweredQuestion[]>;

  // ─── «Черновик» (docs/DRAFT_MODE.md, таблица 0024) ─────────────────────────
  /**
   * Новый ждущий черновик. Прежний ждущий в этом разговоре становится `superseded` (раздел 2) и
   * возвращается — снять его кнопки у владельца. В разговоре ждёт не больше одного черновика.
   */
  createDraft(draft: BotReplyDraft): Promise<{ superseded: BotReplyDraft[] }>;
  /** Черновик владельца по id (чужой или нет такого — `null`). */
  getDraft(ownerId: string, id: string): Promise<BotReplyDraft | null>;
  /** Ждущий черновик разговора (клиент видит «Ответ проверяет сотрудник»). */
  pendingDraft(solutionId: string, conversationId: string): Promise<BotReplyDraft | null>;
  /** Ждущие черновики решения владельца, новые первыми (кабинет). */
  listPendingDrafts(ownerId: string, solutionId: string): Promise<BotReplyDraft[]>;
  /** Время последнего черновика разговора (Telegram: «Ответ проверяет сотрудник» раз в час). */
  lastDraftAt(solutionId: string, conversationId: string): Promise<string | null>;
  /**
   * Черновики решения с `since`: всего и отправлено без правок (кабинет, «пора выключать»).
   * `visitorPrefix` — только разговоры с таким началом id посетителя (`tgb:` — личный Telegram,
   * порог режима «Сам», шаг 1d).
   */
  draftStats(
    solutionId: string,
    since: string,
    visitorPrefix?: string,
  ): Promise<{ total: number; sentAsIs: number }>;
  /**
   * Решение владельца одной командой (раздел 2, «Атомарность»): ждущий черновик с действующим
   * сроком становится `sent`/`edited`, ответ `message` записывается в разговор. Иначе — причина:
   * чужой или нет (`not_found`), срок вышел (`expired`), уже решён (`decided`).
   */
  decideDraft(
    ownerId: string,
    id: string,
    status: 'sent' | 'edited',
    message: BotMessage,
  ): Promise<
    | { ok: true; draft: BotReplyDraft }
    | { ok: false; reason: 'not_found' | 'expired' | 'decided'; draft: BotReplyDraft | null }
  >;
  /**
   * Закрыть ждущие черновики без отправки: истёкшие к `now` (обход сроков), разговора («Ответить
   * самому») или решения (выключен «Черновик»). Возвращает закрытые.
   */
  closeDrafts(
    where: { due: true } | { conversationId: string } | { solutionId: string },
    status: Extract<BotReplyDraftStatus, 'expired' | 'cancelled'>,
    now: string,
    limit?: number,
  ): Promise<BotReplyDraft[]>;
  /** Сообщение владельцу с кнопками отправлено: запомнить, чтобы снять кнопки. */
  setDraftOwnerMessage(id: string, chatId: number, messageId: number): Promise<void>;
  /** «Исправить» в Telegram: вопрос бота отправлен. Только ждущий черновик владельца. */
  setDraftEditPrompt(ownerId: string, id: string, promptMessageId: number): Promise<boolean>;
  /** Ждущий черновик по вопросу «Исправить» в чате владельца. */
  draftByEditPrompt(
    ownerId: string,
    chatId: number,
    promptMessageId: number,
  ): Promise<BotReplyDraft | null>;
}

/** Вопрос клиента без ответа в данных владельца (builder/weekly-leads.ts). */
/**
 * Вехи одного аккаунта для анонимной воронки (services/funnel-stats.ts): только время первых шагов
 * и флаги — без имён, текстов и контактов. Наружу (в /admin) уходят лишь суммы по когорте.
 */
export interface FunnelFact {
  ownerId: string;
  /** Первое созданное решение (любого вида). */
  firstSolutionAt: string;
  /** Есть агент из заготовки сферы (`bot.starter`). */
  fromStarter: boolean;
  /** Есть агент, созданный по анализу (`source`). */
  fromAnalysis: boolean;
  /** Первая «Проверка агента» (прогон тест-кейсов). */
  firstCheckAt: string | null;
  /** Хоть одно решение включалось (`active_version`). */
  launched: boolean;
  /** Первый разговор клиента с агентом. */
  firstConversationAt: string | null;
  /** Первая заявка. */
  firstLeadAt: string | null;
}

export interface UnansweredQuestion {
  question: string;
  createdAt: string;
}

/** Заявок у решения за период (builder/weekly-leads.ts). */
export interface LeadCount {
  ownerId: string;
  solutionId: string;
  solutionName: string;
  count: number;
}

const clone = <T>(value: T): T => structuredClone(value);

/**
 * Ответ агента для отчёта о пользе: ответ модели или отправленный черновик. Не считаются ответы
 * владельца и уведомления (`author`), ошибки и заготовки без модели. В базе — то же условие в SQL
 * (`answerCountsBetween`).
 */
export function isAgentAnswer(message: BotMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.status === 'complete' &&
    !message.author &&
    (message.model !== null || message.reviewed !== undefined)
  );
}

export class MemoryBuilderStore implements BuilderStore {
  private readonly solutions = new Map<string, Solution>();
  private readonly versions = new Map<string, SolutionVersion[]>();
  private readonly cases = new Map<string, TestCase>();
  private readonly runs = new Map<string, TestRun>();
  private readonly threads = new Map<string, ChatThread>();
  private readonly messages = new Map<string, ChatMessage>();
  private readonly conversations = new Map<string, BotConversation>();
  private readonly botMessages: BotMessage[] = [];
  private readonly leads = new Map<string, BotLead>();
  private readonly drafts = new Map<string, BotReplyDraft>();

  private owns(ownerId: string, solutionId: string): boolean {
    return this.solutions.get(solutionId)?.ownerId === ownerId;
  }

  async createSolution(solution: Solution, version: SolutionVersion, cases: TestCase[]) {
    const slug = solution.bot?.slug;
    if (slug && (await this.slugTaken(slug))) throw new Error('builder: адрес бота занят');
    this.solutions.set(solution.id, clone(solution));
    this.versions.set(solution.id, [clone(version)]);
    for (const item of cases) this.cases.set(item.id, clone(item));
  }

  async getSolution(ownerId: string, id: string) {
    const found = this.solutions.get(id);
    return found && found.ownerId === ownerId ? clone(found) : null;
  }

  async listSolutions(ownerId: string) {
    return [...this.solutions.values()]
      .filter((item) => item.ownerId === ownerId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(clone);
  }

  async updateSolution(solution: Solution, expectedVersion: number) {
    const current = this.solutions.get(solution.id);
    if (!current || current.ownerId !== solution.ownerId || current.version !== expectedVersion)
      return null;
    const slug = solution.bot?.slug;
    if (
      slug &&
      [...this.solutions.values()].some(
        (item) => item.id !== solution.id && item.bot?.slug === slug,
      )
    )
      throw new Error('builder: адрес бота занят');
    const next = { ...clone(solution), version: expectedVersion + 1 };
    this.solutions.set(solution.id, next);
    return clone(next);
  }

  async deleteSolution(ownerId: string, id: string) {
    if (!this.owns(ownerId, id)) return false;
    this.solutions.delete(id);
    this.versions.delete(id);
    for (const [key, item] of this.cases) if (item.solutionId === id) this.cases.delete(key);
    for (const [key, item] of this.runs) if (item.solutionId === id) this.runs.delete(key);
    for (const [key, item] of this.conversations)
      if (item.solutionId === id) this.conversations.delete(key);
    for (let index = this.botMessages.length - 1; index >= 0; index -= 1)
      if (this.botMessages[index]!.solutionId === id) this.botMessages.splice(index, 1);
    for (const [key, item] of this.leads) if (item.solutionId === id) this.leads.delete(key);
    for (const [key, item] of this.drafts) if (item.solutionId === id) this.drafts.delete(key);
    for (const [key, thread] of this.threads) {
      if (thread.solutionId !== id) continue;
      this.threads.delete(key);
      for (const [messageId, message] of this.messages)
        if (message.threadId === key) this.messages.delete(messageId);
    }
    return true;
  }

  async addVersion(ownerId: string, version: SolutionVersion) {
    if (!this.owns(ownerId, version.solutionId)) return false;
    const list = this.versions.get(version.solutionId) ?? [];
    if (list.some((item) => item.number === version.number)) return false;
    list.push(clone(version));
    this.versions.set(version.solutionId, list);
    return true;
  }

  async getVersion(ownerId: string, solutionId: string, number: number) {
    if (!this.owns(ownerId, solutionId)) return null;
    const found = (this.versions.get(solutionId) ?? []).find((item) => item.number === number);
    return found ? clone(found) : null;
  }

  async listVersions(ownerId: string, solutionId: string) {
    if (!this.owns(ownerId, solutionId)) return [];
    return [...(this.versions.get(solutionId) ?? [])]
      .sort((a, b) => b.number - a.number)
      .map(clone);
  }

  async listCases(ownerId: string, solutionId: string) {
    if (!this.owns(ownerId, solutionId)) return [];
    return [...this.cases.values()]
      .filter((item) => item.solutionId === solutionId)
      .sort((a, b) => a.position - b.position)
      .map(clone);
  }

  async saveCase(ownerId: string, item: TestCase) {
    if (!this.owns(ownerId, item.solutionId)) return false;
    const existing = this.cases.get(item.id);
    if (existing && existing.solutionId !== item.solutionId) return false;
    this.cases.set(item.id, clone(item));
    return true;
  }

  async deleteCase(ownerId: string, solutionId: string, caseId: string) {
    const found = this.cases.get(caseId);
    if (!found || found.solutionId !== solutionId || !this.owns(ownerId, solutionId)) return false;
    this.cases.delete(caseId);
    return true;
  }

  async createRun(run: TestRun) {
    if (!this.owns(run.ownerId, run.solutionId)) return false;
    this.runs.set(run.id, clone(run));
    return true;
  }

  async getRun(ownerId: string, id: string) {
    const found = this.runs.get(id);
    return found && found.ownerId === ownerId ? clone(found) : null;
  }

  async latestRun(ownerId: string, solutionId: string) {
    const list = [...this.runs.values()]
      .filter((item) => item.ownerId === ownerId && item.solutionId === solutionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return list[0] ? clone(list[0]) : null;
  }

  async updateRun(run: TestRun, expectedVersion: number) {
    const current = this.runs.get(run.id);
    if (!current || current.ownerId !== run.ownerId || current.version !== expectedVersion)
      return null;
    const next = { ...clone(run), version: expectedVersion + 1 };
    this.runs.set(run.id, next);
    return clone(next);
  }

  async createThread(thread: ChatThread) {
    if (!this.owns(thread.ownerId, thread.solutionId)) return false;
    this.threads.set(thread.id, clone(thread));
    return true;
  }

  async getThread(ownerId: string, id: string) {
    const found = this.threads.get(id);
    return found && found.ownerId === ownerId ? clone(found) : null;
  }

  async listThreads(ownerId: string, solutionId: string) {
    return [...this.threads.values()]
      .filter((item) => item.ownerId === ownerId && item.solutionId === solutionId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(clone);
  }

  async touchThread(ownerId: string, id: string, at: string, title?: string) {
    const found = this.threads.get(id);
    if (!found || found.ownerId !== ownerId) return;
    this.threads.set(id, { ...found, updatedAt: at, ...(title ? { title } : {}) });
  }

  async addMessage(message: ChatMessage) {
    const thread = this.threads.get(message.threadId);
    if (!thread || thread.ownerId !== message.ownerId) return false;
    this.messages.set(message.id, clone(message));
    return true;
  }

  async listMessages(ownerId: string, threadId: string, limit: number) {
    const thread = this.threads.get(threadId);
    if (!thread || thread.ownerId !== ownerId) return [];
    return [...this.messages.values()]
      .filter((item) => item.threadId === threadId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-limit)
      .map(clone);
  }

  async getSolutionBySlug(slug: string) {
    const found = [...this.solutions.values()].find((item) => item.bot?.slug === slug);
    return found ? clone(found) : null;
  }

  async slugTaken(slug: string) {
    return [...this.solutions.values()].some((item) => item.bot?.slug === slug);
  }

  async listPublishedBots(): Promise<PublishedBot[]> {
    return [...this.solutions.values()]
      .filter(
        (item) =>
          item.type === 'customer_bot' &&
          item.status === 'active' &&
          item.activeVersion !== null &&
          item.bot,
      )
      .map((item) => ({
        ownerId: item.ownerId,
        solutionId: item.id,
        name: item.name,
        slug: item.bot!.slug,
      }))
      .sort((a, b) => a.ownerId.localeCompare(b.ownerId) || a.slug.localeCompare(b.slug));
  }

  async createConversation(conversation: BotConversation) {
    this.conversations.set(conversation.id, clone(conversation));
  }

  async getConversation(solutionId: string, id: string) {
    const found = this.conversations.get(id);
    return found && found.solutionId === solutionId ? clone(found) : null;
  }

  async addBotMessageOnce(message: BotMessage) {
    if (this.botMessages.some((item) => item.id === message.id)) return false;
    await this.addBotMessage(message);
    return true;
  }

  async setBotMessageDelivery(solutionId: string, messageId: string, delivery: string) {
    const found = this.botMessages.find(
      (item) => item.id === messageId && item.solutionId === solutionId,
    );
    if (found) found.delivery = delivery;
  }

  async takeOverConversation(
    ownerId: string,
    solutionId: string,
    conversationId: string,
    now: string,
    staleBefore: string,
  ) {
    const found = this.conversations.get(conversationId);
    if (!found || found.solutionId !== solutionId || found.ownerId !== ownerId) return null;
    const current = found.takeover;
    const started = !current || current.activeAt < staleBefore;
    found.takeover = started
      ? { by: ownerId, since: now, activeAt: now }
      : { ...current, activeAt: current.activeAt > now ? current.activeAt : now };
    return { conversation: clone(found), started };
  }

  async releaseConversation(solutionId: string, conversationId: string, activeAt: string | null) {
    const found = this.conversations.get(conversationId);
    if (!found || found.solutionId !== solutionId || !found.takeover) return false;
    if (activeAt !== null && found.takeover.activeAt !== activeAt) return false;
    found.takeover = null;
    return true;
  }

  async setSalesStage(
    solutionId: string,
    conversationId: string,
    stage: SalesStage,
    from: ReadonlyArray<SalesStage | null>,
    at: string,
  ) {
    const found = this.conversations.get(conversationId);
    if (!found || found.solutionId !== solutionId) return false;
    const current = found.salesStage ?? null;
    if (current === stage || !from.includes(current)) return false;
    found.salesStage = stage;
    found.salesStageAt = at;
    return true;
  }

  async optOutFollowups(solutionId: string, conversationId: string, at: string) {
    const found = this.conversations.get(conversationId);
    if (found && found.solutionId === solutionId) found.followupsOptOutAt ??= at;
  }

  async addBotMessage(message: BotMessage) {
    this.botMessages.push(clone(message));
    const conversation = this.conversations.get(message.conversationId);
    if (conversation) {
      conversation.messageCount += 1;
      conversation.updatedAt = message.createdAt;
    }
  }

  async contactState(solutionId: string, conversationId: string): Promise<ContactState> {
    return {
      formShown: this.botMessages.some(
        (item) =>
          item.solutionId === solutionId &&
          item.conversationId === conversationId &&
          item.role === 'assistant' &&
          item.offerContact,
      ),
      leadLeft: [...this.leads.values()].some(
        (item) => item.solutionId === solutionId && item.conversationId === conversationId,
      ),
    };
  }

  async botHistory(solutionId: string, conversationId: string, limit: number) {
    return this.botMessages
      .filter((item) => item.solutionId === solutionId && item.conversationId === conversationId)
      .slice(-limit)
      .map(clone);
  }

  async listConversations(ownerId: string, solutionId: string, limit: number) {
    if (!this.owns(ownerId, solutionId)) return [];
    return [...this.conversations.values()]
      .filter((item) => item.solutionId === solutionId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map(clone);
  }

  async listBotMessages(ownerId: string, solutionId: string, conversationId: string) {
    if (!this.owns(ownerId, solutionId)) return [];
    return this.botMessages
      .filter((item) => item.solutionId === solutionId && item.conversationId === conversationId)
      .map(clone);
  }

  async rateBotMessage(
    ownerId: string,
    solutionId: string,
    conversationId: string,
    messageId: string,
    rating: BotMessageRating | null,
  ) {
    const found = this.botMessages.find(
      (item) =>
        item.id === messageId &&
        item.conversationId === conversationId &&
        item.solutionId === solutionId &&
        item.ownerId === ownerId &&
        item.role === 'assistant' &&
        !item.author,
    );
    if (!found) return null;
    if (rating) found.rating = rating;
    else delete found.rating;
    return clone(found);
  }

  async deleteConversation(ownerId: string, solutionId: string, conversationId: string) {
    const conversation = this.conversations.get(conversationId);
    if (
      !this.owns(ownerId, solutionId) ||
      !conversation ||
      conversation.solutionId !== solutionId ||
      conversation.ownerId !== ownerId
    )
      return null;
    this.conversations.delete(conversationId);
    for (let index = this.botMessages.length - 1; index >= 0; index -= 1)
      if (this.botMessages[index]!.conversationId === conversationId)
        this.botMessages.splice(index, 1);
    for (const [key, item] of this.drafts)
      if (item.conversationId === conversationId) this.drafts.delete(key);
    let leads = 0;
    for (const [key, item] of this.leads)
      if (item.solutionId === solutionId && item.conversationId === conversationId) {
        this.leads.delete(key);
        leads += 1;
      }
    return { leads };
  }

  async botUsageSince(solutionId: string, since: string) {
    const items = this.botMessages.filter(
      (item) =>
        item.solutionId === solutionId && item.role === 'assistant' && item.createdAt >= since,
    );
    return {
      replies: items.length,
      creditsUsd: Math.round(items.reduce((sum, item) => sum + item.creditsUsd, 0) * 1e6) / 1e6,
    };
  }

  async createLead(lead: BotLead) {
    this.leads.set(lead.id, clone(lead));
  }

  async leadCountsBetween(from: string, to: string) {
    const counts = new Map<string, LeadCount>();
    for (const lead of this.leads.values()) {
      if (lead.createdAt < from || lead.createdAt >= to) continue;
      const solution = this.solutions.get(lead.solutionId);
      if (!solution) continue;
      const current = counts.get(solution.id) ?? {
        ownerId: solution.ownerId,
        solutionId: solution.id,
        solutionName: solution.name,
        count: 0,
      };
      counts.set(solution.id, { ...current, count: current.count + 1 });
    }
    return [...counts.values()];
  }

  async funnelFacts(ownerIds: readonly string[], skipSolutionIds: readonly string[]) {
    const owners = new Set(ownerIds);
    const skip = new Set(skipSolutionIds);
    const facts = new Map<string, FunnelFact>();
    const earliest = (a: string | null, b: string) => (a === null || b < a ? b : a);
    for (const item of this.solutions.values()) {
      if (!owners.has(item.ownerId) || skip.has(item.id)) continue;
      const current = facts.get(item.ownerId);
      facts.set(item.ownerId, {
        ownerId: item.ownerId,
        firstSolutionAt: earliest(current?.firstSolutionAt ?? null, item.createdAt),
        fromStarter: (current?.fromStarter ?? false) || typeof item.bot?.starter === 'string',
        fromAnalysis: (current?.fromAnalysis ?? false) || item.source !== null,
        firstCheckAt: current?.firstCheckAt ?? null,
        launched: (current?.launched ?? false) || item.activeVersion !== null,
        firstConversationAt: current?.firstConversationAt ?? null,
        firstLeadAt: current?.firstLeadAt ?? null,
      });
    }
    const counted = (solutionId: string) => {
      const solution = this.solutions.get(solutionId);
      return solution && !skip.has(solutionId) ? facts.get(solution.ownerId) : undefined;
    };
    for (const run of this.runs.values()) {
      const fact = counted(run.solutionId);
      if (fact) fact.firstCheckAt = earliest(fact.firstCheckAt, run.createdAt);
    }
    for (const conversation of this.conversations.values()) {
      const fact = counted(conversation.solutionId);
      if (fact)
        fact.firstConversationAt = earliest(fact.firstConversationAt, conversation.createdAt);
    }
    for (const lead of this.leads.values()) {
      const fact = counted(lead.solutionId);
      if (fact) fact.firstLeadAt = earliest(fact.firstLeadAt, lead.createdAt);
    }
    return [...facts.values()].map(clone);
  }

  async listLeadsBetween(solutionId: string, from: string, to: string, limit: number) {
    return [...this.leads.values()]
      .filter(
        (item) => item.solutionId === solutionId && item.createdAt >= from && item.createdAt < to,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit)
      .map(clone);
  }

  async unansweredCountsBetween(from: string, to: string) {
    const counts = new Map<string, LeadCount>();
    for (const message of this.botMessages) {
      if (message.role !== 'assistant' || message.noAnswer !== true) continue;
      if (message.createdAt < from || message.createdAt >= to) continue;
      const solution = this.solutions.get(message.solutionId);
      if (!solution) continue;
      const current = counts.get(solution.id) ?? {
        ownerId: solution.ownerId,
        solutionId: solution.id,
        solutionName: solution.name,
        count: 0,
      };
      counts.set(solution.id, { ...current, count: current.count + 1 });
    }
    return [...counts.values()];
  }

  async answerCountsBetween(from: string, to: string) {
    const counts = new Map<string, LeadCount>();
    for (const message of this.botMessages) {
      if (!isAgentAnswer(message)) continue;
      if (message.createdAt < from || message.createdAt >= to) continue;
      const solution = this.solutions.get(message.solutionId);
      if (!solution) continue;
      const current = counts.get(solution.id) ?? {
        ownerId: solution.ownerId,
        solutionId: solution.id,
        solutionName: solution.name,
        count: 0,
      };
      counts.set(solution.id, { ...current, count: current.count + 1 });
    }
    return [...counts.values()];
  }

  async listUnansweredBetween(solutionId: string, from: string, to: string, limit: number) {
    const questions: UnansweredQuestion[] = [];
    for (const [index, message] of this.botMessages.entries()) {
      if (message.solutionId !== solutionId || message.role !== 'assistant') continue;
      if (message.noAnswer !== true || message.createdAt < from || message.createdAt >= to)
        continue;
      const asked = this.botMessages
        .slice(0, index)
        .filter(
          (item) =>
            item.conversationId === message.conversationId &&
            item.role === 'user' &&
            item.createdAt <= message.createdAt,
        )
        .at(-1);
      if (asked) questions.push({ question: asked.content, createdAt: message.createdAt });
    }
    // Новые первыми; при равном времени — добавленные позже.
    return questions
      .reverse()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  // ─── «Черновик» ────────────────────────────────────────────────────────────

  async createDraft(draft: BotReplyDraft) {
    const superseded: BotReplyDraft[] = [];
    for (const item of this.drafts.values()) {
      if (item.conversationId !== draft.conversationId || item.status !== 'pending') continue;
      Object.assign(item, {
        status: 'superseded',
        decidedAt: draft.createdAt,
        updatedAt: draft.createdAt,
      });
      superseded.push(clone(item));
    }
    this.drafts.set(draft.id, clone(draft));
    return { superseded };
  }

  async getDraft(ownerId: string, id: string) {
    const found = this.drafts.get(id);
    return found && found.ownerId === ownerId ? clone(found) : null;
  }

  async pendingDraft(solutionId: string, conversationId: string) {
    const found = [...this.drafts.values()].find(
      (item) =>
        item.solutionId === solutionId &&
        item.conversationId === conversationId &&
        item.status === 'pending',
    );
    return found ? clone(found) : null;
  }

  async listPendingDrafts(ownerId: string, solutionId: string) {
    return [...this.drafts.values()]
      .filter(
        (item) =>
          item.ownerId === ownerId && item.solutionId === solutionId && item.status === 'pending',
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(clone);
  }

  async lastDraftAt(solutionId: string, conversationId: string) {
    let last: string | null = null;
    for (const item of this.drafts.values())
      if (item.solutionId === solutionId && item.conversationId === conversationId)
        if (last === null || item.createdAt > last) last = item.createdAt;
    return last;
  }

  async draftStats(solutionId: string, since: string, visitorPrefix?: string) {
    const recent = [...this.drafts.values()].filter(
      (item) =>
        item.solutionId === solutionId &&
        item.createdAt >= since &&
        (visitorPrefix === undefined ||
          (this.conversations.get(item.conversationId)?.visitorId.startsWith(visitorPrefix) ??
            false)),
    );
    return {
      total: recent.length,
      sentAsIs: recent.filter((item) => item.status === 'sent').length,
    };
  }

  async decideDraft(
    ownerId: string,
    id: string,
    status: 'sent' | 'edited',
    message: BotMessage,
  ): Promise<
    | { ok: true; draft: BotReplyDraft }
    | { ok: false; reason: 'not_found' | 'expired' | 'decided'; draft: BotReplyDraft | null }
  > {
    const found = this.drafts.get(id);
    if (!found || found.ownerId !== ownerId) return { ok: false, reason: 'not_found', draft: null };
    if (found.status !== 'pending') return { ok: false, reason: 'decided', draft: clone(found) };
    if (found.decideUntil <= message.createdAt)
      return { ok: false, reason: 'expired', draft: clone(found) };
    Object.assign(found, {
      status,
      decidedAt: message.createdAt,
      sentMessageId: message.id,
      updatedAt: message.createdAt,
    });
    await this.addBotMessage(message);
    return { ok: true, draft: clone(found) };
  }

  async closeDrafts(
    where: { due: true } | { conversationId: string } | { solutionId: string },
    status: 'expired' | 'cancelled',
    now: string,
    limit = 100,
  ) {
    const closed: BotReplyDraft[] = [];
    for (const item of this.drafts.values()) {
      if (closed.length >= limit) break;
      if (item.status !== 'pending') continue;
      if ('due' in where && item.decideUntil > now) continue;
      if ('conversationId' in where && item.conversationId !== where.conversationId) continue;
      if ('solutionId' in where && item.solutionId !== where.solutionId) continue;
      Object.assign(item, { status, decidedAt: now, updatedAt: now });
      closed.push(clone(item));
    }
    return closed;
  }

  async setDraftOwnerMessage(id: string, chatId: number, messageId: number) {
    const found = this.drafts.get(id);
    if (found) found.ownerChat = { chatId, messageId };
  }

  async setDraftEditPrompt(ownerId: string, id: string, promptMessageId: number) {
    const found = this.drafts.get(id);
    if (!found || found.ownerId !== ownerId || found.status !== 'pending' || !found.ownerChat)
      return false;
    found.editPromptMessageId = promptMessageId;
    return true;
  }

  async draftByEditPrompt(ownerId: string, chatId: number, promptMessageId: number) {
    const found = [...this.drafts.values()].find(
      (item) =>
        item.ownerId === ownerId &&
        item.status === 'pending' &&
        item.ownerChat?.chatId === chatId &&
        item.editPromptMessageId === promptMessageId,
    );
    return found ? clone(found) : null;
  }

  async listLeads(ownerId: string, solutionId: string, limit: number) {
    if (!this.owns(ownerId, solutionId)) return [];
    return [...this.leads.values()]
      .filter((item) => item.solutionId === solutionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(clone);
  }

  async setLeadStatus(
    ownerId: string,
    solutionId: string,
    leadId: string,
    status: BotLead['status'],
    at: string,
  ) {
    const found = this.leads.get(leadId);
    if (!found || found.solutionId !== solutionId || found.ownerId !== ownerId) return null;
    found.status = status;
    found.updatedAt = at;
    return clone(found);
  }

  async countNewLeads(ownerId: string, solutionId: string) {
    return [...this.leads.values()].filter(
      (item) => item.solutionId === solutionId && item.ownerId === ownerId && item.status === 'new',
    ).length;
  }

  async getLead(ownerId: string, leadId: string) {
    const lead = this.leads.get(leadId);
    return lead && lead.ownerId === ownerId ? clone(lead) : null;
  }
}

// ─── Postgres ─────────────────────────────────────────────────────────────────

function json<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

const iso = (value: string | Date): string => new Date(value).toISOString();

interface SolutionRow {
  id: string;
  user_id: string;
  type: Solution['type'];
  template: string;
  bot: unknown;
  status: Solution['status'];
  name: string;
  current_version: number | string;
  active_version: number | string | null;
  source: unknown;
  version: number | string;
  created_at: string | Date;
  updated_at: string | Date;
}

const SOLUTION_COLUMNS = `id, user_id, type, status, name, current_version, active_version, source,
  version, created_at, updated_at, bot, template`;

function toSolution(row: SolutionRow): Solution {
  return {
    id: row.id,
    ownerId: row.user_id,
    type: row.type,
    template: row.template,
    bot: json(row.bot, null),
    status: row.status,
    name: row.name,
    currentVersion: Number(row.current_version),
    activeVersion: row.active_version === null ? null : Number(row.active_version),
    source: json(row.source, null),
    version: Number(row.version),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

interface VersionRow {
  solution_id: string;
  number: number | string;
  config: unknown;
  created_at: string | Date;
}

const toVersion = (row: VersionRow): SolutionVersion => ({
  solutionId: row.solution_id,
  number: Number(row.number),
  config: json<AssistantConfig>(row.config, {} as AssistantConfig),
  createdAt: iso(row.created_at),
});

interface CaseRow {
  id: string;
  solution_id: string;
  position: number | string;
  input: string;
  criteria: unknown;
  created_at: string | Date;
  updated_at: string | Date;
}

const toCase = (row: CaseRow): TestCase => ({
  id: row.id,
  solutionId: row.solution_id,
  position: Number(row.position),
  input: row.input,
  criteria: json<string[]>(row.criteria, []),
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

interface RunRow {
  id: string;
  solution_id: string;
  user_id: string;
  version_number: number | string;
  cases_hash: string;
  status: TestRun['status'];
  results: unknown;
  version: number | string;
  created_at: string | Date;
  finished_at: string | Date | null;
}

const RUN_COLUMNS = `id, solution_id, user_id, version_number, cases_hash, status, results, version,
  created_at, finished_at`;

const toRun = (row: RunRow): TestRun => ({
  id: row.id,
  solutionId: row.solution_id,
  ownerId: row.user_id,
  versionNumber: Number(row.version_number),
  casesHash: row.cases_hash,
  status: row.status,
  results: json(row.results, []),
  version: Number(row.version),
  createdAt: iso(row.created_at),
  finishedAt: row.finished_at ? iso(row.finished_at) : null,
});

interface ThreadRow {
  id: string;
  solution_id: string;
  user_id: string;
  title: string;
  created_at: string | Date;
  updated_at: string | Date;
}

const toThread = (row: ThreadRow): ChatThread => ({
  id: row.id,
  solutionId: row.solution_id,
  ownerId: row.user_id,
  title: row.title,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

interface MessageRow {
  id: string;
  thread_id: string;
  user_id: string;
  role: ChatMessage['role'];
  content: string;
  data: unknown;
  status: ChatMessage['status'];
  created_at: string | Date;
}

const toMessage = (row: MessageRow): ChatMessage => {
  const data = json<Pick<ChatMessage, 'model' | 'image'>>(row.data, { model: null, image: null });
  return {
    id: row.id,
    threadId: row.thread_id,
    ownerId: row.user_id,
    role: row.role,
    content: row.content,
    model: data.model ?? null,
    image: data.image ?? null,
    status: row.status,
    createdAt: iso(row.created_at),
  };
};

interface ConversationRow {
  id: string;
  solution_id: string;
  user_id: string;
  visitor_id: string;
  message_count: number | string;
  created_at: string | Date;
  updated_at: string | Date;
  taken_over_by: string | null;
  taken_over_at: string | Date | null;
  owner_active_at: string | Date | null;
  sales_stage: SalesStage | null;
  sales_stage_at: string | Date | null;
  followups_opt_out_at: string | Date | null;
}

const CONVERSATION_INSERT_COLUMNS =
  'id, solution_id, user_id, visitor_id, message_count, created_at, updated_at';
const CONVERSATION_COLUMNS = `${CONVERSATION_INSERT_COLUMNS}, taken_over_by, taken_over_at, owner_active_at, sales_stage, sales_stage_at, followups_opt_out_at`;

const toConversation = (row: ConversationRow): BotConversation => ({
  id: row.id,
  solutionId: row.solution_id,
  ownerId: row.user_id,
  visitorId: row.visitor_id,
  messageCount: Number(row.message_count),
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  takeover:
    row.taken_over_by && row.taken_over_at && row.owner_active_at
      ? {
          by: row.taken_over_by,
          since: iso(row.taken_over_at),
          activeAt: iso(row.owner_active_at),
        }
      : null,
  salesStage: row.sales_stage ?? null,
  salesStageAt: row.sales_stage_at ? iso(row.sales_stage_at) : null,
  followupsOptOutAt: row.followups_opt_out_at ? iso(row.followups_opt_out_at) : null,
});

interface BotMessageRow {
  id: string;
  conversation_id: string;
  solution_id: string;
  user_id: string;
  role: BotMessage['role'];
  content: string;
  data: unknown;
  credits_usd: number | string;
  status: BotMessage['status'];
  created_at: string | Date;
}

const BOT_MESSAGE_COLUMNS =
  'id, conversation_id, solution_id, user_id, role, content, data, credits_usd, status, created_at';

const toBotMessage = (row: BotMessageRow): BotMessage => {
  const data = json<
    Pick<
      BotMessage,
      | 'model'
      | 'offerContact'
      | 'noAnswer'
      | 'rating'
      | 'author'
      | 'notice'
      | 'delivery'
      | 'reviewed'
    >
  >(row.data, {
    model: null,
    offerContact: false,
  });
  return {
    id: row.id,
    conversationId: row.conversation_id,
    solutionId: row.solution_id,
    ownerId: row.user_id,
    role: row.role,
    content: row.content,
    model: data.model ?? null,
    offerContact: Boolean(data.offerContact),
    ...(data.noAnswer === true ? { noAnswer: true } : {}),
    ...(data.rating === 'good' || data.rating === 'bad' ? { rating: data.rating } : {}),
    ...(data.author === 'owner' || data.author === 'notice' ? { author: data.author } : {}),
    ...(data.notice === 'takeover' || data.notice === 'released' ? { notice: data.notice } : {}),
    ...(typeof data.delivery === 'string' ? { delivery: data.delivery } : {}),
    ...(data.reviewed === 'sent' || data.reviewed === 'edited' ? { reviewed: data.reviewed } : {}),
    creditsUsd: Number(row.credits_usd),
    status: row.status,
    createdAt: iso(row.created_at),
  };
};

/** `bot_messages.data`: всё, кроме колонок. */
const botMessageData = (message: BotMessage) =>
  JSON.stringify({
    model: message.model,
    offerContact: message.offerContact,
    ...(message.noAnswer === true ? { noAnswer: true } : {}),
    ...(message.author ? { author: message.author } : {}),
    ...(message.notice ? { notice: message.notice } : {}),
    ...(message.delivery ? { delivery: message.delivery } : {}),
    ...(message.reviewed ? { reviewed: message.reviewed } : {}),
  });

interface DraftRow {
  id: string;
  user_id: string;
  solution_id: string;
  conversation_id: string;
  question_message_id: string;
  content: string;
  offer_contact: boolean;
  status: BotReplyDraftStatus;
  decide_until: string | Date;
  decided_at: string | Date | null;
  sent_message_id: string | null;
  owner_chat_id: number | string | null;
  owner_message_id: number | string | null;
  edit_prompt_message_id: number | string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

const DRAFT_COLUMNS =
  'id, user_id, solution_id, conversation_id, question_message_id, content, offer_contact, status, ' +
  'decide_until, decided_at, sent_message_id, owner_chat_id, owner_message_id, ' +
  'edit_prompt_message_id, created_at, updated_at';

const toDraft = (row: DraftRow): BotReplyDraft => ({
  id: row.id,
  ownerId: row.user_id,
  solutionId: row.solution_id,
  conversationId: row.conversation_id,
  questionMessageId: row.question_message_id,
  content: row.content,
  offerContact: row.offer_contact === true,
  status: row.status,
  decideUntil: iso(row.decide_until),
  decidedAt: row.decided_at ? iso(row.decided_at) : null,
  sentMessageId: row.sent_message_id,
  ownerChat:
    row.owner_chat_id !== null && row.owner_message_id !== null
      ? { chatId: Number(row.owner_chat_id), messageId: Number(row.owner_message_id) }
      : null,
  editPromptMessageId:
    row.edit_prompt_message_id === null ? null : Number(row.edit_prompt_message_id),
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

interface LeadRow {
  id: string;
  solution_id: string;
  user_id: string;
  conversation_id: string | null;
  name: string;
  contact: string;
  question: string;
  status: BotLead['status'];
  created_at: string | Date;
  updated_at: string | Date;
}

const LEAD_COLUMNS =
  'id, solution_id, user_id, conversation_id, name, contact, question, status, created_at, updated_at';

const toLead = (row: LeadRow): BotLead => ({
  id: row.id,
  solutionId: row.solution_id,
  ownerId: row.user_id,
  conversationId: row.conversation_id,
  name: row.name,
  contact: row.contact,
  question: row.question,
  status: row.status,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

/**
 * Журнал действий ИИ (`ai_actions`, 0029): агента или разговор удаляют — подробности с данными
 * клиента стираются тем же запросом. После удаления связь обнуляется, и строк уже не найти. Сама
 * строка остаётся для счёта; ждавшее решения больше не выполнится.
 */
const forgetActions = (column: 'agent_id' | 'conversation_id', owner = '$2') =>
  `UPDATE ai_actions
      SET details = '{}'::jsonb, target_url = NULL, target_ref = NULL, updated_at = now(),
          status = CASE WHEN status = 'waiting_owner' THEN 'expired' ELSE status END
    WHERE ${column} = $1 AND user_id = ${owner}`;

export class PostgresBuilderStore implements BuilderStore {
  constructor(private readonly db: SqlRunner) {}

  async createSolution(solution: Solution, version: SolutionVersion, cases: TestCase[]) {
    await this.db.query(
      `INSERT INTO solutions (${SOLUTION_COLUMNS}, slug)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $9, $10::timestamptz, $11::timestamptz,
               $12::text::jsonb, $14, $13)`,
      [
        solution.id,
        solution.ownerId,
        solution.type,
        solution.status,
        solution.name,
        solution.currentVersion,
        solution.activeVersion,
        JSON.stringify(solution.source),
        solution.version,
        solution.createdAt,
        solution.updatedAt,
        JSON.stringify(solution.bot ?? null),
        solution.bot?.slug ?? null,
        solution.template,
      ],
    );
    await this.addVersion(solution.ownerId, version);
    for (const item of cases) await this.saveCase(solution.ownerId, item);
  }

  async getSolution(ownerId: string, id: string) {
    const rows = await this.db.query<SolutionRow>(
      `SELECT ${SOLUTION_COLUMNS} FROM solutions WHERE id = $1 AND user_id = $2`,
      [id, ownerId],
    );
    return rows[0] ? toSolution(rows[0]) : null;
  }

  async listSolutions(ownerId: string) {
    const rows = await this.db.query<SolutionRow>(
      `SELECT ${SOLUTION_COLUMNS} FROM solutions WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100`,
      [ownerId],
    );
    return rows.map(toSolution);
  }

  async updateSolution(solution: Solution, expectedVersion: number) {
    const rows = await this.db.query<SolutionRow>(
      `UPDATE solutions SET status = $3, name = $4, current_version = $5, active_version = $6,
         updated_at = $7::timestamptz, bot = $9::text::jsonb, slug = $10, version = version + 1
       WHERE id = $1 AND user_id = $2 AND version = $8
       RETURNING ${SOLUTION_COLUMNS}`,
      [
        solution.id,
        solution.ownerId,
        solution.status,
        solution.name,
        solution.currentVersion,
        solution.activeVersion,
        solution.updatedAt,
        expectedVersion,
        JSON.stringify(solution.bot ?? null),
        solution.bot?.slug ?? null,
      ],
    );
    return rows[0] ? toSolution(rows[0]) : null;
  }

  async deleteSolution(ownerId: string, id: string) {
    const rows = await this.db.query<{ id: string }>(
      `WITH actions AS (${forgetActions('agent_id')})
       DELETE FROM solutions WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, ownerId],
    );
    return rows.length > 0;
  }

  async addVersion(ownerId: string, version: SolutionVersion) {
    const rows = await this.db.query<{ number: number }>(
      `INSERT INTO solution_versions (solution_id, number, config, created_at)
       SELECT $1, $2, $3::text::jsonb, $4::timestamptz
       WHERE EXISTS (SELECT 1 FROM solutions WHERE id = $1 AND user_id = $5)
       ON CONFLICT DO NOTHING RETURNING number`,
      [
        version.solutionId,
        version.number,
        JSON.stringify(version.config),
        version.createdAt,
        ownerId,
      ],
    );
    return rows.length > 0;
  }

  async getVersion(ownerId: string, solutionId: string, number: number) {
    const rows = await this.db.query<VersionRow>(
      `SELECT v.solution_id, v.number, v.config, v.created_at FROM solution_versions v
       JOIN solutions s ON s.id = v.solution_id
       WHERE v.solution_id = $1 AND v.number = $2 AND s.user_id = $3`,
      [solutionId, number, ownerId],
    );
    return rows[0] ? toVersion(rows[0]) : null;
  }

  async listVersions(ownerId: string, solutionId: string) {
    const rows = await this.db.query<VersionRow>(
      `SELECT v.solution_id, v.number, v.config, v.created_at FROM solution_versions v
       JOIN solutions s ON s.id = v.solution_id
       WHERE v.solution_id = $1 AND s.user_id = $2 ORDER BY v.number DESC`,
      [solutionId, ownerId],
    );
    return rows.map(toVersion);
  }

  async listCases(ownerId: string, solutionId: string) {
    const rows = await this.db.query<CaseRow>(
      `SELECT id, solution_id, position, input, criteria, created_at, updated_at
       FROM solution_test_cases WHERE solution_id = $1 AND user_id = $2 ORDER BY position`,
      [solutionId, ownerId],
    );
    return rows.map(toCase);
  }

  async saveCase(ownerId: string, item: TestCase) {
    const rows = await this.db.query<{ id: string }>(
      `INSERT INTO solution_test_cases
         (id, solution_id, user_id, position, input, criteria, created_at, updated_at)
       SELECT $1, $2, $3, $4, $5, $6::text::jsonb, $7::timestamptz, $8::timestamptz
       WHERE EXISTS (SELECT 1 FROM solutions WHERE id = $2 AND user_id = $3)
       ON CONFLICT (id) DO UPDATE SET position = EXCLUDED.position, input = EXCLUDED.input,
         criteria = EXCLUDED.criteria, updated_at = EXCLUDED.updated_at
       WHERE solution_test_cases.solution_id = EXCLUDED.solution_id
         AND solution_test_cases.user_id = EXCLUDED.user_id
       RETURNING id`,
      [
        item.id,
        item.solutionId,
        ownerId,
        item.position,
        item.input,
        JSON.stringify(item.criteria),
        item.createdAt,
        item.updatedAt,
      ],
    );
    return rows.length > 0;
  }

  async deleteCase(ownerId: string, solutionId: string, caseId: string) {
    const rows = await this.db.query<{ id: string }>(
      `DELETE FROM solution_test_cases WHERE id = $1 AND solution_id = $2 AND user_id = $3
       RETURNING id`,
      [caseId, solutionId, ownerId],
    );
    return rows.length > 0;
  }

  async createRun(run: TestRun) {
    const rows = await this.db.query<{ id: string }>(
      `INSERT INTO solution_test_runs (${RUN_COLUMNS})
       SELECT $1, $2, $3, $4, $5, $6, $7::text::jsonb, $8, $9::timestamptz, $10::timestamptz
       WHERE EXISTS (SELECT 1 FROM solutions WHERE id = $2 AND user_id = $3)
       RETURNING id`,
      [
        run.id,
        run.solutionId,
        run.ownerId,
        run.versionNumber,
        run.casesHash,
        run.status,
        JSON.stringify(run.results),
        run.version,
        run.createdAt,
        run.finishedAt,
      ],
    );
    return rows.length > 0;
  }

  async getRun(ownerId: string, id: string) {
    const rows = await this.db.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM solution_test_runs WHERE id = $1 AND user_id = $2`,
      [id, ownerId],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  async latestRun(ownerId: string, solutionId: string) {
    const rows = await this.db.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM solution_test_runs WHERE solution_id = $1 AND user_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [solutionId, ownerId],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  async updateRun(run: TestRun, expectedVersion: number) {
    const rows = await this.db.query<RunRow>(
      `UPDATE solution_test_runs SET status = $3, results = $4::text::jsonb,
         finished_at = $5::timestamptz, version = version + 1
       WHERE id = $1 AND user_id = $2 AND version = $6 RETURNING ${RUN_COLUMNS}`,
      [
        run.id,
        run.ownerId,
        run.status,
        JSON.stringify(run.results),
        run.finishedAt,
        expectedVersion,
      ],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  async createThread(thread: ChatThread) {
    const rows = await this.db.query<{ id: string }>(
      `INSERT INTO solution_threads (id, solution_id, user_id, title, created_at, updated_at)
       SELECT $1, $2, $3, $4, $5::timestamptz, $6::timestamptz
       WHERE EXISTS (SELECT 1 FROM solutions WHERE id = $2 AND user_id = $3)
       RETURNING id`,
      [
        thread.id,
        thread.solutionId,
        thread.ownerId,
        thread.title,
        thread.createdAt,
        thread.updatedAt,
      ],
    );
    return rows.length > 0;
  }

  async getThread(ownerId: string, id: string) {
    const rows = await this.db.query<ThreadRow>(
      `SELECT id, solution_id, user_id, title, created_at, updated_at FROM solution_threads
       WHERE id = $1 AND user_id = $2`,
      [id, ownerId],
    );
    return rows[0] ? toThread(rows[0]) : null;
  }

  async listThreads(ownerId: string, solutionId: string) {
    const rows = await this.db.query<ThreadRow>(
      `SELECT id, solution_id, user_id, title, created_at, updated_at FROM solution_threads
       WHERE solution_id = $1 AND user_id = $2 ORDER BY updated_at DESC LIMIT 50`,
      [solutionId, ownerId],
    );
    return rows.map(toThread);
  }

  async touchThread(ownerId: string, id: string, at: string, title?: string) {
    await this.db.query(
      `UPDATE solution_threads SET updated_at = $3::timestamptz, title = COALESCE($4, title)
       WHERE id = $1 AND user_id = $2`,
      [id, ownerId, at, title ?? null],
    );
  }

  async addMessage(message: ChatMessage) {
    const rows = await this.db.query<{ id: string }>(
      `INSERT INTO solution_messages (id, thread_id, user_id, role, content, data, status, created_at)
       SELECT $1, $2, $3, $4, $5, $6::text::jsonb, $7, $8::timestamptz
       WHERE EXISTS (SELECT 1 FROM solution_threads WHERE id = $2 AND user_id = $3)
       RETURNING id`,
      [
        message.id,
        message.threadId,
        message.ownerId,
        message.role,
        message.content,
        JSON.stringify({ model: message.model, image: message.image }),
        message.status,
        message.createdAt,
      ],
    );
    return rows.length > 0;
  }

  async listMessages(ownerId: string, threadId: string, limit: number) {
    const rows = await this.db.query<MessageRow>(
      `SELECT * FROM (
         SELECT id, thread_id, user_id, role, content, data, status, created_at
         FROM solution_messages WHERE thread_id = $1 AND user_id = $2
         ORDER BY created_at DESC LIMIT $3
       ) recent ORDER BY created_at`,
      [threadId, ownerId, limit],
    );
    return rows.map(toMessage);
  }

  async getSolutionBySlug(slug: string) {
    const rows = await this.db.query<SolutionRow>(
      `SELECT ${SOLUTION_COLUMNS} FROM solutions WHERE slug = $1`,
      [slug],
    );
    return rows[0] ? toSolution(rows[0]) : null;
  }

  async slugTaken(slug: string) {
    const rows = await this.db.query<{ id: string }>(`SELECT id FROM solutions WHERE slug = $1`, [
      slug,
    ]);
    return rows.length > 0;
  }

  async listPublishedBots(): Promise<PublishedBot[]> {
    const rows = await this.db.query<{
      id: string;
      user_id: string;
      name: string;
      slug: string;
    }>(
      `SELECT id, user_id, name, slug FROM solutions
       WHERE type = 'customer_bot' AND status = 'active' AND active_version IS NOT NULL
         AND slug IS NOT NULL
       ORDER BY user_id, slug`,
    );
    return rows.map((row) => ({
      ownerId: row.user_id,
      solutionId: row.id,
      name: row.name,
      slug: row.slug,
    }));
  }

  async createConversation(conversation: BotConversation) {
    await this.db.query(
      `INSERT INTO bot_conversations (${CONVERSATION_INSERT_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)`,
      [
        conversation.id,
        conversation.solutionId,
        conversation.ownerId,
        conversation.visitorId,
        conversation.messageCount,
        conversation.createdAt,
        conversation.updatedAt,
      ],
    );
  }

  async getConversation(solutionId: string, id: string) {
    const rows = await this.db.query<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM bot_conversations WHERE id = $1 AND solution_id = $2`,
      [id, solutionId],
    );
    return rows[0] ? toConversation(rows[0]) : null;
  }

  async addBotMessage(message: BotMessage) {
    await this.insertBotMessage(message, false);
  }

  async addBotMessageOnce(message: BotMessage) {
    return this.insertBotMessage(message, true);
  }

  private async insertBotMessage(message: BotMessage, once: boolean): Promise<boolean> {
    const inserted = await this.db.query<{ id: string }>(
      `INSERT INTO bot_messages (${BOT_MESSAGE_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8, $9, $10::timestamptz)
       ${once ? 'ON CONFLICT (id) DO NOTHING' : ''}
       RETURNING id`,
      [
        message.id,
        message.conversationId,
        message.solutionId,
        message.ownerId,
        message.role,
        message.content,
        botMessageData(message),
        message.creditsUsd,
        message.status,
        message.createdAt,
      ],
    );
    if (inserted.length === 0) return false;
    await this.db.query(
      `UPDATE bot_conversations SET message_count = message_count + 1, updated_at = $2::timestamptz
       WHERE id = $1`,
      [message.conversationId, message.createdAt],
    );
    return true;
  }

  async setBotMessageDelivery(solutionId: string, messageId: string, delivery: string) {
    await this.db.query(
      `UPDATE bot_messages SET data = data || jsonb_build_object('delivery', $3::text)
       WHERE id = $1 AND solution_id = $2`,
      [messageId, solutionId, delivery],
    );
  }

  async takeOverConversation(
    ownerId: string,
    solutionId: string,
    conversationId: string,
    now: string,
    staleBefore: string,
  ) {
    // Одна команда: SET видит прежние значения строки, поэтому «уже у владельца и не истекло»
    // решается в той же строке без гонки двух запросов.
    const rows = await this.db.query<ConversationRow & { started: boolean }>(
      `WITH previous AS (
         SELECT id, (taken_over_at IS NOT NULL AND owner_active_at >= $5::timestamptz) AS kept
           FROM bot_conversations
          WHERE id = $1 AND solution_id = $2 AND user_id = $3
          FOR UPDATE
       )
       UPDATE bot_conversations c SET
         taken_over_by = CASE WHEN p.kept THEN c.taken_over_by ELSE $3 END,
         taken_over_at = CASE WHEN p.kept THEN c.taken_over_at ELSE $4::timestamptz END,
         owner_active_at = CASE WHEN p.kept THEN GREATEST(c.owner_active_at, $4::timestamptz)
                                ELSE $4::timestamptz END
         FROM previous p
        WHERE c.id = p.id
       RETURNING ${CONVERSATION_COLUMNS.split(', ')
         .map((column) => `c.${column}`)
         .join(', ')}, NOT p.kept AS started`,
      [conversationId, solutionId, ownerId, now, staleBefore],
    );
    const row = rows[0];
    return row ? { conversation: toConversation(row), started: row.started === true } : null;
  }

  async releaseConversation(solutionId: string, conversationId: string, activeAt: string | null) {
    const rows = await this.db.query<{ id: string }>(
      `UPDATE bot_conversations
          SET taken_over_by = NULL, taken_over_at = NULL, owner_active_at = NULL
        WHERE id = $1 AND solution_id = $2 AND taken_over_at IS NOT NULL
          AND ($3::timestamptz IS NULL OR owner_active_at = $3::timestamptz)
        RETURNING id`,
      [conversationId, solutionId, activeAt],
    );
    return rows.length > 0;
  }

  async setSalesStage(
    solutionId: string,
    conversationId: string,
    stage: SalesStage,
    from: ReadonlyArray<SalesStage | null>,
    at: string,
  ) {
    const rows = await this.db.query<{ id: string }>(
      `UPDATE bot_conversations SET sales_stage = $3, sales_stage_at = $5::timestamptz
        WHERE id = $1 AND solution_id = $2 AND sales_stage IS DISTINCT FROM $3
          AND COALESCE(sales_stage, 'none') = ANY(string_to_array($4, ','))
        RETURNING id`,
      [conversationId, solutionId, stage, from.map((item) => item ?? 'none').join(','), at],
    );
    return rows.length > 0;
  }

  async optOutFollowups(solutionId: string, conversationId: string, at: string) {
    await this.db.query(
      `UPDATE bot_conversations SET followups_opt_out_at = $3::timestamptz
        WHERE id = $1 AND solution_id = $2 AND followups_opt_out_at IS NULL`,
      [conversationId, solutionId, at],
    );
  }

  async contactState(solutionId: string, conversationId: string): Promise<ContactState> {
    const rows = await this.db.query<{ form_shown: boolean; lead_left: boolean }>(
      `SELECT
         EXISTS (SELECT 1 FROM bot_messages
                  WHERE conversation_id = $1 AND solution_id = $2 AND role = 'assistant'
                    AND data ->> 'offerContact' = 'true') AS form_shown,
         EXISTS (SELECT 1 FROM bot_leads
                  WHERE conversation_id = $1 AND solution_id = $2) AS lead_left`,
      [conversationId, solutionId],
    );
    return { formShown: rows[0]?.form_shown === true, leadLeft: rows[0]?.lead_left === true };
  }

  async botHistory(solutionId: string, conversationId: string, limit: number) {
    const rows = await this.db.query<BotMessageRow>(
      `SELECT ${BOT_MESSAGE_COLUMNS} FROM (
         SELECT ${BOT_MESSAGE_COLUMNS} FROM bot_messages
         WHERE conversation_id = $1 AND solution_id = $2 ORDER BY created_at DESC LIMIT $3
       ) last ORDER BY created_at`,
      [conversationId, solutionId, limit],
    );
    return rows.map(toBotMessage);
  }

  async listConversations(ownerId: string, solutionId: string, limit: number) {
    const rows = await this.db.query<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM bot_conversations
       WHERE solution_id = $1 AND user_id = $2 ORDER BY updated_at DESC LIMIT $3`,
      [solutionId, ownerId, limit],
    );
    return rows.map(toConversation);
  }

  async listBotMessages(ownerId: string, solutionId: string, conversationId: string) {
    const rows = await this.db.query<BotMessageRow>(
      `SELECT ${BOT_MESSAGE_COLUMNS} FROM bot_messages
       WHERE conversation_id = $1 AND solution_id = $2 AND user_id = $3 ORDER BY created_at LIMIT 500`,
      [conversationId, solutionId, ownerId],
    );
    return rows.map(toBotMessage);
  }

  async rateBotMessage(
    ownerId: string,
    solutionId: string,
    conversationId: string,
    messageId: string,
    rating: BotMessageRating | null,
  ) {
    const rows = await this.db.query<BotMessageRow>(
      `UPDATE bot_messages
       SET data = CASE WHEN $5::text IS NULL THEN data - 'rating'
                       ELSE data || jsonb_build_object('rating', $5::text) END
       WHERE id = $1 AND conversation_id = $2 AND solution_id = $3 AND user_id = $4
         AND role = 'assistant' AND NOT (data ? 'author')
       RETURNING ${BOT_MESSAGE_COLUMNS}`,
      [messageId, conversationId, solutionId, ownerId, rating],
    );
    return rows[0] ? toBotMessage(rows[0]) : null;
  }

  async deleteConversation(ownerId: string, solutionId: string, conversationId: string) {
    // Одна команда — одна транзакция: разговор (сообщения и чат Telegram — каскадом) и его заявки.
    const rows = await this.db.query<{ conversations: number | string; leads: number | string }>(
      `WITH conversation AS (
         DELETE FROM bot_conversations WHERE id = $1 AND solution_id = $2 AND user_id = $3
         RETURNING id
       ), actions AS (${forgetActions('conversation_id', '$3')} AND agent_id = $2
       ), leads AS (
         DELETE FROM bot_leads
          WHERE solution_id = $2 AND user_id = $3
            AND conversation_id IN (SELECT id FROM conversation)
         RETURNING id
       )
       SELECT (SELECT count(*) FROM conversation) AS conversations,
              (SELECT count(*) FROM leads) AS leads`,
      [conversationId, solutionId, ownerId],
    );
    if (Number(rows[0]?.conversations ?? 0) === 0) return null;
    return { leads: Number(rows[0]?.leads ?? 0) };
  }

  async botUsageSince(solutionId: string, since: string) {
    const rows = await this.db.query<{ replies: number | string; credits: number | string | null }>(
      `SELECT count(*) AS replies, sum(credits_usd) AS credits FROM bot_messages
       WHERE solution_id = $1 AND role = 'assistant' AND created_at >= $2::timestamptz`,
      [solutionId, since],
    );
    return {
      replies: Number(rows[0]?.replies ?? 0),
      creditsUsd: Math.round(Number(rows[0]?.credits ?? 0) * 1e6) / 1e6,
    };
  }

  async createLead(lead: BotLead) {
    await this.db.query(
      `INSERT INTO bot_leads (${LEAD_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz)`,
      [
        lead.id,
        lead.solutionId,
        lead.ownerId,
        lead.conversationId,
        lead.name,
        lead.contact,
        lead.question,
        lead.status,
        lead.createdAt,
        lead.updatedAt,
      ],
    );
  }

  async leadCountsBetween(from: string, to: string) {
    const rows = await this.db.query<{
      user_id: string;
      solution_id: string;
      name: string;
      count: string | number;
    }>(
      `SELECT s.user_id, s.id AS solution_id, s.name, count(*) AS count
       FROM bot_leads l JOIN solutions s ON s.id = l.solution_id
       WHERE l.created_at >= $1::timestamptz AND l.created_at < $2::timestamptz
       GROUP BY s.user_id, s.id, s.name`,
      [from, to],
    );
    return rows.map((row) => ({
      ownerId: row.user_id,
      solutionId: row.solution_id,
      solutionName: row.name,
      count: Number(row.count),
    }));
  }

  async funnelFacts(ownerIds: readonly string[], skipSolutionIds: readonly string[]) {
    if (ownerIds.length === 0) return [];
    const rows = await this.db.query<{
      user_id: string;
      first_solution_at: Date | string;
      from_starter: boolean;
      from_analysis: boolean;
      first_check_at: Date | string | null;
      launched: boolean;
      first_conversation_at: Date | string | null;
      first_lead_at: Date | string | null;
    }>(
      `WITH owned AS (
         SELECT id, user_id, created_at, bot, source, active_version FROM solutions
         WHERE user_id = ANY($1::text[]) AND NOT (id = ANY($2::text[]))
       )
       SELECT o.user_id,
         min(o.created_at) AS first_solution_at,
         bool_or(o.bot ->> 'starter' IS NOT NULL) AS from_starter,
         bool_or(jsonb_typeof(o.source) = 'object') AS from_analysis,
         bool_or(o.active_version IS NOT NULL) AS launched,
         (SELECT min(r.created_at) FROM solution_test_runs r
            WHERE r.solution_id IN (SELECT id FROM owned WHERE owned.user_id = o.user_id)) AS first_check_at,
         (SELECT min(c.created_at) FROM bot_conversations c
            WHERE c.solution_id IN (SELECT id FROM owned WHERE owned.user_id = o.user_id)) AS first_conversation_at,
         (SELECT min(l.created_at) FROM bot_leads l
            WHERE l.solution_id IN (SELECT id FROM owned WHERE owned.user_id = o.user_id)) AS first_lead_at
       FROM owned o GROUP BY o.user_id`,
      [ownerIds, skipSolutionIds],
    );
    const iso = (value: Date | string | null) =>
      value === null ? null : new Date(value).toISOString();
    return rows.map((row) => ({
      ownerId: row.user_id,
      firstSolutionAt: new Date(row.first_solution_at).toISOString(),
      fromStarter: row.from_starter,
      fromAnalysis: row.from_analysis,
      firstCheckAt: iso(row.first_check_at),
      launched: row.launched,
      firstConversationAt: iso(row.first_conversation_at),
      firstLeadAt: iso(row.first_lead_at),
    }));
  }

  async listLeadsBetween(solutionId: string, from: string, to: string, limit: number) {
    const rows = await this.db.query<LeadRow>(
      `SELECT ${LEAD_COLUMNS} FROM bot_leads
       WHERE solution_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
       ORDER BY created_at LIMIT $4`,
      [solutionId, from, to, limit],
    );
    return rows.map(toLead);
  }

  async unansweredCountsBetween(from: string, to: string) {
    // От решений к сообщениям: индекс bot_messages_solution_day (solution_id, created_at).
    const rows = await this.db.query<{
      user_id: string;
      solution_id: string;
      name: string;
      count: string | number;
    }>(
      `SELECT s.user_id, s.id AS solution_id, s.name, count(*) AS count
       FROM solutions s JOIN bot_messages a ON a.solution_id = s.id
       WHERE a.created_at >= $1::timestamptz AND a.created_at < $2::timestamptz
         AND a.role = 'assistant' AND a.data ->> 'noAnswer' = 'true'
       GROUP BY s.user_id, s.id, s.name`,
      [from, to],
    );
    return rows.map((row) => ({
      ownerId: row.user_id,
      solutionId: row.solution_id,
      solutionName: row.name,
      count: Number(row.count),
    }));
  }

  async answerCountsBetween(from: string, to: string) {
    // То же правило, что isAgentAnswer; от решений к сообщениям (индекс bot_messages_solution_day).
    const rows = await this.db.query<{
      user_id: string;
      solution_id: string;
      name: string;
      count: string | number;
    }>(
      `SELECT s.user_id, s.id AS solution_id, s.name, count(*) AS count
       FROM solutions s JOIN bot_messages a ON a.solution_id = s.id
       WHERE a.created_at >= $1::timestamptz AND a.created_at < $2::timestamptz
         AND a.role = 'assistant' AND a.status = 'complete' AND NOT (a.data ? 'author')
         AND (jsonb_typeof(a.data -> 'model') = 'object' OR a.data ? 'reviewed')
       GROUP BY s.user_id, s.id, s.name`,
      [from, to],
    );
    return rows.map((row) => ({
      ownerId: row.user_id,
      solutionId: row.solution_id,
      solutionName: row.name,
      count: Number(row.count),
    }));
  }

  async listUnansweredBetween(solutionId: string, from: string, to: string, limit: number) {
    // Вопрос — последнее сообщение клиента в том же разговоре до ответа (индекс bot_messages_conversation).
    const rows = await this.db.query<{ question: string; created_at: string | Date }>(
      `SELECT u.content AS question, a.created_at
       FROM bot_messages a
       CROSS JOIN LATERAL (
         SELECT content FROM bot_messages
         WHERE conversation_id = a.conversation_id AND role = 'user'
           AND created_at <= a.created_at
         ORDER BY created_at DESC LIMIT 1
       ) u
       WHERE a.solution_id = $1 AND a.created_at >= $2::timestamptz AND a.created_at < $3::timestamptz
         AND a.role = 'assistant' AND a.data ->> 'noAnswer' = 'true'
       ORDER BY a.created_at DESC LIMIT $4`,
      [solutionId, from, to, limit],
    );
    return rows.map((row) => ({ question: row.question, createdAt: iso(row.created_at) }));
  }

  async listLeads(ownerId: string, solutionId: string, limit: number) {
    const rows = await this.db.query<LeadRow>(
      `SELECT ${LEAD_COLUMNS} FROM bot_leads WHERE solution_id = $1 AND user_id = $2
       ORDER BY created_at DESC LIMIT $3`,
      [solutionId, ownerId, limit],
    );
    return rows.map(toLead);
  }

  async setLeadStatus(
    ownerId: string,
    solutionId: string,
    leadId: string,
    status: BotLead['status'],
    at: string,
  ) {
    const rows = await this.db.query<LeadRow>(
      `UPDATE bot_leads SET status = $4, updated_at = $5::timestamptz
       WHERE id = $1 AND solution_id = $2 AND user_id = $3 RETURNING ${LEAD_COLUMNS}`,
      [leadId, solutionId, ownerId, status, at],
    );
    return rows[0] ? toLead(rows[0]) : null;
  }

  async countNewLeads(ownerId: string, solutionId: string) {
    const rows = await this.db.query<{ count: number | string }>(
      `SELECT count(*) AS count FROM bot_leads WHERE solution_id = $1 AND user_id = $2 AND status = 'new'`,
      [solutionId, ownerId],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async getLead(ownerId: string, leadId: string) {
    const rows = await this.db.query<LeadRow>(
      `SELECT ${LEAD_COLUMNS} FROM bot_leads WHERE id = $1 AND user_id = $2`,
      [leadId, ownerId],
    );
    return rows[0] ? toLead(rows[0]) : null;
  }

  // ─── «Черновик» (таблица bot_reply_drafts, 0024) ───────────────────────────

  async createDraft(draft: BotReplyDraft) {
    // Две команды без транзакции: прежний ждущий закрывается, новый вставляется. Параллельный
    // черновик того же разговора (уникальный частичный индекс) — ещё один круг: он тоже заменяется.
    const superseded: BotReplyDraft[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const closed = await this.db.query<DraftRow>(
        `UPDATE bot_reply_drafts
            SET status = 'superseded', decided_at = $2::timestamptz, updated_at = $2::timestamptz
          WHERE conversation_id = $1 AND status = 'pending'
          RETURNING ${DRAFT_COLUMNS}`,
        [draft.conversationId, draft.createdAt],
      );
      superseded.push(...closed.map(toDraft));
      const inserted = await this.db.query<{ id: string }>(
        `INSERT INTO bot_reply_drafts (${DRAFT_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8::timestamptz, NULL, NULL, NULL, NULL,
                 NULL, $9::timestamptz, $9::timestamptz)
         ON CONFLICT (conversation_id) WHERE status = 'pending' DO NOTHING
         RETURNING id`,
        [
          draft.id,
          draft.ownerId,
          draft.solutionId,
          draft.conversationId,
          draft.questionMessageId,
          draft.content,
          draft.offerContact,
          draft.decideUntil,
          draft.createdAt,
        ],
      );
      if (inserted.length > 0) return { superseded };
    }
    throw new Error('builder: черновик не записан — разговор занят параллельным черновиком');
  }

  async getDraft(ownerId: string, id: string) {
    const rows = await this.db.query<DraftRow>(
      `SELECT ${DRAFT_COLUMNS} FROM bot_reply_drafts WHERE id = $1 AND user_id = $2`,
      [id, ownerId],
    );
    return rows[0] ? toDraft(rows[0]) : null;
  }

  async pendingDraft(solutionId: string, conversationId: string) {
    const rows = await this.db.query<DraftRow>(
      `SELECT ${DRAFT_COLUMNS} FROM bot_reply_drafts
        WHERE conversation_id = $1 AND solution_id = $2 AND status = 'pending'`,
      [conversationId, solutionId],
    );
    return rows[0] ? toDraft(rows[0]) : null;
  }

  async listPendingDrafts(ownerId: string, solutionId: string) {
    const rows = await this.db.query<DraftRow>(
      `SELECT ${DRAFT_COLUMNS} FROM bot_reply_drafts
        WHERE solution_id = $1 AND user_id = $2 AND status = 'pending'
        ORDER BY created_at DESC LIMIT 100`,
      [solutionId, ownerId],
    );
    return rows.map(toDraft);
  }

  async lastDraftAt(solutionId: string, conversationId: string) {
    const rows = await this.db.query<{ at: string | Date | null }>(
      `SELECT max(created_at) AS at FROM bot_reply_drafts
        WHERE conversation_id = $1 AND solution_id = $2`,
      [conversationId, solutionId],
    );
    return rows[0]?.at ? iso(rows[0].at) : null;
  }

  async draftStats(solutionId: string, since: string, visitorPrefix?: string) {
    const rows = await this.db.query<{ total: number | string; sent: number | string }>(
      `SELECT count(*) AS total, count(*) FILTER (WHERE status = 'sent') AS sent
         FROM bot_reply_drafts
        WHERE solution_id = $1 AND created_at >= $2::timestamptz
          AND ($3::text IS NULL OR conversation_id IN (
                SELECT id FROM bot_conversations
                 WHERE solution_id = $1 AND left(visitor_id, length($3::text)) = $3::text))`,
      [solutionId, since, visitorPrefix ?? null],
    );
    return { total: Number(rows[0]?.total ?? 0), sentAsIs: Number(rows[0]?.sent ?? 0) };
  }

  async decideDraft(
    ownerId: string,
    id: string,
    status: 'sent' | 'edited',
    message: BotMessage,
  ): Promise<
    | { ok: true; draft: BotReplyDraft }
    | { ok: false; reason: 'not_found' | 'expired' | 'decided'; draft: BotReplyDraft | null }
  > {
    // Одна команда: черновик решён, ответ в разговоре, счётчик разговора — вместе. Двойное нажатие,
    // кабинет и Telegram, нажатие и срок — побеждает одно.
    const rows = await this.db.query<DraftRow>(
      `WITH decided AS (
         UPDATE bot_reply_drafts
            SET status = $3, decided_at = $4::timestamptz, sent_message_id = $5,
                updated_at = $4::timestamptz
          WHERE id = $1 AND user_id = $2 AND status = 'pending' AND decide_until > $4::timestamptz
          RETURNING ${DRAFT_COLUMNS}
       ), saved AS (
         INSERT INTO bot_messages (${BOT_MESSAGE_COLUMNS})
         SELECT $5, conversation_id, solution_id, user_id, 'assistant', $6, $7::text::jsonb, 0,
                'complete', $4::timestamptz
           FROM decided
         RETURNING conversation_id
       ), counted AS (
         UPDATE bot_conversations c
            SET message_count = c.message_count + 1, updated_at = $4::timestamptz
           FROM saved WHERE c.id = saved.conversation_id
         RETURNING c.id
       )
       SELECT ${DRAFT_COLUMNS} FROM decided, (SELECT count(*) FROM counted) AS done`,
      [
        id,
        ownerId,
        status,
        message.createdAt,
        message.id,
        message.content,
        botMessageData(message),
      ],
    );
    if (rows[0]) return { ok: true, draft: toDraft(rows[0]) };
    const draft = await this.getDraft(ownerId, id);
    if (!draft) return { ok: false, reason: 'not_found', draft: null };
    return {
      ok: false,
      reason: draft.status === 'pending' ? 'expired' : 'decided',
      draft,
    };
  }

  async closeDrafts(
    where: { due: true } | { conversationId: string } | { solutionId: string },
    status: 'expired' | 'cancelled',
    now: string,
    limit = 100,
  ) {
    const [filter, value] =
      'due' in where
        ? ['decide_until <= $1::timestamptz', null]
        : 'conversationId' in where
          ? ['conversation_id = $4', where.conversationId]
          : ['solution_id = $4', where.solutionId];
    const rows = await this.db.query<DraftRow>(
      `UPDATE bot_reply_drafts
          SET status = $2, decided_at = $1::timestamptz, updated_at = $1::timestamptz
        WHERE id IN (
          SELECT id FROM bot_reply_drafts
           WHERE status = 'pending' AND ${filter}
           ORDER BY decide_until LIMIT $3
           FOR UPDATE SKIP LOCKED
        ) AND status = 'pending'
        RETURNING ${DRAFT_COLUMNS}`,
      value === null ? [now, status, limit] : [now, status, limit, value],
    );
    return rows.map(toDraft);
  }

  async setDraftOwnerMessage(id: string, chatId: number, messageId: number) {
    await this.db.query(
      `UPDATE bot_reply_drafts SET owner_chat_id = $2, owner_message_id = $3 WHERE id = $1`,
      [id, chatId, messageId],
    );
  }

  async setDraftEditPrompt(ownerId: string, id: string, promptMessageId: number) {
    const rows = await this.db.query<{ id: string }>(
      `UPDATE bot_reply_drafts SET edit_prompt_message_id = $3
        WHERE id = $1 AND user_id = $2 AND status = 'pending' AND owner_chat_id IS NOT NULL
        RETURNING id`,
      [id, ownerId, promptMessageId],
    );
    return rows.length > 0;
  }

  async draftByEditPrompt(ownerId: string, chatId: number, promptMessageId: number) {
    const rows = await this.db.query<DraftRow>(
      `SELECT ${DRAFT_COLUMNS} FROM bot_reply_drafts
        WHERE owner_chat_id = $1 AND edit_prompt_message_id = $2 AND status = 'pending'
          AND user_id = $3`,
      [chatId, promptMessageId, ownerId],
    );
    return rows[0] ? toDraft(rows[0]) : null;
  }
}
