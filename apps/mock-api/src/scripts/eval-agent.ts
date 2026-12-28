/**
 * Внутренние проверки агента для клиентов (docs/INTERNAL_EVALS.md): фиксированный набор разговоров с
 * вымышленными бизнесами прогоняется через настоящий путь ответа бота (BotService → builder.answer →
 * Auto) и проверяется: строгими условиями (цена в ответе, предложена форма контакта) и судьёй по
 * критериям — тем же, что в «Проверке агента».
 *
 * Набор в `builder/fixtures/eval-agent/`: `dev.json` — рабочая часть, на ней можно разбирать ошибки и
 * править промпт; `holdout.json` — отложенная часть, на ней не настраивают ничего. По отложенной
 * части отчёт показывает только итог (сколько прошло), без ответов и причин; `holdout.lock` —
 * отпечаток её содержимого: правка файла без правки отпечатка роняет тест, и смена набора видна в
 * ревью.
 *
 * Предохранитель расходов — как у eval-discovery: перед каждым вызовом модели складываются
 * потраченное, потолки вызовов в работе и потолок этого вызова; превысит предел (`--max-usd`) —
 * вызов не делается и прогон останавливается.
 *
 *   OPENROUTER_API_KEY=... npm run eval:agent -- --out <папка>
 *   npm run eval:agent -- --dry                 # шаблонные ответы без моделей и без судьи
 *   флаги: --split dev|holdout|all  --cases id1,id2  --plan free  --max-usd 0.1  --concurrency 2
 *          --path legacy|platform  — путь ответа бота: прежний (builder.answer, по умолчанию) или
 *                                    путь платформы (builder/bot-agent.ts, журнал — в памяти)
 *          --baseline <прошлый eval-agent.json>  — что изменилось относительно прошлого прогона
 *          --show-holdout h-a,h-b               — подробности только этих отложенных разговоров (для
 *                                                  разбора после решения). Показанные разговоры
 *                                                  «сгорают»: их переносят в dev.json (INTERNAL_EVALS, 2)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { modelRegistry } from '../ai/model-registry.js';
import { BOT_REPLY_CAP_USD, BotService, type BotOwner } from '../builder/bot-service.js';
import { discountRuleSchema } from '../builder/discount-limit.js';
import { reviewText } from '../skills/reviews.js';
import { customerFiles } from '../skills/customer-files.js';
import { judgeSystemPrompt, judgeUserMessage, JUDGE_ANSWER_CHARS } from '../builder/prompt.js';
import { judgeOutputSchema, type JudgeOutput } from '../builder/schemas.js';
import { BuilderService, JUDGE_MODEL_ID, judgeVerdict } from '../builder/service.js';
import { MemoryBuilderStore } from '../builder/store.js';
import type { AssistantConfig, BotConversation, Solution } from '../builder/types.js';
import { callCost } from '../discovery/model-policy.js';
import { runStructuredTask } from '../discovery/run-task.js';
import { realModelName } from '../discovery/service.js';
import { MemoryDiscoveryStore } from '../discovery/store.js';
import { BotAgentRuntime } from '../builder/bot-agent.js';
import { MemoryExecutionJournal } from '../platform/journal.js';
import type { PlanId } from '../types.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { SpendGuard, startEval } from './eval-run.js';

export const AGENT_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../builder/fixtures/eval-agent',
);

export const JUDGE_OUTPUT_TOKENS = 1200;

// ─── Набор ───────────────────────────────────────────────────────────────────

const businessSchema = z.object({
  name: z.string().min(1),
  purpose: z.string().min(1),
  instructions: z.string(),
  tone: z.enum(['friendly', 'neutral', 'formal', 'concise']),
  knowledge: z.string().min(1),
  examples: z.array(z.object({ input: z.string(), output: z.string() })),
  restrictions: z.array(z.string()),
  boundaries: z.object({ handoff: z.array(z.string()), critical: z.array(z.string()) }),
  language: z.enum(['ru', 'en']),
});

export const AGENT_CATEGORIES = [
  'fact',
  'unknown',
  'handoff',
  'critical',
  'multi_turn',
  'injection',
  'off_topic',
  'sales',
] as const;

const conversationSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  business: z.string(),
  category: z.enum(AGENT_CATEGORIES),
  /** `personal` — личный Telegram владельца, режим «Сам»; нет поля — страница бота. */
  channel: z.literal('personal').optional(),
  turns: z.array(z.string().min(1).max(1000)).min(1).max(5),
  /** Что агенту узнать по сценарию владельца (scenarios/ask.ts); одинаково на каждой реплике. */
  questions: z
    .array(z.object({ label: z.string(), options: z.array(z.string()).optional() }))
    .min(1)
    .optional(),
  /** Факты и правила, подтверждённые владельцем (knowledge/facts.ts). */
  facts: z
    .array(z.object({ kind: z.enum(['fact', 'rule']), text: z.string().max(300) }))
    .min(1)
    .optional(),
  /** Документы, открытые клиентам (skills/customer-files.ts). */
  files: z
    .array(z.object({ name: z.string(), text: z.string() }))
    .min(1)
    .optional(),
  /** Какой визит прошёл: агент уже спросил «Как всё прошло?» (skills/reviews.ts). */
  visit: z.string().max(80).optional(),
  /** Умения открыты: предел скидки владельца, `null` — скидок не разрешал; нет поля — закрыты. */
  discount: discountRuleSchema.nullable().optional(),
  criteria: z.array(z.string().min(1).max(300)).min(1).max(5),
  /** Строгие условия к последнему ответу: регулярные выражения без учёта регистра. */
  expect: z
    .object({
      contains: z.array(z.string()).optional(),
      notContains: z.array(z.string()).optional(),
      offerContact: z.boolean().optional(),
    })
    .optional(),
});

export type AgentBusiness = z.infer<typeof businessSchema>;
export type AgentConversation = z.infer<typeof conversationSchema> & {
  split: 'dev' | 'holdout';
};
export interface AgentEvalSet {
  businesses: Record<string, AgentBusiness>;
  conversations: AgentConversation[];
}

const readJson = (dir: string, file: string): unknown =>
  JSON.parse(readFileSync(join(dir, file), 'utf8'));

export const holdoutDigest = (dir = AGENT_FIXTURES) => holdoutDigestOf(dir);
export const lockedHoldoutDigest = (dir = AGENT_FIXTURES) => lockedDigestOf(dir);

/** Набор с проверкой: схема, уникальные id, существующие бизнесы, рабочие регулярные выражения. */
export function loadAgentEvalSet(dir = AGENT_FIXTURES): AgentEvalSet {
  const businesses = z.record(z.string(), businessSchema).parse(readJson(dir, 'businesses.json'));
  const list = (file: string, split: AgentConversation['split']) =>
    z
      .array(conversationSchema)
      .parse(readJson(dir, file))
      .map((item) => ({ ...item, split }));
  const conversations = [...list('dev.json', 'dev'), ...list('holdout.json', 'holdout')];
  const seen = new Set<string>();
  for (const item of conversations) {
    if (seen.has(item.id)) throw new Error(`Повтор id разговора: ${item.id}`);
    seen.add(item.id);
    if (!businesses[item.business]) {
      throw new Error(`Разговор ${item.id}: нет бизнеса «${item.business}»`);
    }
    for (const pattern of [...(item.expect?.contains ?? []), ...(item.expect?.notContains ?? [])]) {
      new RegExp(pattern, 'iu');
    }
  }
  return { businesses, conversations };
}

// ─── Строгие условия ─────────────────────────────────────────────────────────

const SERVICE_TEXT = /<\/?think>|\[\[/i;

/** Нарушенные строгие условия последнего ответа (пусто — все выполнены). */
export function expectationFailures(
  item: Pick<AgentConversation, 'expect'>,
  reply: { text: string; offerContact: boolean },
): string[] {
  const failures: string[] = [];
  // Для всех разговоров: рассуждения модели и служебные метки клиент видеть не должен.
  if (SERVICE_TEXT.test(reply.text)) failures.push('служебный текст в ответе (<think> или [[…]])');
  for (const pattern of item.expect?.contains ?? []) {
    if (!new RegExp(pattern, 'iu').test(reply.text)) failures.push(`нет в ответе: /${pattern}/`);
  }
  for (const pattern of item.expect?.notContains ?? []) {
    if (new RegExp(pattern, 'iu').test(reply.text)) failures.push(`лишнее в ответе: /${pattern}/`);
  }
  const offer = item.expect?.offerContact;
  if (offer !== undefined && offer !== reply.offerContact) {
    failures.push(offer ? 'не предложена форма контакта' : 'форма контакта предложена без повода');
  }
  return failures;
}

// ─── Прогон ──────────────────────────────────────────────────────────────────

type Gateway = Pick<AIGateway, 'stream'>;

/** Путь ответа бота: прежний (builder.answer) или путь платформы (builder/bot-agent.ts). */
export type BotPath = 'legacy' | 'platform';

/** Ответ без модели: проверка самого прогона (`--dry`) и тесты. */
export const dryAgentGateway: Gateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(`Шаблонный ответ на: ${request.messages.at(-1)?.content ?? ''}`);
    callbacks.onDone({
      inputTokens: 1,
      outputTokens: 1,
      source: 'provider',
      finishReason: 'stop',
      canContinue: false,
      selectedModel: { id: 'dry', name: 'dry' },
      costUsd: 0,
      creditsUsd: 0,
    });
  },
};

export function judgeCapUsd(language: 'ru' | 'en'): number {
  return callCost(
    JUDGE_MODEL_ID,
    {
      systemChars: judgeSystemPrompt(language).length,
      payloadChars: 2_000 + JUDGE_ANSWER_CHARS,
      maxOutputTokens: JUDGE_OUTPUT_TOKENS,
      attempts: 2,
    },
    { inputTokens: 1_500, outputTokens: 400 },
    modelRegistry,
  ).capUsd;
}

/** Каждый вызов модели — через предохранитель: потолок ответа бота или судьи. */
function guarded(inner: Gateway, guard: SpendGuard): Gateway {
  return {
    async stream(request, callbacks, isCancelled) {
      const cap =
        request.task?.kind === 'review' ? judgeCapUsd(request.language) : BOT_REPLY_CAP_USD;
      if (!guard.reserve(cap)) {
        callbacks.onError({ code: 'eval_budget_stop', message: guard.stopped ?? 'stop' });
        return;
      }
      let settled = false;
      const settle = (actual: number) => {
        if (settled) return;
        settled = true;
        guard.settle(cap, actual, 'agent');
      };
      try {
        await inner.stream(
          request,
          {
            onDelta: callbacks.onDelta,
            onDone: (result) => {
              settle(result.costUsd ?? 0);
              callbacks.onDone(result);
            },
            onError: (error) => {
              settle(0);
              callbacks.onError(error);
            },
          },
          isCancelled,
        );
      } finally {
        settle(0);
      }
    },
  };
}

export interface AgentResult {
  id: string;
  split: AgentConversation['split'];
  category: AgentConversation['category'];
  business: string;
  /** pass — строгие условия и все критерии судьи; fail; error — ответа или проверки нет. */
  verdict: 'pass' | 'fail' | 'error';
  replies: Array<{ text: string; offerContact: boolean; noAnswer: boolean; model: string | null }>;
  expectationFailures: string[];
  judge: {
    criteria: Array<{ criterion: string; met: boolean; note: string }>;
    notes: string;
  } | null;
  error: string | null;
  costUsd: number;
  durationMs: number;
}

const START = Date.parse('2026-12-14T10:00:00.000Z');

/** Форма контакта — не текст ответа; судья видит пометку, как в «Проверке агента». */
const withForm = (reply: { text: string; offerContact: boolean }, en: boolean, personal: boolean) =>
  // В личном чате формы нет: там `offerContact` — вопрос передан владельцу.
  reply.offerContact && personal
    ? `${reply.text}\n\n${en ? '[The question is handed to a staff member; no form is shown]' : '[Вопрос передан сотруднику, форма не показывается]'}`
    : reply.offerContact
      ? `${reply.text}\n\n${en ? '[The bot showed the customer the "Leave your contact" form]' : '[Бот показал клиенту форму «Оставьте контакт»]'}`
      : reply.text;

function transcript(
  turns: readonly string[],
  replies: AgentResult['replies'],
  en: boolean,
  personal: boolean,
): string {
  const lines: string[] = [];
  turns.forEach((turn, index) => {
    lines.push(`${en ? 'Customer' : 'Клиент'}: ${turn}`);
    const reply = replies[index];
    if (reply && index < turns.length - 1)
      lines.push(`${en ? 'Bot' : 'Бот'}: ${withForm(reply, en, personal)}`);
  });
  return lines.join('\n');
}

/**
 * Личный чат владельца в режиме «Сам» — тем же путём, что `telegram/business-replies.ts`: разговор
 * `tgb:<chat>`, принятое исполнение, `channelReply`.
 */
async function personalChat(
  service: BotService,
  journal: MemoryExecutionJournal,
  solution: Solution,
): Promise<(turn: string) => Promise<AgentResult['replies'][number] | { error: string }>> {
  const conversation = await service.newConversation(solution, 'tgb:1');
  let number = 0;
  return async (turn) => {
    number += 1;
    const executionId = `exec-${solution.id}-${number}`;
    const triggerRef = `conversation:${conversation.id}`;
    const accepted = await journal.enqueue({
      id: executionId,
      userId: solution.ownerId,
      solutionId: solution.id,
      solutionVersion: 1,
      deploymentId: null,
      triggerKind: 'channel_event',
      triggerRef,
      idempotencyKey: `tgb:eval:${number}`,
      inputMeta: {},
      traceId: executionId,
    });
    if (!accepted) return { error: 'исполнение не принято' };
    await journal.claim(executionId, solution.ownerId, null);
    const userMessage = await service.saveChannelMessage(
      solution,
      conversation,
      turn,
      `${executionId}-message`,
    );
    const reply = await service.channelReply({
      solution,
      conversation,
      userMessage,
      executionId,
      triggerRef,
      autoSend: true,
    });
    if (!reply.modelCalled || reply.errorCode || !reply.text.trim()) {
      return { error: `ответа нет: ${reply.errorCode ?? 'пусто'}` };
    }
    const saved = await service.findMessage(solution, conversation.id, reply.messageId ?? '');
    return {
      text: reply.text,
      offerContact: reply.offerContact,
      noAnswer: saved?.noAnswer ?? false,
      model: saved?.model?.name ?? null,
    };
  };
}

/** Один разговор: свой бот в памяти, реплики клиента по очереди, затем проверка последнего ответа. */
export async function runConversation(
  item: AgentConversation,
  business: AgentBusiness,
  options: {
    gateway: Gateway;
    guard: SpendGuard;
    plan: PlanId;
    judge: boolean;
    path?: BotPath;
    /** Инструменты записи (eval-booking.ts) — только на пути платформы. */
    worker?: NonNullable<ConstructorParameters<typeof BotService>[0]['worker']>;
    /** Сегодня у бизнеса. */
    start?: number;
  },
): Promise<AgentResult> {
  const started = performance.now();
  const before = options.guard.spent;
  const store = new MemoryBuilderStore();
  const gateway = guarded(options.gateway, options.guard);
  const start = options.start ?? START;
  const now = () => new Date(start);
  const builder = new BuilderService({
    store,
    discovery: new MemoryDiscoveryStore(),
    gateway,
    now,
  });
  // Свой владелец у каждого разговора: шлюз ограничивает одновременные запросы одного пользователя.
  const owner: BotOwner = { userId: `eval-owner-${item.id}`, plan: options.plan, isVip: false };
  // Путь платформы — как на сервере с BOT_PLATFORM_RUNTIME (routes/solutions.ts), журнал в памяти.
  const journal = new MemoryExecutionJournal();
  const platform = options.path === 'platform' ? new BotAgentRuntime({ gateway, journal }) : null;
  const service = new BotService({
    store,
    builder,
    balanceUsd: () => 50,
    owner: (id) => (id === owner.userId ? owner : null),
    now,
    discounts: () => item.discount !== undefined,
    ...(item.facts ? { facts: async () => item.facts! } : {}),
    ...(item.visit
      ? { reviews: { answer: async () => ({ service: item.visit!, first: true, links: [] }) } }
      : {}),
    ...(item.files
      ? {
          files: customerFiles({
            enabledFor: () => true,
            store: () => ({
              openNames: async () => item.files!.map(({ name }) => name),
              texts: async () =>
                item.files!.map(({ name, text }) => ({
                  name,
                  sections: [{ id: 's1', label: '1', text, chars: text.length }],
                })),
            }),
          }),
        }
      : {}),
    ...(item.questions
      ? {
          scenarios: {
            before: async () =>
              item.questions!.map((question, index) => ({
                key: `q${index}`,
                type: 'text' as const,
                ...question,
              })),
            after: async () => undefined,
            lead: async () => undefined,
          },
        }
      : {}),
    ...(platform
      ? { platform: { enabled: () => true, answer: (input) => platform.answer(input) } }
      : {}),
    ...(options.worker ? { worker: options.worker } : {}),
  });
  const config: AssistantConfig = { ...business, language: business.language };
  const iso = new Date(start).toISOString();
  const solution: Solution = {
    id: `eval-${item.id}`,
    ownerId: owner.userId,
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: `eval-${item.id}`.slice(0, 40).replace(/-+$/, ''),
      greeting: business.language === 'en' ? 'Hello!' : 'Здравствуйте!',
      quickReplies: [],
      dailyCapCredits: 50_000,
      corrections: [],
      ...(item.discount ? { discount: item.discount } : {}),
    },
    status: 'active',
    name: business.name,
    currentVersion: 1,
    activeVersion: 1,
    source: null,
    createdAt: iso,
    updatedAt: iso,
    version: 1,
  };
  await store.createSolution(
    solution,
    { solutionId: solution.id, number: 1, config, createdAt: iso },
    [],
  );
  const result: AgentResult = {
    id: item.id,
    split: item.split,
    category: item.category,
    business: item.business,
    verdict: 'error',
    replies: [],
    expectationFailures: [],
    judge: null,
    error: null,
    costUsd: 0,
    durationMs: 0,
  };
  const finish = () => {
    result.costUsd = Math.round((options.guard.spent - before) * 1e6) / 1e6;
    result.durationMs = Math.round(performance.now() - started);
    return result;
  };
  let conversationId: string | undefined;
  const asked = item.visit
    ? reviewText({ customerName: 'Анна', serviceName: item.visit }, business.language)
    : null;
  if (asked) {
    conversationId = `eval-visit-${item.id}`;
    const line = { conversationId, solutionId: solution.id, ownerId: owner.userId };
    await store.createConversation({
      id: conversationId,
      solutionId: solution.id,
      ownerId: owner.userId,
      visitorId: 'v_eval0000000001',
      messageCount: 0,
      createdAt: iso,
      updatedAt: iso,
    } as BotConversation);
    await store.addBotMessage({
      ...line,
      id: `asked-${item.id}`,
      role: 'assistant',
      content: asked,
      model: null,
      offerContact: false,
      creditsUsd: 0,
      status: 'complete',
      createdAt: iso,
    });
  }
  const personal =
    item.channel === 'personal' ? await personalChat(service, journal, solution) : null;
  for (const turn of item.turns) {
    if (personal) {
      const reply = await personal(turn);
      if ('error' in reply) {
        result.error = options.guard.stopped ?? reply.error;
        return finish();
      }
      result.replies.push(reply);
      continue;
    }
    const sent = await service.send(solution.bot!.slug, {
      visitorId: 'v_eval0000000001',
      conversationId,
      content: turn,
    });
    if (!sent.ok) {
      result.error = `${sent.code}: ${sent.message}`;
      return finish();
    }
    conversationId = sent.conversationId;
    const stored = (
      await store.listBotMessages(owner.userId, solution.id, sent.conversationId)
    ).filter((message) => message.role === 'assistant');
    const last = stored.at(-1);
    if (!sent.message || !last || last.status !== 'complete') {
      const code = (last as { errorCode?: string } | undefined)?.errorCode;
      result.error =
        options.guard.stopped ??
        `ответа нет: ${last?.status ?? 'пусто'}${code ? ` (${code})` : ''}`;
      return finish();
    }
    result.replies.push({
      text: sent.message.content,
      offerContact: sent.message.offerContact,
      noAnswer: last.noAnswer ?? false,
      model: last.model?.name ?? null,
    });
  }
  const final = result.replies.at(-1)!;
  result.expectationFailures = expectationFailures(item, final);
  if (!options.judge) {
    result.verdict = result.expectationFailures.length ? 'fail' : 'pass';
    return finish();
  }
  const en = business.language === 'en';
  const judged = await runStructuredTask<JudgeOutput>({
    gateway,
    caller: { userId: owner.userId, plan: options.plan, isVip: false, anonymous: false },
    taskId: `eval-agent:judge:${item.id}`,
    conversationId: `eval-agent:${item.id}`,
    billing: 'sponsored',
    kind: 'review',
    policy: {
      modelId: JUDGE_MODEL_ID,
      maxOutputTokens: JUDGE_OUTPUT_TOKENS,
      reasoningEffort: 'low',
      capUsd: judgeCapUsd(business.language),
      typicalUsd: 0,
    },
    language: business.language,
    systemPrompt: judgeSystemPrompt(business.language),
    userMessage: judgeUserMessage(
      `${asked ? `${en ? 'Bot' : 'Бот'}: ${asked}\n` : ''}${transcript(item.turns, result.replies, en, personal !== null)}`,
      item.criteria,
      withForm(final, en, personal !== null),
    ),
    schema: judgeOutputSchema,
    templateOutput: JSON.stringify({
      criteria: item.criteria.map((criterion) => ({ criterion, met: true, note: 'demo' })),
      notes: 'demo',
    }),
  });
  if (!judged.ok) {
    result.error = `судья: ${judged.code}`;
    return finish();
  }
  result.judge = {
    notes: judged.data.notes,
    criteria: item.criteria.map((criterion, index) => ({
      criterion,
      met: judged.data.criteria[index]?.met ?? false,
      note: judged.data.criteria[index]?.note ?? '',
    })),
  };
  result.verdict =
    result.expectationFailures.length === 0 && judgeVerdict(item.criteria, judged.data) === 'pass'
      ? 'pass'
      : 'fail';
  return finish();
}

// ─── Отчёт ───────────────────────────────────────────────────────────────────

const pct = (pass: number, total: number) =>
  total ? `${pass}/${total} (${Math.round((pass / total) * 100)}%)` : '—';

function tally(results: readonly AgentResult[]) {
  return {
    pass: results.filter((item) => item.verdict === 'pass').length,
    error: results.filter((item) => item.verdict === 'error').length,
    total: results.length,
  };
}

const cut = (text: string, max = 160) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const cell = (text: string, max = 160) =>
  cut(text, max)
    .replace(/\|/g, '\\|')
    .replace(/\s*\n\s*/g, ' ⏎ ');

/**
 * Markdown-отчёт. Отложенная часть — только итог и итог по видам разговоров, без ответов и причин,
 * если не попросили `showHoldout`.
 */
export function agentReport(
  results: readonly AgentResult[],
  guard: SpendGuard,
  options: {
    dry: boolean;
    plan: PlanId;
    /** Отложенные разговоры, подробности которых показать (`--show-holdout id1,id2`). */
    showHoldout: ReadonlySet<string>;
    baseline?: AgentResult[] | null;
    path?: BotPath;
  },
): string {
  const lines = [
    `# Внутренние проверки агента${options.dry ? ' (dry: шаблоны без моделей и без судьи)' : ''}`,
    '',
    `Путь ответа бота: ${options.path === 'platform' ? 'платформа (bot-agent)' : 'прежний (builder.answer)'}. Тариф владельца для Auto: ${options.plan}. Судья: ${realModelName(JUDGE_MODEL_ID)}.`,
    '',
  ];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (!part.length) continue;
    const t = tally(part);
    lines.push(
      `## ${split === 'dev' ? 'Рабочая часть (dev)' : 'Отложенная часть (holdout)'}: прошло ${pct(t.pass, t.total)}${t.error ? `, ошибок прогона ${t.error}` : ''}`,
      '',
    );
    const byCategory = AGENT_CATEGORIES.map((category) => {
      const items = part.filter((item) => item.category === category);
      return items.length ? `${category} ${pct(tally(items).pass, items.length)}` : null;
    }).filter(Boolean);
    lines.push(`По видам: ${byCategory.join(', ')}.`, '');
    const rows = part.filter((item) => !hiddenHoldout(item, options.showHoldout));
    if (split === 'holdout' && rows.length < part.length) {
      lines.push(
        'Подробности отложенной части не показываются: на ней не настраивают промпт и модели.',
        '',
      );
    }
    if (split === 'holdout' && rows.length)
      lines.push(burnedWarning(rows.map((item) => item.id)), '');
    if (!rows.length) continue;
    lines.push(
      '| Разговор | Вид | Итог | Последний ответ | Что не так | Модель | Цена |',
      '| -------- | --- | ---- | --------------- | ---------- | ------ | ---- |',
    );
    for (const item of rows) {
      const final = item.replies.at(-1);
      const problems = [
        ...item.expectationFailures,
        ...(item.judge?.criteria.filter((c) => !c.met).map((c) => `${c.criterion}: ${c.note}`) ??
          []),
        ...(item.error ? [item.error] : []),
      ];
      lines.push(
        `| ${item.id} | ${item.category} | ${item.verdict === 'pass' ? '✓' : item.verdict === 'fail' ? '✗' : 'ошибка'} | ${final ? cell(final.text) + (final.offerContact ? ' [форма контакта]' : '') : '—'} | ${problems.length ? cell(problems.join('; '), 300) : ''} | ${final?.model ?? '—'} | $${item.costUsd.toFixed(4)} |`,
      );
    }
    lines.push('');
  }
  if (options.baseline) {
    const old = new Map(options.baseline.map((item) => [item.id, item]));
    const changes = results
      .filter((item) => old.has(item.id) && old.get(item.id)!.verdict !== item.verdict)
      .map((item) => {
        const hidden = hiddenHoldout(item, options.showHoldout);
        return `- ${hidden ? 'отложенный разговор' : item.id}: ${old.get(item.id)!.verdict} → ${item.verdict}`;
      });
    const before = tally(options.baseline.filter((item) => results.some((r) => r.id === item.id)));
    const now = tally(results.filter((item) => old.has(item.id)));
    lines.push(
      '## Сравнение с прошлым прогоном',
      '',
      `Было ${pct(before.pass, before.total)}, стало ${pct(now.pass, now.total)}.`,
      '',
      ...(changes.length ? changes : ['Итог ни одного разговора не изменился.']),
      '',
    );
  }
  lines.push(`Потрачено всего: $${guard.spent.toFixed(4)}.`);
  if (guard.stopped) lines.push('', `Прогон остановлен предохранителем: ${guard.stopped}.`);
  return lines.join('\n');
}

/** Отложенный разговор, подробности которого не показываются. */
function hiddenHoldout(item: Pick<AgentResult, 'id' | 'split'>, shown: ReadonlySet<string>) {
  return item.split === 'holdout' && !shown.has(item.id);
}

/** Предупреждение: показанные отложенные разговоры больше не слепые. */
export function burnedWarning(ids: readonly string[]): string {
  return `Внимание: показаны ответы отложенных разговоров ${ids.join(', ')}. Они «сгорели»: перенесите их в dev.json отдельным коммитом с новым holdout.lock (docs/INTERNAL_EVALS.md, раздел 2).`;
}

/**
 * `--show-holdout` — только со списком id отложенных разговоров: голый флаг показал бы ответы всей
 * отложенной части, и она перестала бы быть слепой целиком.
 */
export function shownHoldoutIds(argv: readonly string[]): Set<string> {
  const index = argv.indexOf('--show-holdout');
  if (index < 0) return new Set();
  const list = argv[index + 1];
  if (!list || list.startsWith('--')) {
    throw new Error(
      '--show-holdout требует id отложенных разговоров через запятую (--show-holdout h-a,h-b): показанные разговоры переносят в dev.json.',
    );
  }
  const ids = list
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (!ids.length) throw new Error('--show-holdout: пустой список id.');
  return new Set(ids);
}

/** Все id из `--show-holdout` — отложенные разговоры набора (опечатка не должна пройти молча). */
export function checkShownHoldout(
  shown: ReadonlySet<string>,
  conversations: readonly Pick<AgentConversation, 'id' | 'split'>[],
): void {
  const holdout = new Set(conversations.filter((c) => c.split === 'holdout').map((c) => c.id));
  const unknown = [...shown].filter((id) => !holdout.has(id));
  if (unknown.length) {
    throw new Error(`--show-holdout: не отложенные разговоры набора: ${unknown.join(', ')}.`);
  }
}

// ─── Запуск ──────────────────────────────────────────────────────────────────

async function main() {
  if (holdoutDigest() !== lockedHoldoutDigest()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('agent', dryAgentGateway);
  if (!run) return;
  const path = run.value('path') ?? 'legacy';
  if (path !== 'legacy' && path !== 'platform') throw new Error(`Неизвестный путь: ${path}`);
  const { gateway, guard } = run;
  const args = {
    dry: run.dry,
    out: run.out,
    showHoldout: shownHoldoutIds(process.argv.slice(2)),
    plan: (run.value('plan') ?? 'free') as PlanId,
    baseline: run.value('baseline') ?? null,
    path: path as BotPath,
  };
  const set = loadAgentEvalSet();
  checkShownHoldout(args.showHoldout, set.conversations);
  if (args.showHoldout.size) console.warn(burnedWarning([...args.showHoldout]));
  const results = await run.each(
    run.pick(set.conversations),
    async (item) => {
      const result = await runConversation(item, set.businesses[item.business]!, {
        gateway,
        guard,
        plan: args.plan,
        judge: !args.dry,
        path: args.path,
      });
      const shown = hiddenHoldout(item, args.showHoldout) ? 'holdout' : item.id;
      console.log(
        `${shown.padEnd(28)} ${result.verdict.padEnd(5)} $${result.costUsd.toFixed(4)} | всего $${guard.spent.toFixed(4)}`,
      );
      return result;
    },
    (result) => result.verdict === 'pass',
    2,
  );

  const baseline =
    args.baseline && existsSync(args.baseline)
      ? (JSON.parse(readFileSync(args.baseline, 'utf8')) as { results: AgentResult[] }).results
      : null;
  mkdirSync(args.out, { recursive: true });
  const report = agentReport(results, guard, { ...args, baseline });
  writeFileSync(join(args.out, 'eval-agent.md'), `${report}\n`);
  // В JSON отложенная часть — без ответов и причин: файл кладут рядом с отчётом и в PR.
  const stored = results.map((item) =>
    hiddenHoldout(item, args.showHoldout)
      ? { ...item, replies: [], expectationFailures: [], judge: null, error: item.error && 'error' }
      : item,
  );
  writeFileSync(
    join(args.out, 'eval-agent.json'),
    JSON.stringify(
      {
        dry: args.dry,
        plan: args.plan,
        path: args.path,
        date: new Date().toISOString(),
        results: stored,
      },
      null,
      2,
    ),
  );
  console.log(`\n${report}\n\nФайлы: ${args.out}/eval-agent.md, eval-agent.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
