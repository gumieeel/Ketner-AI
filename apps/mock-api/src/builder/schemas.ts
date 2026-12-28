/**
 * Схемы Builder: тела запросов API и ответы моделей (черновик помощника, судья тест-кейсов).
 * Ответ модели — данные: проходит схему, решения (включение, статусы) принимает сервер.
 */

import { discountRuleSchema } from './discount-limit.js';
import { z } from 'zod';
import { PLATFORM_LIMITS } from '../services/discovery-limits.js';

/** Сумма текста настроек ограничена: настройки уходят в каждый запрос помощника. */
export const LIMITS = {
  name: 80,
  purpose: 400,
  instructions: PLATFORM_LIMITS.assistants.instructionsChars,
  knowledge: PLATFORM_LIMITS.assistants.knowledgeChars,
  examples: PLATFORM_LIMITS.assistants.examples,
  exampleChars: 1200,
  restrictions: PLATFORM_LIMITS.assistants.restrictions,
  restrictionChars: 200,
  cases: PLATFORM_LIMITS.assistants.testCases,
  caseInput: 1000,
  criteria: PLATFORM_LIMITS.assistants.criteriaPerCase,
  criterionChars: 200,
  message: PLATFORM_LIMITS.assistants.messageChars,
} as const;

const text = (max: number) =>
  z
    .string()
    .trim()
    .transform((value) => (value.length > max ? `${value.slice(0, max - 1)}…` : value));
const requiredText = (max: number) => text(max).pipe(z.string().min(1));
const list = <T extends z.ZodType>(item: T, max: number) =>
  z
    .array(item)
    .default([])
    .transform((items) => items.slice(0, max));

export const toneSchema = z.enum(['friendly', 'neutral', 'formal', 'concise']);

/** Пункт «Границ» — как пункт «Чего избегать»: до 8 строк по 200 символов. */
const boundaryList = z
  .array(z.string().trim().min(1).max(LIMITS.restrictionChars))
  .max(LIMITS.restrictions);

/** Настройки от пользователя: строго по длине (лишнее — ошибка, а не обрезка). */
export const assistantConfigBodySchema = z
  .object({
    name: z.string().trim().min(1).max(LIMITS.name),
    purpose: z.string().trim().max(LIMITS.purpose).default(''),
    instructions: z.string().trim().max(LIMITS.instructions).default(''),
    tone: toneSchema.default('friendly'),
    knowledge: z.string().trim().max(LIMITS.knowledge).default(''),
    examples: z
      .array(
        z.object({
          input: z.string().trim().min(1).max(LIMITS.exampleChars),
          output: z.string().trim().min(1).max(LIMITS.exampleChars),
        }),
      )
      .max(LIMITS.examples)
      .default([]),
    restrictions: z
      .array(z.string().trim().min(1).max(LIMITS.restrictionChars))
      .max(LIMITS.restrictions)
      .default([]),
    /** «Границы»: оба списка пусты — поля нет (настройки без границ не дают новой версии). */
    boundaries: z
      .object({
        handoff: boundaryList.default([]),
        critical: boundaryList.default([]),
      })
      .optional()
      .transform((value) =>
        value && (value.handoff.length > 0 || value.critical.length > 0) ? value : undefined,
      ),
    language: z.enum(['ru', 'en']).default('ru'),
  })
  .transform(
    ({
      boundaries,
      ...config
    }): typeof config & { boundaries?: { handoff: string[]; critical: string[] } } =>
      boundaries ? { ...config, boundaries } : config,
  );

export const testCaseBodySchema = z.object({
  input: z.string().trim().min(1).max(LIMITS.caseInput),
  criteria: z
    .array(z.string().trim().min(1).max(LIMITS.criterionChars))
    .min(1)
    .max(LIMITS.criteria),
});

/**
 * Новое решение: пустой помощник `{ name }` или инструмент из галереи `{ template, name? }`
 * (без имени — название шаблона). Какие шаблоны можно создать, решает сервер.
 */
export const createSolutionBodySchema = z
  .object({
    name: z.string().trim().min(1).max(LIMITS.name).optional(),
    template: z.string().trim().min(1).max(60).optional(),
    language: z.enum(['ru', 'en']).default('ru'),
  })
  .refine((body) => body.template !== undefined || body.name !== undefined, {
    message: 'name required',
    path: ['name'],
  });

export const draftBodySchema = z.object({
  analysisId: z.string().min(1).max(100),
  opportunityId: z.string().min(1).max(100),
  confirm: z.boolean().optional(),
});

export const verdictBodySchema = z.object({ verdict: z.enum(['pass', 'fail']).nullable() });

export const messageBodySchema = z.object({
  content: z.string().trim().min(1).max(LIMITS.message),
});

// ─── Ответы моделей ──────────────────────────────────────────────────────────

export const draftOutputSchema = z.object({
  name: requiredText(LIMITS.name),
  purpose: text(LIMITS.purpose).default(''),
  instructions: requiredText(LIMITS.instructions),
  tone: toneSchema.catch('friendly'),
  knowledge: text(LIMITS.knowledge).default(''),
  examples: list(
    z.object({
      input: requiredText(LIMITS.exampleChars),
      output: requiredText(LIMITS.exampleChars),
    }),
    LIMITS.examples,
  ),
  restrictions: list(requiredText(LIMITS.restrictionChars), LIMITS.restrictions),
  /** Только у бота для клиентов: «Границы» — когда передавать человеку, критические ошибки. */
  handoff: list(requiredText(LIMITS.restrictionChars), LIMITS.restrictions),
  criticalErrors: list(requiredText(LIMITS.restrictionChars), LIMITS.restrictions),
  /** Только у бота для клиентов: приветствие и кнопки частых вопросов. */
  greeting: text(300).default(''),
  quickReplies: list(requiredText(60), 4),
  testCases: list(
    z.object({
      input: requiredText(LIMITS.caseInput),
      criteria: list(requiredText(LIMITS.criterionChars), LIMITS.criteria).refine(
        (items) => items.length > 0,
        'at least one criterion',
      ),
    }),
    5,
  ),
});

export const judgeOutputSchema = z.object({
  // +1: у агента с «Границами» к критериям вопроса добавляется критерий критических ошибок.
  criteria: list(
    z.object({
      criterion: requiredText(LIMITS.criterionChars),
      met: z.boolean(),
      note: text(300).default(''),
    }),
    LIMITS.criteria + 1,
  ),
  notes: text(500).default(''),
});

export type DraftOutput = z.infer<typeof draftOutputSchema>;
export type JudgeOutput = z.infer<typeof judgeOutputSchema>;

// ─── Бот для клиентов (этап B) ───────────────────────────────────────────────

/** Анонимный id посетителя страницы бота: создаёт его браузер, хранится там же. */
export const VISITOR_ID = /^v_[a-z0-9]{12,40}$/;

/** Переключатель шаблона: `confirmed` — подтверждение владельца для шаблона с одобрением. */
const automationToggle = z
  .object({ enabled: z.boolean(), confirmed: z.boolean() })
  .partial()
  .strict();

export const botSettingsBodySchema = z
  .object({
    slug: z.string().trim().toLowerCase().min(3).max(40),
    greeting: z.string().trim().max(300),
    quickReplies: z.array(z.string().trim().min(1).max(60)).max(4),
    dailyCapCredits: z.number().int().min(50).max(50_000),
    corrections: z
      .array(
        z.object({
          question: z.string().trim().min(1).max(600),
          answer: z.string().trim().min(1).max(600),
        }),
      )
      .max(30),
    leadNotify: z.object({ email: z.boolean(), telegram: z.boolean() }).strict(),
    /** «Проверка агента»: прогон тест-кейсов сам после изменений (builder/auto-check.ts). */
    autoCheck: z.strictObject({ enabled: z.boolean() }),
    /** «Черновик» (docs/DRAFT_MODE.md): ответы агента сначала проверяет владелец. */
    draftMode: z.strictObject({
      enabled: z.boolean(),
      minutes: z.number().int().min(5).max(120),
    }),
    /** Напоминания замолчавшему клиенту в личном чате (telegram/business-followups.ts). */
    followups: z.strictObject({ enabled: z.boolean() }),
    /** Предел скидки агента (builder/discount-limit.ts); `null` — скидок нет. */
    discount: discountRuleSchema.nullable(),
    // Переключатели каталога автоматизаций (builder/automations.ts).
    automations: z
      .object({
        lead_to_sheet: automationToggle,
        lead_to_manager: automationToggle.extend({
          options: z
            .object({ email: z.boolean(), telegram: z.boolean() })
            .partial()
            .strict()
            .optional(),
        }),
        daily_lead_summary: automationToggle,
      })
      .partial()
      .strict(),
  })
  .partial();

export const botPreviewBodySchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().trim().min(1).max(1000),
      }),
    )
    .min(1)
    .max(12)
    .refine((items) => items.at(-1)?.role === 'user', 'last message must be from the user'),
});

export const leadStatusBodySchema = z.object({ status: z.enum(['new', 'done']) });
/** 👍/👎 владельца ответу агента в «Диалогах»; `null` — снять оценку. */
export const messageRatingBodySchema = z.strictObject({
  rating: z.enum(['good', 'bad']).nullable(),
});

/** «Ответить самому»: ответ владельца клиенту; `clientMessageId` — против двойной отправки. */
/** «Черновик»: исправленный ответ владельца (docs/DRAFT_MODE.md, раздел 7). */
export const draftEditBodySchema = z.strictObject({
  content: z.string().trim().min(1).max(1000),
});

export const ownerReplyBodySchema = z.strictObject({
  content: z.string().trim().min(1).max(1000),
  clientMessageId: z.uuid(),
});

export const botMessageBodySchema = z.object({
  visitorId: z.string().regex(VISITOR_ID),
  conversationId: z.string().min(1).max(100).optional(),
  content: z.string().trim().min(1).max(1000),
});

export const botLeadBodySchema = z.object({
  visitorId: z.string().regex(VISITOR_ID),
  conversationId: z.string().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(80),
  contact: z.string().trim().min(3).max(120),
  question: z.string().trim().max(1000).default(''),
});
