/**
 * Builder: персональный помощник — черновик из возможности анализа, настройки версиями,
 * тест-кейсы с проверкой моделью-судьёй, включение только после пройденных тестов, чат.
 *
 * Деньги — только через общий AI Gateway (кредиты пользователя, учёт по `runId`):
 * - черновик: один служебный вызов MiMo-V2.6 Pro, цена до запуска, согласие обязательно;
 * - тестовый прогон: ответ помощника (Auto, как в чате) и проверка судьёй на каждый кейс; цена
 *   до запуска, согласие обязательно, с пользователя — не больше потолка каждого вызова;
 * - чат помощника — как обычный чат: Auto выбирает модель, списание по реальной цене.
 * Builder доступен только после входа (решение владельца).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  writeFollowupLine,
  type FollowupLineResult,
  type FollowupTurn,
} from './followup-writer.js';
import { checkPersonal, type PersonalCheckResult } from './personal-check.js';
import { newBotAutomations, templatesFromFlow } from './automations.js';
import { placeholdersLeft, starterDraft, type StarterId } from './starters.js';
import {
  AUTO_CHECKS_PER_DAY,
  AUTO_CHECK_MIN_SERVICE_POOL_LEFT,
  autoCheckEnabled,
  autoModelsFingerprint,
  modelsChanged,
  runCriteria,
  type AutoCheckReason,
} from './auto-check.js';
import type { AIGateway } from '../ai/gateway.js';
import { AUTO_PREMIUM_MODEL_ID } from '../ai/auto-router.js';
import {
  DEFAULT_SYSTEM_PROMPT,
  ECONOMY_SYSTEM_PROMPT,
  modelRegistry,
  type ModelRegistry,
} from '../ai/model-registry.js';
import { callCost, toCreditRange, CONFIRM_ABOVE_CREDITS } from '../discovery/model-policy.js';
import { OWN_SERVICES, isOwnService } from '../discovery/own-services.js';
import { runStructuredTask, type TaskCaller } from '../discovery/run-task.js';
import { realModelName } from '../discovery/service.js';
import type { DiscoveryStore } from '../discovery/store.js';
import { PLATFORM_LIMITS } from '../services/discovery-limits.js';
import { tierById, type TierId } from '../services/tiers.js';
import { checkSolutionLaunch, type SolutionLaunchCheck } from '../billing/active-solutions.js';
import { toCredits } from '../services/entitlement.js';
import { config as appConfig } from '../config.js';
import { isCanaryBot } from '../ops/canary.js';
import { withFacts, type FactSourceOf } from '../knowledge/facts.js';
import type { Language } from '../types.js';
import {
  buildAssistantInstructions,
  DRAFT_PAYLOAD_CHARS,
  draftSystemPrompt,
  draftUserMessage,
  JUDGE_ANSWER_CHARS,
  judgeSystemPrompt,
  judgeUserMessage,
} from './prompt.js';
import {
  draftOutputSchema,
  judgeOutputSchema,
  LIMITS,
  type DraftOutput,
  type JudgeOutput,
} from './schemas.js';
import type { BuilderStore } from './store.js';
import { getTemplate, isTemplateEnabled, KIND_BY_TYPE, TEMPLATES } from './templates.js';
import {
  botDraftSystemPrompt,
  buildBotInstructions,
  parseBotReply,
  slugFromName,
} from './bot-prompt.js';
import type {
  AssistantConfig,
  BotSettings,
  Solution,
  SolutionVersion,
  TestCase,
  TestResult,
  TestRun,
  Verdict,
} from './types.js';
import { isToolConfig, type StudyToolConfig } from './types.js';
import {
  allowanceOver,
  allowanceRefusal,
  runAllowanceTask,
  type AllowanceTicket,
  type BuildAllowance,
} from '../billing/build-allowance.js';

/** HTTP-статус отказа бесплатного лимита (402 — исчерпан, 503 — база недоступна). */
const ALLOWANCE_STATUS: Record<string, number> = {
  build_allowance_exhausted: 402,
  allowance_unavailable: 503,
};

export interface BuilderCaller extends TaskCaller {
  language: Language;
}

export interface BuilderServiceDeps {
  store: BuilderStore;
  discovery: DiscoveryStore;
  gateway: Pick<AIGateway, 'stream'>;
  /**
   * Бесплатный лимит создания и проверки (docs/SUBSCRIPTION_PRICING_DESIGN.md, раздел 4): черновики,
   * прогоны проверки и чат владельца со своим помощником. Нет — лимит в памяти (тесты).
   */
  allowance?: BuildAllowance;
  registry?: ModelRegistry;
  now?: () => Date;
  /**
   * Тариф при запуске ИИ-агента для клиентов (billing/active-solutions.ts): активный тариф и
   * свободное место среди активных решений. Нет зависимости или тарифы выключены — без проверки.
   */
  launchTier?: { enforced: () => boolean; tierOf: (userId: string) => TierId | null };
  /**
   * «Проверка агента» (builder/auto-check.ts): прогон тест-кейсов сам через `delayMs` после
   * последнего изменения. Нет — автопроверки нет (тесты, которые её не проверяют).
   */
  autoCheck?: { delayMs: number };
  /** Факты агента (knowledge/facts.ts): проверка отвечает так же, как клиенту. */
  facts?: FactSourceOf;
  /** Адрес бота-канарейки (ops/canary.ts): у него нет автопроверки. По умолчанию — CANARY_BOT_SLUG. */
  canaryBotSlug?: string;
  /** Решение удалено: снять то, что на нём держится вне базы (шаблоны n8n). Сбой — только в лог. */
  onSolutionDeleted?: (userId: string, solutionId: string) => Promise<void>;
}

export type BuilderError = {
  ok: false;
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
};
type Ok<T> = { ok: true } & T;

/** Модель черновика и судьи: служебные задачи, без подмены модели. */
export const DRAFT_MODEL_ID = 'ketner-pro';
export const JUDGE_MODEL_ID = 'ketner-pro';
/** Потолок ответа помощника в тесте, токенов. */
export const TEST_ANSWER_TOKENS = 1500;
const DRAFT_OUTPUT_TOKENS = 4000;
const JUDGE_OUTPUT_TOKENS = 1200;
/** Сколько последних сообщений чата помощник видит. */
export const CHAT_HISTORY = 20;
/** Потолок расхода бота для клиентов в сутки по умолчанию, кредитов (≈ 300 ответов). */
export const DEFAULT_BOT_DAILY_CAP = 1000;

const text = (language: Language, ru: string, en: string) => (language === 'en' ? en : ru);
const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

function chatPromptChars(): number {
  return Math.max(
    ...[...Object.values(DEFAULT_SYSTEM_PROMPT), ...Object.values(ECONOMY_SYSTEM_PROMPT)].map(
      (value) => value.length,
    ),
  );
}

/** Системный промпт ответа: помощник — правила чата + настройки, бот — только свой промпт. */
export function answerInstructions(config: AssistantConfig, bot: BotSettings | null) {
  return bot
    ? { instructions: buildBotInstructions(config, bot), replaceSystemPrompt: true }
    : { instructions: buildAssistantInstructions(config), replaceSystemPrompt: false };
}

function promptChars(config: AssistantConfig, bot: BotSettings | null): number {
  const { instructions, replaceSystemPrompt } = answerInstructions(config, bot);
  return (replaceSystemPrompt ? 0 : chatPromptChars()) + instructions.length;
}

export function defaultConfig(name: string, language: Language): AssistantConfig {
  return {
    name,
    purpose: '',
    instructions: '',
    tone: 'friendly',
    knowledge: '',
    examples: [],
    restrictions: [],
    language,
  };
}

/** Отпечаток набора кейсов: изменились кейсы — прошлый прогон больше не подтверждает версию. */
export function casesHash(cases: readonly TestCase[]): string {
  return createHash('sha256')
    .update(JSON.stringify(cases.map((item) => [item.id, item.input, item.criteria])))
    .digest('hex')
    .slice(0, 16);
}

/** Итоговый вердикт кейса: вердикт пользователя важнее вердикта судьи. */
export function effectiveVerdict(result: TestResult): Verdict | null {
  return result.manual ?? result.judge?.verdict ?? null;
}

/** Вердикт судьи: «прошёл», только если выполнен каждый критерий кейса. */
export function judgeVerdict(criteria: readonly string[], output: JudgeOutput): Verdict {
  if (output.criteria.length < criteria.length) return 'fail';
  return output.criteria.slice(0, criteria.length).every((item) => item.met) ? 'pass' : 'fail';
}

export type Readiness =
  | { ready: true }
  | {
      ready: false;
      reason: 'placeholders' | 'no_cases' | 'not_tested' | 'outdated' | 'running' | 'failed_cases';
      failed?: number;
      /** Сколько меток `[ЗАПОЛНИТЕ: …]` осталось (причина `placeholders`). */
      placeholders?: number;
    };

/**
 * Можно ли включить текущую версию: в настройках не осталось меток заготовки `[ЗАПОЛНИТЕ: …]`
 * (builder/starters.ts), все кейсы прошли на ней, кейсы с тех пор не менялись.
 */
export function readiness(
  solution: Solution,
  cases: readonly TestCase[],
  run: TestRun | null,
  config?: AssistantConfig,
): Readiness {
  const left = config ? placeholdersLeft(config, solution.bot) : 0;
  if (left > 0) return { ready: false, reason: 'placeholders', placeholders: left };
  if (cases.length === 0) return { ready: false, reason: 'no_cases' };
  if (!run) return { ready: false, reason: 'not_tested' };
  if (run.status === 'running') return { ready: false, reason: 'running' };
  if (run.versionNumber !== solution.currentVersion || run.casesHash !== casesHash(cases))
    return { ready: false, reason: 'outdated' };
  const failed = run.results.filter((result) => effectiveVerdict(result) !== 'pass').length;
  return failed > 0 ? { ready: false, reason: 'failed_cases', failed } : { ready: true };
}

function sameConfig(a: AssistantConfig, b: AssistantConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class BuilderService {
  private readonly registry: ModelRegistry;
  private readonly now: () => Date;
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly drafting = new Map<string, Promise<unknown>>();
  /** Отложенные автопроверки (builder/auto-check.ts): id решения → таймер и причины. */
  private readonly autoChecks = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; caller: BuilderCaller; reasons: Set<AutoCheckReason> }
  >();
  /** Автопрогоны за сутки: `<id решения>:<день UTC>` → сколько запущено. */
  private readonly autoCheckCounts = new Map<string, number>();

  /** Бесплатный лимит: им же платит чат владельца со своим помощником (routes/solutions.ts). */
  readonly allowance: BuildAllowance;

  constructor(private readonly deps: BuilderServiceDeps) {
    this.allowance = deps.allowance ?? allowanceOver(() => ({}));
    this.registry = deps.registry ?? modelRegistry;
    this.now = deps.now ?? (() => new Date());
  }

  /** Все фоновые прогоны завершились (тесты, остановка). */
  async whenIdle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
  }

  // ─── Цены ──────────────────────────────────────────────────────────────────

  draftQuote(language: Language) {
    return draftQuote(language, this.registry);
  }

  /** Помощников у пользователя не больше лимита (services/discovery-limits.ts). */
  private async overLimit(caller: BuilderCaller): Promise<BuilderError | null> {
    const count = (await this.deps.store.listSolutions(caller.userId)).length;
    if (count < PLATFORM_LIMITS.assistants.perUser) return null;
    return {
      ok: false,
      status: 409,
      code: 'assistants_limit',
      message: text(
        caller.language,
        `Помощников может быть не больше ${PLATFORM_LIMITS.assistants.perUser}. Удалите ненужного, чтобы создать нового.`,
        `You can have at most ${PLATFORM_LIMITS.assistants.perUser} assistants. Delete one to create a new one.`,
      ),
    };
  }

  /** Потолок одного кейса: ответ помощника (худший случай Auto) и проверка судьёй. */
  private caseCaps(
    config: AssistantConfig,
    item: Pick<TestCase, 'input' | 'criteria'>,
    bot: BotSettings | null,
  ) {
    const system = promptChars(config, bot);
    const answer = callCost(
      AUTO_PREMIUM_MODEL_ID,
      {
        systemChars: system,
        payloadChars: item.input.length,
        maxOutputTokens: TEST_ANSWER_TOKENS,
        attempts: 1,
      },
      {
        inputTokens: Math.ceil((system + item.input.length) / 3),
        outputTokens: 600,
      },
      this.registry,
    );
    // Типичный ответ — рабочая модель Auto, а не премиум.
    const typicalAnswer = callCost(
      DRAFT_MODEL_ID,
      { systemChars: 0, payloadChars: 0, maxOutputTokens: TEST_ANSWER_TOKENS, attempts: 1 },
      {
        inputTokens: Math.ceil((system + item.input.length) / 3),
        outputTokens: 600,
      },
      this.registry,
    ).typicalUsd;
    const judge = callCost(
      JUDGE_MODEL_ID,
      {
        systemChars: judgeSystemPrompt(config.language).length,
        payloadChars: item.input.length + item.criteria.join(' ').length + JUDGE_ANSWER_CHARS,
        maxOutputTokens: JUDGE_OUTPUT_TOKENS,
        attempts: 2,
      },
      { inputTokens: 1_500, outputTokens: 400 },
      this.registry,
    );
    return {
      answerCapUsd: answer.capUsd,
      judgeCapUsd: judge.capUsd,
      typicalUsd: typicalAnswer + judge.typicalUsd,
    };
  }

  testQuote(config: AssistantConfig, cases: readonly TestCase[], bot: BotSettings | null = null) {
    let capUsd = 0;
    let typicalUsd = 0;
    for (const item of cases) {
      const caps = this.caseCaps(
        config,
        { input: item.input, criteria: runCriteria(item.criteria, config, bot) },
        bot,
      );
      capUsd += caps.answerCapUsd + caps.judgeCapUsd;
      typicalUsd += caps.typicalUsd;
    }
    return {
      cases: cases.length,
      judgeModel: realModelName(JUDGE_MODEL_ID, this.registry),
      capUsd: round6(capUsd),
      ...toCreditRange(typicalUsd, capUsd),
    };
  }

  private confirmation(
    language: Language,
    what: { ru: string; en: string },
    quote: { typicalCredits: number; maxCredits: number },
    extra: Record<string, unknown> = {},
  ): BuilderError {
    return {
      ok: false,
      status: 409,
      code: 'confirmation_required',
      message: text(
        language,
        `${what.ru}: ≈ ${quote.typicalCredits}, не больше ${quote.maxCredits} кредитов. Подтвердите запуск.`,
        `${what.en}: ≈ ${quote.typicalCredits}, at most ${quote.maxCredits} credits. Confirm to start.`,
      ),
      details: { typicalCredits: quote.typicalCredits, maxCredits: quote.maxCredits, ...extra },
    };
  }

  // ─── Создание ──────────────────────────────────────────────────────────────

  async createBlank(
    caller: BuilderCaller,
    name: string,
  ): Promise<Ok<{ solution: Solution }> | BuilderError> {
    const limit = await this.overLimit(caller);
    if (limit) return limit;
    const id = randomUUID();
    const iso = this.now().toISOString();
    const template = TEMPLATES.personal_assistant;
    const solution: Solution = {
      id,
      ownerId: caller.userId,
      type: template.storageType,
      template: template.id,
      bot: null,
      status: 'draft',
      name,
      currentVersion: 1,
      activeVersion: null,
      source: null,
      createdAt: iso,
      updatedAt: iso,
      version: 1,
    };
    await this.deps.store.createSolution(
      solution,
      { solutionId: id, number: 1, config: defaultConfig(name, caller.language), createdAt: iso },
      [],
    );
    return { ok: true, solution };
  }

  /**
   * Инструмент из шаблона (галерея или рекомендация анализа): вид `tool`, id шаблона, настройки по
   * умолчанию. Создаётся включённым — его операции идут с ценой до запуска, тест-кейсы помощника ему
   * не нужны. Шаблон не инструмент, не реализован или не включён — отказ.
   */
  async createTool(
    caller: BuilderCaller,
    templateId: string,
    options: { name?: string; subject?: string; source?: Solution['source'] } = {},
  ): Promise<Ok<{ solution: Solution; created: boolean }> | BuilderError> {
    const template = getTemplate(templateId);
    if (!template || template.kind !== 'tool' || !isTemplateEnabled(template.id)) {
      return {
        ok: false,
        status: 409,
        code: 'template_unavailable',
        message: text(
          caller.language,
          'Этот инструмент пока недоступен.',
          'This tool is not available yet.',
        ),
      };
    }
    const limit = await this.overLimit(caller);
    if (limit) return limit;
    const id = randomUUID();
    const iso = this.now().toISOString();
    const clip = (value: string | undefined, max: number) => (value ?? '').trim().slice(0, max);
    const solution: Solution = {
      id,
      ownerId: caller.userId,
      type: template.storageType,
      template: template.id,
      bot: null,
      status: 'active',
      name: clip(options.name, LIMITS.name) || template.label[caller.language],
      currentVersion: 1,
      activeVersion: 1,
      source: options.source ?? null,
      createdAt: iso,
      updatedAt: iso,
      version: 1,
    };
    const config: StudyToolConfig = {
      tool: 'study_assistant',
      language: caller.language,
      subject: clip(options.subject, PLATFORM_LIMITS.tools.subjectChars),
    };
    await this.deps.store.createSolution(
      solution,
      { solutionId: id, number: 1, config, createdAt: iso },
      [],
    );
    return { ok: true, solution, created: true };
  }

  /**
   * Агент для клиентов из заготовки ниши (builder/starters.ts): без модели и бесплатно. Данные
   * бизнеса — метки `[ЗАПОЛНИТЕ: …]`; пока они есть, включить агента нельзя (`readiness`). Запись
   * (агент-работник) — с умолчаниями ниши, но выключена: её включает владелец.
   */
  async createFromStarter(
    caller: BuilderCaller,
    input: { starter: StarterId; name?: string; timeZone?: string },
  ): Promise<Ok<{ solution: Solution }> | BuilderError> {
    const limit = await this.overLimit(caller);
    if (limit) return limit;
    const id = randomUUID();
    const iso = this.now().toISOString();
    const draft = starterDraft(input.starter, caller.language, {
      ...(input.name ? { name: input.name } : {}),
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
    });
    const template = TEMPLATES.customer_bot;
    const bot: BotSettings = {
      slug: await this.freeSlug(draft.config.name),
      greeting: draft.greeting,
      quickReplies: draft.quickReplies,
      dailyCapCredits: DEFAULT_BOT_DAILY_CAP,
      corrections: [],
      automations: newBotAutomations([]),
      ...(draft.worker ? { worker: draft.worker } : {}),
      starter: input.starter,
    };
    const solution: Solution = {
      id,
      ownerId: caller.userId,
      type: template.storageType,
      template: template.id,
      bot,
      status: 'draft',
      name: draft.config.name,
      currentVersion: 1,
      activeVersion: null,
      source: null,
      createdAt: iso,
      updatedAt: iso,
      version: 1,
    };
    const cases: TestCase[] = draft.cases.map((item, position) => ({
      id: randomUUID(),
      solutionId: id,
      position,
      input: item.input,
      criteria: item.criteria,
      createdAt: iso,
      updatedAt: iso,
    }));
    await this.deps.store.createSolution(
      solution,
      { solutionId: id, number: 1, config: draft.config, createdAt: iso },
      cases,
    );
    return { ok: true, solution };
  }

  /**
   * Черновик помощника из возможности анализа: модель предлагает настройки и тест-кейсы.
   * Из одной возможности — один помощник: повторный запрос возвращает уже созданного.
   */
  async createFromOpportunity(
    caller: BuilderCaller,
    input: { analysisId: string; opportunityId: string; confirm?: boolean },
  ): Promise<Ok<{ solution: Solution; created: boolean }> | BuilderError> {
    const language = caller.language;
    const analysis = await this.deps.discovery.get(caller.userId, input.analysisId);
    const opportunity = analysis
      ? (await this.deps.discovery.opportunities(caller.userId, input.analysisId)).find(
          (item) => item.id === input.opportunityId,
        )
      : undefined;
    if (!analysis || !opportunity) {
      return {
        ok: false,
        status: 404,
        code: 'opportunity_not_found',
        message: text(language, 'Возможность не найдена.', 'Opportunity not found.'),
      };
    }
    if (opportunity.feasibilityStatus === 'not_supported') {
      return {
        ok: false,
        status: 409,
        code: 'opportunity_not_supported',
        message: text(
          language,
          'Ketner пока не умеет этого, поэтому решение здесь не создаётся.',
          'Ketner cannot do this yet, so no solution is created here.',
        ),
      };
    }
    // Раздел Ketner (CRM, деньги, документы…) уже готов: его открывают, а не создают.
    if (isOwnService(opportunity.recipe)) {
      const { name, path } = OWN_SERVICES[opportunity.recipe];
      return {
        ok: false,
        status: 409,
        code: 'own_section',
        message: text(
          language,
          `Это раздел Ketner «${name.ru}»: создавать ничего не нужно, откройте ${path}.`,
          `This is the Ketner “${name.en}” section: there is nothing to create, open ${path}.`,
        ),
      };
    }
    const existing = (await this.deps.store.listSolutions(caller.userId)).find(
      (item) => item.source?.opportunityId === opportunity.id,
    );
    if (existing) return { ok: true, solution: existing, created: false };
    const limit = await this.overLimit(caller);
    if (limit) return limit;

    // Рецепт-инструмент (учебный помощник): создаётся из шаблона сразу и бесплатно — черновик
    // моделью ему не нужен. Выключенный шаблон — отказ, а не помощник в чате вместо него.
    const template = opportunity.recipe ? getTemplate(opportunity.recipe) : null;
    if (template && template.kind !== 'assistant') {
      return this.createTool(caller, template.id, {
        name: opportunity.title,
        subject: analysis.context?.domain ?? '',
        source: {
          analysisId: analysis.id,
          opportunityId: opportunity.id,
          title: opportunity.title,
        },
      });
    }

    const quote = this.draftQuote(language);
    if (!input.confirm) {
      return this.confirmation(
        language,
        { ru: 'Черновик помощника', en: 'Assistant draft' },
        quote,
        { model: quote.model },
      );
    }
    // Двойной клик: второй запрос ждёт первый и получает того же помощника.
    const key = `${caller.userId}:${opportunity.id}`;
    const inFlight = this.drafting.get(key);
    if (inFlight) {
      await inFlight.catch(() => undefined);
      return this.createFromOpportunity(caller, { ...input, confirm: false });
    }
    const job = this.writeDraft(caller, analysis, opportunity, quote.capUsd);
    this.drafting.set(key, job);
    try {
      return await job;
    } finally {
      this.drafting.delete(key);
    }
  }

  private async writeDraft(
    caller: BuilderCaller,
    analysis: NonNullable<Awaited<ReturnType<DiscoveryStore['get']>>>,
    opportunity: Awaited<ReturnType<DiscoveryStore['opportunities']>>[number],
    capUsd: number,
  ): Promise<Ok<{ solution: Solution; created: boolean }> | BuilderError> {
    const language = caller.language;
    const id = randomUUID();
    // Рецепт «бот для клиентов» (этап B): другой черновик и тип решения.
    const isBot = opportunity.recipe === 'customer_bot';
    const site =
      analysis.source && analysis.source.ok
        ? {
            url: analysis.source.url,
            title: analysis.source.title,
            description: analysis.source.description,
            text: analysis.source.text,
          }
        : null;
    const answers = analysis.questions
      .map((question) => {
        const answer = analysis.answers[question.id];
        return answer && 'value' in answer
          ? { question: question.text, answer: answer.value }
          : null;
      })
      .filter(Boolean);
    // Черновик платит бесплатный лимит: резерв потолка, вызов, расчёт по факту.
    const result = await runAllowanceTask<DraftOutput>(this.allowance, {
      gateway: this.deps.gateway,
      caller,
      taskId: `${id}:draft:1`,
      conversationId: `builder:${id}`,
      billing: 'user',
      kind: 'review',
      policy: {
        modelId: DRAFT_MODEL_ID,
        maxOutputTokens: DRAFT_OUTPUT_TOKENS,
        reasoningEffort: 'low',
        capUsd,
        typicalUsd: 0,
      },
      language,
      systemPrompt: isBot ? botDraftSystemPrompt(language) : draftSystemPrompt(language),
      userMessage: draftUserMessage({
        ...(isBot && site ? { website: site } : {}),
        situation: analysis.context
          ? { domain: analysis.context.domain, summary: analysis.context.summary }
          : null,
        answers,
        opportunity: {
          title: opportunity.title,
          problem: opportunity.problem,
          solution: opportunity.solution,
          whatItTakes: [
            ...opportunity.feasibility.blockers,
            ...opportunity.feasibility.available,
          ].map((item) => ({ need: item.label, status: item.status })),
          dataNeeded: opportunity.dataNeeded,
          risks: opportunity.risks,
          limitations: opportunity.limitations,
          successCriteria: opportunity.successCriteria,
        },
        language,
      }),
      schema: draftOutputSchema,
      templateOutput: draftTemplate(opportunity.title, language, isBot),
    });
    if (!result.ok) {
      return {
        ok: false,
        status: ALLOWANCE_STATUS[result.code] ?? 502,
        code: result.code,
        message: result.message,
        details: { chargedCredits: toCredits(result.creditsUsd) },
      };
    }
    const draft = result.data;
    const iso = this.now().toISOString();
    const config: AssistantConfig = {
      name: draft.name,
      purpose: draft.purpose,
      instructions: draft.instructions,
      tone: draft.tone,
      knowledge: draft.knowledge,
      examples: draft.examples,
      restrictions: draft.restrictions,
      ...(isBot && (draft.handoff.length > 0 || draft.criticalErrors.length > 0)
        ? { boundaries: { handoff: draft.handoff, critical: draft.criticalErrors } }
        : {}),
      language,
    };
    const fromAnalysis = templatesFromFlow(opportunity.flow);
    const bot: BotSettings | null = isBot
      ? {
          slug: await this.freeSlug(draft.name),
          greeting:
            draft.greeting ||
            text(
              language,
              `Здравствуйте! Я бот «${draft.name}». Чем помочь?`,
              `Hello! I am the "${draft.name}" bot. How can I help?`,
            ),
          quickReplies: draft.quickReplies,
          dailyCapCredits: DEFAULT_BOT_DAILY_CAP,
          corrections: [],
          // Каталог автоматизаций: у новых ботов заявка → таблица и заявка → менеджер (письмо и
          // Telegram) включены; шаблоны из «Как будет работать» анализа — тоже (если доступны).
          automations: newBotAutomations(fromAnalysis),
          ...(fromAnalysis.length > 0 ? { automationsFromAnalysis: fromAnalysis } : {}),
        }
      : null;
    const template = isBot ? TEMPLATES.customer_bot : TEMPLATES.personal_assistant;
    const solution: Solution = {
      id,
      ownerId: caller.userId,
      type: template.storageType,
      template: template.id,
      bot,
      status: 'draft',
      name: draft.name,
      currentVersion: 1,
      activeVersion: null,
      source: { analysisId: analysis.id, opportunityId: opportunity.id, title: opportunity.title },
      createdAt: iso,
      updatedAt: iso,
      version: 1,
    };
    const cases: TestCase[] = draft.testCases.map((item, position) => ({
      id: randomUUID(),
      solutionId: id,
      position,
      input: item.input,
      criteria: item.criteria,
      createdAt: iso,
      updatedAt: iso,
    }));
    await this.deps.store.createSolution(
      solution,
      { solutionId: id, number: 1, config, createdAt: iso },
      cases,
    );
    return { ok: true, solution, created: true };
  }

  /** Свободный адрес страницы бота: из имени, при занятости — с коротким суффиксом. */
  async freeSlug(name: string): Promise<string> {
    const base = slugFromName(name);
    if (!(await this.deps.store.slugTaken(base))) return base;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = `${base.slice(0, 33)}-${randomUUID().slice(0, 6)}`;
      if (!(await this.deps.store.slugTaken(candidate))) return candidate;
    }
    return `bot-${randomUUID().slice(0, 12)}`;
  }

  // ─── Чтение и настройки ────────────────────────────────────────────────────

  list(ownerId: string): Promise<Solution[]> {
    return this.deps.store.listSolutions(ownerId);
  }

  async get(ownerId: string, id: string) {
    const solution = await this.deps.store.getSolution(ownerId, id);
    if (!solution) return null;
    const [current, cases, run, versions] = await Promise.all([
      this.deps.store.getVersion(ownerId, id, solution.currentVersion),
      this.deps.store.listCases(ownerId, id),
      this.deps.store.latestRun(ownerId, id),
      this.deps.store.listVersions(ownerId, id),
    ]);
    if (!current) return null;
    const versionList = versions.map((item) => ({
      number: item.number,
      createdAt: item.createdAt,
    }));
    const kind = KIND_BY_TYPE[solution.type];
    if (kind === 'assistant' && !isToolConfig(current.config)) {
      return {
        kind,
        solution,
        config: current.config,
        cases,
        run,
        versions: versionList,
        readiness: readiness(solution, cases, run, current.config),
      };
    }
    if (kind !== 'assistant' && isToolConfig(current.config)) {
      return { kind, solution, config: current.config, versions: versionList };
    }
    // Вид решения и его настройки не совпадают — запись повреждена; не показываем её как другую.
    return null;
  }

  getVersion(ownerId: string, id: string, number: number): Promise<SolutionVersion | null> {
    return this.deps.store.getVersion(ownerId, id, number);
  }

  /** Сохранить настройки: изменились — новая версия; включённый помощник работает на прежней. */
  async updateConfig(
    caller: BuilderCaller,
    id: string,
    config: AssistantConfig,
  ): Promise<Ok<{ solution: Solution; changed: boolean }> | BuilderError> {
    const solution = await this.deps.store.getSolution(caller.userId, id);
    if (!solution) return notFound(id);
    if (KIND_BY_TYPE[solution.type] !== 'assistant') return wrongKind(caller.language);
    const current = await this.deps.store.getVersion(caller.userId, id, solution.currentVersion);
    if (current && !isToolConfig(current.config) && sameConfig(current.config, config))
      return { ok: true, solution, changed: false };
    const number = solution.currentVersion + 1;
    const iso = this.now().toISOString();
    const added = await this.deps.store.addVersion(caller.userId, {
      solutionId: id,
      number,
      config,
      createdAt: iso,
    });
    if (!added) return conflict(caller.language);
    const updated = await this.deps.store.updateSolution(
      { ...solution, name: config.name, currentVersion: number, updatedAt: iso },
      solution.version,
    );
    if (!updated) return conflict(caller.language);
    if (updated.type === 'customer_bot') this.scheduleAutoCheck(caller, id, ['config']);
    return { ok: true, solution: updated, changed: true };
  }

  /** Вернуть настройки прошлой версии: создаётся новая версия с ними (история не теряется). */
  async restoreVersion(
    caller: BuilderCaller,
    id: string,
    number: number,
  ): Promise<Ok<{ solution: Solution; changed: boolean }> | BuilderError> {
    const version = await this.deps.store.getVersion(caller.userId, id, number);
    if (!version) return notFound(id);
    if (isToolConfig(version.config)) return wrongKind(caller.language);
    return this.updateConfig(caller, id, version.config);
  }

  async saveCase(
    caller: BuilderCaller,
    id: string,
    input: { caseId?: string; input: string; criteria: string[] },
  ): Promise<Ok<{ item: TestCase }> | BuilderError> {
    const solution = await this.deps.store.getSolution(caller.userId, id);
    if (!solution) return notFound(id);
    if (KIND_BY_TYPE[solution.type] !== 'assistant') return wrongKind(caller.language);
    const cases = await this.deps.store.listCases(caller.userId, id);
    const existing = input.caseId ? cases.find((item) => item.id === input.caseId) : undefined;
    if (input.caseId && !existing) return notFound(input.caseId);
    if (!existing && cases.length >= LIMITS.cases) {
      return {
        ok: false,
        status: 409,
        code: 'cases_limit',
        message: text(
          caller.language,
          `Не больше ${LIMITS.cases} тест-кейсов.`,
          `At most ${LIMITS.cases} test cases.`,
        ),
      };
    }
    const iso = this.now().toISOString();
    const item: TestCase = existing
      ? { ...existing, input: input.input, criteria: input.criteria, updatedAt: iso }
      : {
          id: randomUUID(),
          solutionId: id,
          position: (cases.at(-1)?.position ?? -1) + 1,
          input: input.input,
          criteria: input.criteria,
          createdAt: iso,
          updatedAt: iso,
        };
    if (!(await this.deps.store.saveCase(caller.userId, item))) return notFound(id);
    return { ok: true, item };
  }

  async deleteCase(caller: BuilderCaller, id: string, caseId: string): Promise<boolean> {
    return this.deps.store.deleteCase(caller.userId, id, caseId);
  }

  // ─── Тесты ─────────────────────────────────────────────────────────────────

  async runTests(
    caller: BuilderCaller,
    id: string,
    confirm?: boolean,
  ): Promise<Ok<{ run: TestRun }> | BuilderError> {
    const view = await this.get(caller.userId, id);
    if (!view) return notFound(id);
    if (view.kind !== 'assistant') return wrongKind(caller.language);
    const language = caller.language;
    if (view.cases.length === 0) {
      return {
        ok: false,
        status: 409,
        code: 'no_cases',
        message: text(language, 'Добавьте хотя бы один тест-кейс.', 'Add at least one test case.'),
      };
    }
    if (view.run?.status === 'running') {
      return {
        ok: false,
        status: 409,
        code: 'run_in_progress',
        message: text(language, 'Тесты уже идут.', 'Tests are already running.'),
      };
    }
    const facts = (await this.deps.facts?.(caller.userId, id)) ?? [];
    const config = withFacts(view.config, facts);
    const quote = this.testQuote(config, view.cases, view.solution.bot);
    if (!confirm)
      return this.confirmation(language, { ru: 'Прогон тестов', en: 'Test run' }, quote, {
        cases: quote.cases,
        judgeModel: quote.judgeModel,
      });
    // Прогон платит бесплатный лимит, резерв — по вопросу (executeRun). Первый — до старта: исчерпанный
    // лимит виден сразу, а не прогоном из одних ошибок.
    const first = view.cases[0]!;
    const firstCaps = this.caseCaps(
      config,
      { input: first.input, criteria: runCriteria(first.criteria, config, view.solution.bot) },
      view.solution.bot,
    );
    const reservation = await this.allowance.reserve(
      caller.userId,
      firstCaps.answerCapUsd + firstCaps.judgeCapUsd,
    );
    if (!reservation.ok) {
      const refusal = allowanceRefusal(language, reservation);
      return {
        ok: false,
        status: refusal.status,
        code: refusal.code,
        message: refusal.message,
        ...(refusal.details ? { details: refusal.details } : {}),
      };
    }
    const ticket = reservation.ticket;

    const run: TestRun = {
      id: randomUUID(),
      solutionId: id,
      ownerId: caller.userId,
      versionNumber: view.solution.currentVersion,
      casesHash: casesHash(view.cases),
      status: 'running',
      results: view.cases.map((item) => ({
        caseId: item.id,
        input: item.input,
        // Критические ошибки из «Границ» — обязательный критерий каждого вопроса (auto-check.ts).
        criteria: runCriteria(item.criteria, config, view.solution.bot),
        status: 'pending',
        answer: '',
        model: null,
        judge: null,
        manual: null,
        error: null,
        costUsd: 0,
        creditsUsd: 0,
      })),
      createdAt: this.now().toISOString(),
      finishedAt: null,
      version: 1,
    };
    if (!(await this.deps.store.createRun(run))) {
      await this.allowance.settle(ticket, 0);
      return notFound(id);
    }
    const job = this.executeRun(caller, run, config, view.cases, view.solution.bot, ticket)
      .catch((error: unknown) => console.error(`[builder] прогон ${run.id} упал`, error))
      .finally(() => this.running.delete(run.id));
    this.running.set(run.id, job);
    return { ok: true, run };
  }

  /**
   * Вопросы по очереди: ответ и судья. Бесплатный лимит резервируется на каждый вопрос (его потолок),
   * а не на весь прогон: 20 вопросов помещаются и в суточный лимит без тарифа. Лимит кончился посреди
   * прогона — оставшиеся вопросы отмечаются ошибкой лимита, модель для них не вызывается.
   */
  private async executeRun(
    caller: BuilderCaller,
    run: TestRun,
    config: AssistantConfig,
    cases: readonly TestCase[],
    bot: BotSettings | null,
    first: AllowanceTicket,
  ): Promise<void> {
    const prompt = answerInstructions(config, bot);
    let reserved: AllowanceTicket | null = first;
    try {
      for (const [index, item] of cases.entries()) {
        const criteria = run.results.find((result) => result.caseId === item.id)?.criteria ?? [
          ...item.criteria,
        ];
        const caps = this.caseCaps(config, { input: item.input, criteria }, bot);
        let ticket = reserved;
        reserved = null;
        if (!ticket) {
          const reservation = await this.allowance.reserve(
            caller.userId,
            caps.answerCapUsd + caps.judgeCapUsd,
          );
          if (!reservation.ok) {
            const refusal = allowanceRefusal(caller.language, reservation);
            for (const rest of cases.slice(index)) {
              await this.updateResult(caller.userId, run.id, rest.id, {
                status: 'failed',
                error: { code: refusal.code, message: refusal.message },
              });
            }
            break;
          }
          ticket = reservation.ticket;
        }
        // Фактическая стоимость вопроса; до расчёта резерв остаётся по потолку.
        let spentUsd = ticket.capUsd;
        try {
          spentUsd = await this.executeCase(caller, run, config, bot, item, criteria, caps, prompt);
        } finally {
          await this.allowance.settle(ticket, spentUsd);
        }
      }
    } finally {
      // Первый резерв не понадобился (прогон упал до первого вопроса) — вернуть его целиком.
      if (reserved) await this.allowance.settle(reserved, 0);
    }
    await this.mutateRun(caller.userId, run.id, (current) => ({
      ...current,
      status: 'done',
      finishedAt: this.now().toISOString(),
    }));
    if (bot) await this.recordCheckedModels(caller.userId, run.solutionId);
  }

  /** Один вопрос: ответ агента и проверка судьёй. Возвращает фактическую стоимость вызовов, $. */
  private async executeCase(
    caller: BuilderCaller,
    run: TestRun,
    config: AssistantConfig,
    bot: BotSettings | null,
    item: TestCase,
    criteria: string[],
    caps: { answerCapUsd: number; judgeCapUsd: number },
    prompt: { instructions: string; replaceSystemPrompt: boolean },
  ): Promise<number> {
    const { instructions, replaceSystemPrompt } = prompt;
    await this.updateResult(caller.userId, run.id, item.id, { status: 'running' });
    const answer = await this.answer(
      caller,
      run.id,
      `builder:test:${run.id}`,
      instructions,
      [{ role: 'user', content: item.input }],
      {
        maxOutputTokens: TEST_ANSWER_TOKENS,
        maxChargeUsd: caps.answerCapUsd,
        solutionId: run.solutionId,
        replaceSystemPrompt,
        funding: 'allowance',
      },
    );
    // Бот: метка заявки — не текст ответа; судья видит, что клиенту предложена форма.
    if (bot) {
      const parsed = parseBotReply(answer.text);
      answer.text = parsed.offerContact
        ? `${parsed.text}\n\n${config.language === 'en' ? '[The bot showed the customer the "Leave your contact" form]' : '[Бот показал клиенту форму «Оставьте контакт»]'}`
        : parsed.text;
    }
    if (answer.error) {
      await this.updateResult(caller.userId, run.id, item.id, {
        status: 'failed',
        answer: answer.text,
        error: answer.error,
        costUsd: answer.costUsd,
        creditsUsd: answer.creditsUsd,
        ...(answer.model ? { model: answer.model } : {}),
      });
      return answer.costUsd;
    }
    const judged = await runStructuredTask<JudgeOutput>({
      gateway: this.deps.gateway,
      caller,
      taskId: `${run.id}:judge:${item.id}`,
      conversationId: `builder:test:${run.id}`,
      billing: 'user',
      funding: 'allowance',
      kind: 'review',
      policy: {
        modelId: JUDGE_MODEL_ID,
        maxOutputTokens: JUDGE_OUTPUT_TOKENS,
        reasoningEffort: 'low',
        capUsd: caps.judgeCapUsd,
        typicalUsd: 0,
      },
      language: config.language,
      systemPrompt: judgeSystemPrompt(config.language),
      userMessage: judgeUserMessage(item.input, criteria, answer.text),
      schema: judgeOutputSchema,
      templateOutput: JSON.stringify({
        criteria: criteria.map((criterion) => ({
          criterion,
          met: true,
          note:
            config.language === 'en' ? 'Demo check without a model.' : 'Демо-проверка без модели.',
        })),
        notes:
          config.language === 'en' ? 'Demo check without a model.' : 'Демо-проверка без модели.',
      }),
    });
    await this.updateResult(caller.userId, run.id, item.id, {
      status: judged.ok ? 'done' : 'failed',
      answer: answer.text,
      model: answer.model,
      judge: judged.ok
        ? {
            verdict: judgeVerdict(criteria, judged.data),
            notes: judged.data.notes,
            criteria: criteria.map((criterion, index) => ({
              criterion,
              met: judged.data.criteria[index]?.met ?? false,
              note: judged.data.criteria[index]?.note ?? '',
            })),
          }
        : null,
      error: judged.ok ? null : { code: judged.code, message: judged.message },
      costUsd: round6(answer.costUsd + judged.costUsd),
      creditsUsd: round6(answer.creditsUsd + judged.creditsUsd),
    });
    return round6(answer.costUsd + judged.costUsd);
  }

  // ─── Автопроверка агента ───────────────────────────────────────────────────

  /**
   * Запланировать прогон тест-кейсов агента (builder/auto-check.ts). Повторный вызов до срока
   * переносит срок: серия правок подряд — один прогон. Без `deps.autoCheck` ничего не делает.
   */
  scheduleAutoCheck(caller: BuilderCaller, id: string, reasons: AutoCheckReason[]): boolean {
    const delayMs = this.deps.autoCheck?.delayMs;
    if (delayMs === undefined) return false;
    const pending = this.autoChecks.get(id);
    // Смена моделей замечается на каждом ответе посетителю: срок не переносится, иначе живой
    // разговор откладывал бы проверку бесконечно. Правки владельца — переносят (серия — один прогон).
    if (pending && reasons.every((reason) => reason === 'models')) {
      for (const reason of reasons) pending.reasons.add(reason);
      return true;
    }
    if (pending) clearTimeout(pending.timer);
    const all = new Set([...(pending?.reasons ?? []), ...reasons]);
    const timer = setTimeout(() => void this.fireAutoCheck(id), delayMs);
    timer.unref?.();
    this.autoChecks.set(id, { timer, caller, reasons: all });
    return true;
  }

  /**
   * Автопроверка агента включена: выбор владельца или умолчание по его тарифу (auto-check.ts). У
   * бота-канарейки (ops/canary.ts) — никогда: его ответы проверяет сама канарейка.
   */
  autoCheckOn(ownerId: string, bot: BotSettings | null): boolean {
    if (isCanaryBot(bot, this.deps.canaryBotSlug ?? appConfig.canaryBotSlug)) return false;
    return autoCheckEnabled(bot, this.allowance.tierOf(ownerId) !== null);
  }

  /** Отпечаток моделей Auto сейчас: бот сверяет его с отпечатком последнего прогона. */
  autoModels(): string {
    return autoModelsFingerprint(this.registry);
  }

  /** Выполнить отложенные автопроверки сейчас, не дожидаясь срока (тесты). */
  async flushAutoChecks(): Promise<void> {
    for (const [id, pending] of [...this.autoChecks]) {
      clearTimeout(pending.timer);
      await this.fireAutoCheck(id);
    }
  }

  private async fireAutoCheck(id: string): Promise<void> {
    const pending = this.autoChecks.get(id);
    if (!pending) return;
    this.autoChecks.delete(id);
    const key = `auto-check:${id}`;
    const job = this.startAutoCheck(pending.caller, id, pending.reasons)
      .then((outcome) => {
        if (outcome !== 'started' && outcome !== 'deferred')
          console.log(`[builder] автопроверка ${id}: ${outcome}`);
      })
      .catch((error: unknown) => console.error(`[builder] автопроверка ${id} упала`, error))
      .finally(() => this.running.delete(key));
    this.running.set(key, job);
    await job;
  }

  private async startAutoCheck(
    caller: BuilderCaller,
    id: string,
    reasons: Set<AutoCheckReason>,
  ): Promise<
    | 'started'
    | 'deferred'
    | 'off'
    | 'no_cases'
    | 'up_to_date'
    | 'daily_limit'
    | 'service_pool_low'
    | 'refused'
  > {
    const view = await this.get(caller.userId, id);
    if (!view || view.kind !== 'assistant' || !this.autoCheckOn(caller.userId, view.solution.bot))
      return 'off';
    if (view.cases.length === 0) return 'no_cases';
    if (view.run?.status === 'running') {
      // Идёт прогон (ручной или прошлый авто): проверить ещё раз после него.
      this.scheduleAutoCheck(caller, id, [...reasons]);
      return 'deferred';
    }
    // Каждая причина уже закрыта: прогон на этой версии и кейсах, модели — те же, что при прогоне.
    // Исправления не версионируются — по ним проверяется всегда.
    const run = view.run;
    const satisfied = (reason: AutoCheckReason) =>
      reason === 'config'
        ? run !== null &&
          run.versionNumber === view.solution.currentVersion &&
          run.casesHash === casesHash(view.cases)
        : reason === 'models'
          ? !modelsChanged(view.solution.bot, autoModelsFingerprint(this.registry))
          : false;
    if ([...reasons].every(satisfied)) return 'up_to_date';
    const day = this.now().toISOString().slice(0, 10);
    const countKey = `${id}:${day}`;
    const count = this.autoCheckCounts.get(countKey) ?? 0;
    if (count >= AUTO_CHECKS_PER_DAY) return 'daily_limit';
    // Без тарифа прогон идёт из общего бюджета сервиса: автопрогон не берёт его вторую половину.
    // Владельцу — без ошибки (только строка в лог); ручной «Запустить» — по обычным правилам.
    if (this.allowance.tierOf(caller.userId) === null) {
      const pool = await this.allowance.serviceStatus();
      if (1 - pool.share < AUTO_CHECK_MIN_SERVICE_POOL_LEFT) return 'service_pool_low';
    }
    const started = await this.runTests(caller, id, true);
    if (!started.ok) return 'refused';
    for (const key of this.autoCheckCounts.keys())
      if (!key.endsWith(`:${day}`)) this.autoCheckCounts.delete(key);
    this.autoCheckCounts.set(countKey, count + 1);
    return 'started';
  }

  /** После прогона агента: записать, на каких моделях Auto он проверен. Сбой — только в лог. */
  private async recordCheckedModels(ownerId: string, id: string): Promise<void> {
    const models = autoModelsFingerprint(this.registry);
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const solution = await this.deps.store.getSolution(ownerId, id);
        if (!solution?.bot || solution.bot.autoCheck?.models === models) return;
        const bot: BotSettings = {
          ...solution.bot,
          // Выбор владельца — как был; нет выбора — не записывать его за владельца.
          autoCheck: { ...solution.bot.autoCheck, models },
        };
        if (await this.deps.store.updateSolution({ ...solution, bot }, solution.version)) return;
      }
    } catch (error) {
      console.error(`[builder] не удалось записать модели проверки ${id}`, error);
    }
  }

  /** Проверка «личное» для личного чата владельца (builder/personal-check.ts, шаг 1c-2b). */
  async personalCheck(
    caller: BuilderCaller,
    input: { taskId: string; agentName: string; purpose: string; text: string },
  ): Promise<PersonalCheckResult> {
    return checkPersonal({
      gateway: this.deps.gateway,
      caller,
      language: caller.language,
      ...input,
    });
  }

  /** Фраза напоминания замолчавшему клиенту (builder/followup-writer.ts, шаг 1e-3b). */
  async followupLine(
    caller: BuilderCaller,
    input: {
      taskId: string;
      language: Language;
      agentName: string;
      purpose: string;
      turns: readonly FollowupTurn[];
    },
  ): Promise<FollowupLineResult> {
    return writeFollowupLine({ gateway: this.deps.gateway, caller, ...input });
  }

  /** Ответ помощника через общий шлюз: Auto, настройки поверх правил чата. */
  async answer(
    caller: BuilderCaller,
    runId: string | null,
    conversationId: string,
    instructions: string,
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
    options: {
      maxOutputTokens?: number;
      maxChargeUsd?: number;
      solutionId: string;
      /** Бот для клиентов: его промпт заменяет правила чата Ketner. */
      replaceSystemPrompt?: boolean;
      /** Бесплатный лимит вместо баланса: резерв и расчёт — у вызывающего кода. */
      funding?: 'allowance' | 'tier';
    },
    onDelta?: (delta: string) => void,
    signal?: AbortSignal,
  ): Promise<{
    text: string;
    model: { id: string; name: string } | null;
    error: { code: string; message: string } | null;
    costUsd: number;
    creditsUsd: number;
  }> {
    const outcome = {
      text: '',
      model: null as { id: string; name: string } | null,
      error: null as { code: string; message: string } | null,
      costUsd: 0,
      creditsUsd: 0,
    };
    await this.deps.gateway.stream(
      {
        userId: caller.userId,
        userPlan: caller.plan,
        ...(caller.email ? { userEmail: caller.email } : {}),
        isVip: caller.isVip,
        isAnonymous: false,
        conversationId,
        modelId: 'auto',
        messages,
        language: caller.language,
        stream: true,
        ...(signal ? { signal } : {}),
        ...(options.funding ? { funding: options.funding } : {}),
        assistant: {
          id: options.solutionId,
          instructions,
          ...(runId ? { testRunId: runId } : {}),
          ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
          ...(options.maxChargeUsd !== undefined ? { maxChargeUsd: options.maxChargeUsd } : {}),
          ...(options.replaceSystemPrompt ? { replaceSystemPrompt: true } : {}),
        },
      },
      {
        onDelta: (delta) => {
          outcome.text += delta;
          onDelta?.(delta);
        },
        onDone: (done) => {
          outcome.costUsd = done.costUsd ?? 0;
          outcome.creditsUsd = done.creditsUsd ?? 0;
          if (done.selectedModel)
            outcome.model = {
              id: done.selectedModel.id,
              name: realModelName(done.selectedModel.id, this.registry),
            };
        },
        onError: (error) => {
          outcome.error = error;
        },
      },
      () => signal?.aborted ?? false,
    );
    return outcome;
  }

  async setVerdict(
    caller: BuilderCaller,
    id: string,
    runId: string,
    caseId: string,
    verdict: Verdict | null,
  ): Promise<Ok<{ run: TestRun }> | BuilderError> {
    const run = await this.deps.store.getRun(caller.userId, runId);
    if (!run || run.solutionId !== id || !run.results.some((item) => item.caseId === caseId))
      return notFound(runId);
    const updated = await this.updateResult(caller.userId, runId, caseId, { manual: verdict });
    return updated ? { ok: true, run: updated } : notFound(runId);
  }

  private updateResult(
    ownerId: string,
    runId: string,
    caseId: string,
    patch: Partial<TestResult>,
  ): Promise<TestRun | null> {
    return this.mutateRun(ownerId, runId, (run) => ({
      ...run,
      results: run.results.map((item) => (item.caseId === caseId ? { ...item, ...patch } : item)),
    }));
  }

  private async mutateRun(
    ownerId: string,
    runId: string,
    change: (run: TestRun) => TestRun,
  ): Promise<TestRun | null> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.deps.store.getRun(ownerId, runId);
      if (!current) return null;
      const saved = await this.deps.store.updateRun(change(current), current.version);
      if (saved) return saved;
    }
    throw new Error(`builder: не удалось сохранить прогон ${runId}`);
  }

  // ─── Включение ─────────────────────────────────────────────────────────────

  async activate(
    caller: BuilderCaller,
    id: string,
  ): Promise<Ok<{ solution: Solution }> | BuilderError> {
    const view = await this.get(caller.userId, id);
    if (!view) return notFound(id);
    if (view.kind !== 'assistant') return wrongKind(caller.language);
    if (!view.readiness.ready) {
      const messages: Record<string, { ru: string; en: string }> = {
        no_cases: {
          ru: 'Добавьте тест-кейсы и проверьте помощника.',
          en: 'Add test cases and test the assistant.',
        },
        not_tested: {
          ru: 'Сначала проверьте помощника на тест-кейсах.',
          en: 'Test the assistant on the test cases first.',
        },
        outdated: {
          ru: 'Настройки или тест-кейсы изменились после проверки — проверьте ещё раз.',
          en: 'The settings or test cases changed after the check — test again.',
        },
        running: { ru: 'Дождитесь окончания тестов.', en: 'Wait until the tests finish.' },
        placeholders: {
          ru: 'В настройках остались места «[ЗАПОЛНИТЕ: …]» — впишите свои данные.',
          en: 'The settings still have "[FILL IN: …]" spots — add your own details.',
        },
        failed_cases: {
          ru: 'Не все тест-кейсы пройдены. Исправьте настройки или отметьте кейс пройденным вручную.',
          en: 'Not all test cases passed. Fix the settings or mark the case as passed manually.',
        },
      };
      const message = messages[view.readiness.reason];
      return {
        ok: false,
        status: 409,
        code: 'not_ready',
        message: text(caller.language, message.ru, message.en),
        details: {
          reason: view.readiness.reason,
          ...(view.readiness.placeholders ? { placeholders: view.readiness.placeholders } : {}),
        },
      };
    }
    const launch = await this.launchTierCheck(caller, view.solution);
    if (launch && !launch.ok) {
      return {
        ok: false,
        status: launch.code === 'tier_required' ? 403 : 409,
        code: launch.code,
        message: launch.message,
        details: {
          pricingUrl: '/pricing',
          ...(launch.code === 'solution_limit'
            ? {
                used: launch.used,
                limit: launch.limit,
                tier: launch.tier,
                nextTier: launch.nextTier,
              }
            : {}),
        },
      };
    }
    const updated = await this.deps.store.updateSolution(
      {
        ...view.solution,
        status: 'active',
        activeVersion: view.solution.currentVersion,
        updatedAt: this.now().toISOString(),
      },
      view.solution.version,
    );
    return updated ? { ok: true, solution: updated } : conflict(caller.language);
  }

  /**
   * Проверка тарифа при запуске ИИ-агента для клиентов; `null` — проверка не нужна (другой тип или
   * тарифы выключены).
   */
  private async launchTierCheck(
    caller: BuilderCaller,
    solution: Solution,
  ): Promise<SolutionLaunchCheck | null> {
    const tiers = this.deps.launchTier;
    if (solution.type !== 'customer_bot' || !tiers?.enforced()) return null;
    const active = (await this.deps.store.listSolutions(caller.userId)).filter(
      (item) => item.type === 'customer_bot' && item.status === 'active' && item.id !== solution.id,
    ).length;
    return checkSolutionLaunch(
      { tier: tiers.tierOf(caller.userId), active, alreadyActive: solution.status === 'active' },
      caller.language,
    );
  }

  /**
   * Что мешает запуску (шаг 4 мастера) — до нажатия «Запустить», теми же правилами, что `activate`:
   * готовность по тестам и тариф с местом.
   */
  async launchStatus(caller: BuilderCaller, id: string) {
    const view = await this.get(caller.userId, id);
    if (!view) return null;
    if (view.kind !== 'assistant') return null;
    const tiers = this.deps.launchTier;
    const enforced = view.solution.type === 'customer_bot' && Boolean(tiers?.enforced());
    const tierId = enforced ? (tiers!.tierOf(caller.userId) ?? null) : null;
    const active = enforced
      ? (await this.deps.store.listSolutions(caller.userId)).filter(
          (item) => item.type === 'customer_bot' && item.status === 'active',
        ).length
      : 0;
    const check = await this.launchTierCheck(caller, view.solution);
    const tier = tierId ? tierById(tierId) : null;
    return {
      status: view.solution.status,
      alreadyRunning:
        view.solution.status === 'active' &&
        view.solution.activeVersion === view.solution.currentVersion,
      readiness: view.readiness,
      tier: {
        enforced,
        id: tier?.id ?? null,
        name: tier?.name ?? null,
        active,
        limit: tier?.activeSolutions ?? null,
      },
      blocked: check && !check.ok ? { code: check.code, message: check.message } : null,
      canLaunch: view.readiness.ready && !(check && !check.ok),
    };
  }

  async pause(
    caller: BuilderCaller,
    id: string,
  ): Promise<Ok<{ solution: Solution }> | BuilderError> {
    const solution = await this.deps.store.getSolution(caller.userId, id);
    if (!solution) return notFound(id);
    if (KIND_BY_TYPE[solution.type] !== 'assistant') return wrongKind(caller.language);
    if (solution.status !== 'active') return { ok: true, solution };
    const updated = await this.deps.store.updateSolution(
      { ...solution, status: 'paused', updatedAt: this.now().toISOString() },
      solution.version,
    );
    return updated ? { ok: true, solution: updated } : conflict(caller.language);
  }

  async remove(caller: BuilderCaller, id: string): Promise<boolean> {
    const runs = await this.deps.store.latestRun(caller.userId, id);
    if (runs && this.running.has(runs.id)) await this.running.get(runs.id);
    const removed = await this.deps.store.deleteSolution(caller.userId, id);
    if (removed) {
      await this.deps.onSolutionDeleted?.(caller.userId, id).catch((error: unknown) => {
        console.warn(`[builder] решение ${id} удалено, но связанное не снято: ${String(error)}`);
      });
    }
    return removed;
  }

  /** Настройки, на которых работает чат: включённая версия. */
  async activeConfig(ownerId: string, id: string) {
    const solution = await this.deps.store.getSolution(ownerId, id);
    if (!solution || solution.status !== 'active' || solution.activeVersion === null) return null;
    const version = await this.deps.store.getVersion(ownerId, id, solution.activeVersion);
    // Чат и бот работают только на настройках помощника.
    return version && !isToolConfig(version.config) ? { solution, config: version.config } : null;
  }
}

/** Цена черновика помощника: показывается до запуска и на странице «Кредиты». */
export function draftQuote(language: Language, registry: ModelRegistry = modelRegistry) {
  const cost = callCost(
    DRAFT_MODEL_ID,
    {
      systemChars: Math.max(
        draftSystemPrompt(language).length,
        botDraftSystemPrompt(language).length,
      ),
      payloadChars: DRAFT_PAYLOAD_CHARS,
      maxOutputTokens: DRAFT_OUTPUT_TOKENS,
      attempts: 2,
    },
    { inputTokens: 3_500, outputTokens: 2_000 },
    registry,
  );
  return {
    model: realModelName(DRAFT_MODEL_ID, registry),
    capUsd: cost.capUsd,
    ...toCreditRange(cost.typicalUsd, cost.capUsd),
  };
}

/** Действие помощника (настройки, тесты, включение, чат) над инструментом или процессом. */
function wrongKind(language: Language): BuilderError {
  return {
    ok: false,
    status: 409,
    code: 'wrong_solution_kind',
    message: text(
      language,
      'Это действие есть только у помощников.',
      'This action is only available for assistants.',
    ),
  };
}

function notFound(id: string): BuilderError {
  return { ok: false, status: 404, code: 'not_found', message: `Не найдено: ${id}` };
}

function conflict(language: Language): BuilderError {
  return {
    ok: false,
    status: 409,
    code: 'conflict',
    message: text(
      language,
      'Помощник только что изменился. Обновите страницу.',
      'The assistant has just changed. Reload the page.',
    ),
  };
}

/** Демо-черновик для работы без ключей моделей (локально и в тестах). */
export function draftTemplate(title: string, language: Language, bot = false): string {
  const en = language === 'en';
  return JSON.stringify({
    name: title.slice(0, LIMITS.name),
    ...(bot
      ? {
          greeting: en
            ? 'Hello! This is a demo bot without a model. Ask about delivery or prices.'
            : 'Здравствуйте! Это демо-бот без модели. Спросите о доставке или ценах.',
          quickReplies: en ? ['Delivery', 'Prices', 'Contacts'] : ['Доставка', 'Цены', 'Контакты'],
        }
      : {}),
    purpose: en
      ? 'Demo assistant without a model: helps with this opportunity.'
      : 'Демо-помощник без модели: помогает с этой возможностью.',
    instructions: en
      ? 'Answer briefly. Ask a clarifying question if data is missing.'
      : 'Отвечай кратко. Если не хватает данных — задай уточняющий вопрос.',
    tone: 'friendly',
    knowledge: '',
    examples: [],
    restrictions: [en ? 'Do not invent prices or deadlines' : 'Не выдумывай цены и сроки'],
    testCases: [
      {
        input: en ? 'Hello! What can you help me with?' : 'Привет! С чем ты можешь помочь?',
        criteria: [en ? 'Explains what it can do' : 'Объясняет, чем может помочь'],
      },
      {
        input: en ? 'How much does delivery cost?' : 'Сколько стоит доставка?',
        criteria: [en ? 'Does not invent a price' : 'Не выдумывает цену'],
      },
    ],
  });
}

export { CONFIRM_ABOVE_CREDITS };
