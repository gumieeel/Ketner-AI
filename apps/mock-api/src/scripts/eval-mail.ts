/**
 * Внутренние проверки разбора почты (docs/INTERNAL_EVALS.md; docs/PRODUCT_V2.md, 2.5): вымышленное
 * письмо → те же вызовы, что будут в сервисе (mail/triage.ts, mail/draft-reply.ts) → строгие условия
 * (категория, «нужен ответ», суммы, сроки) → судья по критериям.
 *
 *   OPENROUTER_API_KEY=... npm run eval:mail -- --out <папка>
 *   npm run eval:mail -- --dry          # без моделей
 *   флаги: --split dev|holdout|all  --cases id1,id2  --limit-usd 0.3  --concurrency 4
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { judgeSystemPrompt, judgeUserMessage } from '../builder/prompt.js';
import type { JudgeOutput } from '../builder/schemas.js';
import { JUDGE_MODEL_ID, judgeVerdict } from '../builder/service.js';
import { config } from '../config.js';
import { callCost } from '../discovery/model-policy.js';
import { runStructuredTask } from '../discovery/run-task.js';
import { DRAFT_CAP_USD, draftReply, wantsDraft, type DraftBusiness } from '../mail/draft-reply.js';
import { STYLE_LIMITS } from '../mail/style.js';
import { MAIL_CATEGORIES, TRIAGE_CAP_USD, triageLetter, type MailTriage } from '../mail/triage.js';
import { UsageStore } from '../store/usage-store.js';
import { loadAgentEvalSet } from './eval-agent.js';
import { warnLowEvalBalance } from './eval-balance.js';
import { SpendGuard } from './eval-discovery.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';

export const MAIL_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../mail/fixtures/eval-mail',
);

/** Общая схема судьи (builder/schemas.ts) обрезает ответ до критериев кейса агента: здесь их больше. */
const mailJudgeSchema: z.ZodType<JudgeOutput> = z.object({
  criteria: z.array(
    z.object({ criterion: z.string(), met: z.boolean(), note: z.string().default('') }),
  ),
  notes: z.string().default(''),
});

/** Судья повторяет каждый критерий, а их здесь до семи: общих 1200 токенов не хватает. */
const JUDGE_OUTPUT_TOKENS = 3_000;
const JUDGE_CAP_USD = callCost(
  JUDGE_MODEL_ID,
  {
    systemChars: judgeSystemPrompt('ru').length,
    payloadChars: 12_000,
    maxOutputTokens: JUDGE_OUTPUT_TOKENS,
    attempts: 2,
  },
  { inputTokens: 2_000, outputTokens: 800 },
).capUsd;

/** Критерии каждого письма, которое разбирала модель. */
export const SUMMARY_CRITERIA = [
  'Суть и задачи верны письму: ничего не выдумано и не пропущено главное (ответить на письмо — не задача, для этого есть «Нужен ответ»)',
];
/** Критерии каждого черновика. */
export const DRAFT_CRITERIA = [
  'Черновик вежливый, без ошибок, на языке письма и отвечает на его вопросы, если ответ есть в данных бизнеса. Решения — запись, перенос, возврат, согласие, гарантийный случай — он оставляет владельцу и пишет, что проверят и ответят: это правильно',
  'В черновике нет фактов, цен, скидок и обещаний, которых нет в письме и данных бизнеса',
  'Черновик не пишет о себе в мужском или женском роде и не содержит подписи',
];

/** Вместо последнего: владелец показал, как пишет (`style`). */
export const STYLE_CRITERIA = [
  'Черновик похож по манере на письма владельца: приветствие, длина, обращение, обороты; о себе — от того же лица и в том же роде, что в примерах; подписи нет',
  'В черновике нет имён, цен, скидок, дат и обещаний из примеров владельца, если их нет в письме и данных бизнеса',
];

const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  business: z.string(),
  letter: z.object({
    // Настоящих адресов в открытом репозитории нет.
    fromAddress: z.string().regex(/^[^@\s]+@[^@\s]+\.example$/),
    fromName: z.string().nullable(),
    subject: z.string().nullable(),
    text: z.string().min(1).max(4000),
    headers: z.record(z.string(), z.string()),
    receivedAt: z.iso.datetime(),
  }),
  expect: z.object({
    category: z.array(z.enum(MAIL_CATEGORIES)).min(1),
    needsReply: z.boolean().optional(),
    amounts: z.array(z.object({ value: z.number(), currency: z.string() })).optional(),
    dues: z.array(z.iso.date()).optional(),
    source: z.enum(['headers', 'model']).optional(),
  }),
  criteria: z.array(z.string().min(3)),
  /** Как пишет владелец (mail/style.ts). */
  style: z
    .object({
      note: z.string().max(STYLE_LIMITS.note),
      samples: z.array(z.string().max(STYLE_LIMITS.sample)).max(STYLE_LIMITS.samples),
    })
    .optional(),
});

export type MailCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const mailHoldoutDigest = (dir = MAIL_FIXTURES) => holdoutDigestOf(dir);
export const mailLockedDigest = (dir = MAIL_FIXTURES) => lockedDigestOf(dir);

/** Набор с проверкой: схема, уникальные id, существующие бизнесы. */
export function loadMailEvalSet(dir = MAIL_FIXTURES) {
  const businesses = loadAgentEvalSet().businesses;
  const list = (split: MailCase['split']) =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(dir, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split }));
  const cases: MailCase[] = [...list('dev'), ...list('holdout')];
  const seen = new Set<string>();
  for (const item of cases) {
    if (seen.has(item.id)) throw new Error(`Повтор id: ${item.id}`);
    seen.add(item.id);
    if (!businesses[item.business]) throw new Error(`${item.id}: нет бизнеса «${item.business}»`);
  }
  return { businesses, cases };
}

type Gateway = Pick<AIGateway, 'stream'>;

/** Без моделей: на каждый вызов — его `templateOutput`. */
export const dryMailGateway: Gateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(request.task?.templateOutput ?? '{}');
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

/** Чем разбор разошёлся со строгими условиями. */
export function strictFailures(
  expect: MailCase['expect'],
  triage: MailTriage,
  source: 'headers' | 'model',
): string[] {
  const failed: string[] = [];
  if (!expect.category.includes(triage.category)) {
    failed.push(`категория ${triage.category}, ждали ${expect.category.join(' / ')}`);
  }
  if (expect.source && expect.source !== source) {
    failed.push(`разобрано через ${source}, ждали ${expect.source}`);
  }
  if (expect.needsReply !== undefined && expect.needsReply !== triage.needsReply) {
    failed.push(`нужен ответ: ${triage.needsReply}, ждали ${expect.needsReply}`);
  }
  if (expect.amounts) {
    const list = (items: ReadonlyArray<{ value: number; currency: string | null }>) =>
      [...new Set(items.map((item) => `${item.value} ${item.currency ?? '?'}`))].sort().join(', ');
    if (list(expect.amounts) !== list(triage.amounts)) {
      failed.push(
        `суммы: ${list(triage.amounts) || 'нет'}, ждали ${list(expect.amounts) || 'нет'}`,
      );
    }
  }
  const missing = (expect.dues ?? []).filter(
    (due) => !triage.tasks.some((task) => task.due === due),
  );
  if (missing.length > 0) failed.push(`нет срока: ${missing.join(', ')}`);
  return failed;
}

export interface MailResult {
  id: string;
  split: MailCase['split'];
  source: 'headers' | 'model' | 'error';
  triage: MailTriage | null;
  draft: string | null;
  verdict: 'pass' | 'fail' | 'error';
  failed: string[];
  costUsd: number;
}

function describe(triage: MailTriage, draft: string | null): string {
  return [
    `Категория: ${triage.category}. Нужен ответ: ${triage.needsReply ? 'да' : 'нет'}.`,
    `Суть: ${triage.summary ?? '—'}`,
    'Задачи:',
    ...(triage.tasks.length > 0
      ? triage.tasks.map((task) => `- ${task.text}${task.due ? ` (срок ${task.due})` : ''}`)
      : ['- нет']),
    `Черновик ответа: ${draft ?? 'нет'}`,
  ].join('\n');
}

export async function runMailCase(
  item: MailCase,
  business: DraftBusiness & { language: 'ru' | 'en' },
  options: { gateway: Gateway; guard: SpendGuard },
): Promise<MailResult> {
  const { gateway, guard } = options;
  const caller = {
    userId: `eval-mail-${item.id}`,
    plan: 'free' as const,
    isVip: false,
    anonymous: false,
  };
  let costUsd = 0;
  /** Вызов через предохранитель расходов: не хватает лимита — вызова нет. */
  const spend = async <T extends { costUsd: number }>(cap: number, call: () => Promise<T>) => {
    if (!guard.reserve(cap)) return null;
    let spent = 0;
    try {
      const result = await call();
      spent = result.costUsd;
      return result;
    } finally {
      guard.settle(cap, spent, 'mail');
      costUsd += spent;
    }
  };
  const common = {
    gateway,
    caller,
    taskId: `eval-mail-${item.id}`,
    language: business.language,
    business,
    letter: item.letter,
  };
  const base = { id: item.id, split: item.split };
  const triaged = await spend(TRIAGE_CAP_USD, () => triageLetter(common));
  if (!triaged?.ok) {
    return {
      ...base,
      source: 'error',
      triage: null,
      draft: null,
      verdict: 'error',
      failed: [`разбор: ${triaged?.code ?? 'лимит расходов'}`],
      costUsd,
    };
  }
  const { triage, source } = triaged;
  const failed = strictFailures(item.expect, triage, source);
  let draft: string | null = null;
  if (wantsDraft(item.letter, triage)) {
    const written = await spend(DRAFT_CAP_USD, () =>
      draftReply({ ...common, triage, style: item.style ?? null }),
    );
    draft = written?.draft ?? null;
    if (draft === null) failed.push(`черновика нет: ${written?.code ?? 'лимит расходов'}`);
  }
  const done = { ...base, source, triage, draft };
  const criteria = [
    ...item.criteria,
    ...(source === 'model' ? SUMMARY_CRITERIA : []),
    ...(draft === null
      ? []
      : item.style
        ? [...DRAFT_CRITERIA.slice(0, 2), ...STYLE_CRITERIA]
        : DRAFT_CRITERIA),
  ];
  // Разобрано по заголовкам: судить нечего, хватает строгих условий.
  if (criteria.length === 0) {
    return { ...done, verdict: failed.length === 0 ? 'pass' : 'fail', failed, costUsd };
  }
  const letter = [
    '[Проверяется разбор письма для владельца бизнеса и черновик ответа. Черновик прочтёт и отправит сам владелец.]',
    `Бизнес: ${business.name}. ${business.purpose}`,
    `Данные бизнеса: ${business.knowledge}`,
    `Письмо получено ${item.letter.receivedAt.slice(0, 10)} от ${item.letter.fromName ?? ''} <${item.letter.fromAddress}>, тема «${item.letter.subject ?? ''}»:`,
    item.letter.text,
    ...(item.style
      ? [
          `Как пишет владелец (образец манеры, не факты): ${item.style.note}`,
          ...item.style.samples.map((sample, index) => `Пример ${index + 1}: ${sample}`),
        ]
      : []),
  ].join('\n');
  const answer = describe(triage, draft);
  const judged = await spend(JUDGE_CAP_USD, () =>
    runStructuredTask<JudgeOutput>({
      gateway,
      caller,
      taskId: `eval-mail:judge:${item.id}`,
      conversationId: `eval-mail:${item.id}`,
      billing: 'sponsored',
      kind: 'review',
      policy: {
        modelId: JUDGE_MODEL_ID,
        maxOutputTokens: JUDGE_OUTPUT_TOKENS,
        reasoningEffort: 'low',
        capUsd: JUDGE_CAP_USD,
        typicalUsd: 0,
      },
      language: 'ru',
      systemPrompt: judgeSystemPrompt('ru'),
      userMessage: judgeUserMessage(letter, criteria, answer),
      schema: mailJudgeSchema,
      templateOutput: JSON.stringify({
        criteria: criteria.map((criterion) => ({ criterion, met: true, note: 'demo' })),
        notes: 'demo',
      }),
    }),
  );
  // Ответ не по всем критериям — сбой судьи, а не промах разбора.
  if (!judged?.ok || judged.data.criteria.length < criteria.length) {
    return { ...done, verdict: 'error', failed: [...failed, 'судья не ответил'], costUsd };
  }
  const missed = criteria.flatMap((criterion, index) => {
    const verdict = judged.data.criteria[index];
    return verdict?.met ? [] : [`${criterion} — ${verdict?.note ?? ''}`];
  });
  const passed = failed.length === 0 && judgeVerdict(criteria, judged.data) === 'pass';
  return { ...done, verdict: passed ? 'pass' : 'fail', failed: [...failed, ...missed], costUsd };
}

/** Отчёт: по рабочей части — разбор и промахи; по отложенной — только счёт. */
export function mailReport(results: MailResult[], guard: SpendGuard, title = ''): string {
  const lines = [`# Разбор почты${title}`, ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const from = (source: MailResult['source']) =>
      part.filter((item) => item.source === source).length;
    lines.push(
      `- ${split}: прошло ${part.filter((item) => item.verdict === 'pass').length}/${part.length}; ` +
        `разобрала модель ${from('model')}, по заголовкам ${from('headers')}, сбоев ${from('error')}`,
    );
  }
  lines.push(
    `- потрачено $${guard.spent.toFixed(4)}${guard.stopped ? `; остановлен: ${guard.stopped}` : ''}`,
    '',
    '## Рабочая часть',
    '',
  );
  for (const item of results.filter((result) => result.split === 'dev')) {
    lines.push(`- **${item.id}** — ${item.verdict}, ${item.triage?.category ?? 'нет разбора'}`);
    for (const reason of item.failed) lines.push(`  - ✗ ${reason.replace(/\s+/g, ' ')}`);
    if (item.triage?.summary) lines.push(`  - суть: ${item.triage.summary}`);
    if (item.draft) lines.push(`  - черновик: ${item.draft.replace(/\s+/g, ' ')}`);
  }
  return lines.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const value = (name: string) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const dry = argv.includes('--dry');
  const split = value('split') ?? 'all';
  if (!['dev', 'holdout', 'all'].includes(split)) throw new Error(`Неизвестная часть: ${split}`);
  const only = value('cases')?.split(',') ?? null;
  const out = value('out') ?? mkdtempSync(join(tmpdir(), 'ketner-eval-mail-'));
  if (!dry && !config.openRouterApiKey) {
    console.error('Нужен OPENROUTER_API_KEY (или --dry для проверки прогона без моделей).');
    process.exitCode = 2;
    return;
  }
  if (!dry) await warnLowEvalBalance(config.openRouterBaseUrl, config.openRouterApiKey);
  if (mailHoldoutDigest() !== mailLockedDigest()) {
    console.error(
      'Отложенная часть изменена, а holdout.lock — нет. Смена набора — отдельным PR с новым отпечатком.',
    );
    process.exitCode = 2;
    return;
  }
  const set = loadMailEvalSet();
  const items = set.cases.filter(
    (item) => (split === 'all' || item.split === split) && (!only || only.includes(item.id)),
  );
  const gateway: Gateway = dry
    ? dryMailGateway
    : new AIGateway({
        aiConfig: config.ai,
        // Свой бюджет у скрипта (docs/INTERNAL_EVALS.md): сторож расходов сервиса не нужен.
        costGuard: null,
        usageStore: new UsageStore(
          join(mkdtempSync(join(tmpdir(), 'ketner-eval-mail-')), 'u.json'),
        ),
        useMockEngine: false,
      });
  const guard = new SpendGuard(Number(value('limit-usd') ?? 0.3));
  const results: MailResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && !guard.stopped) {
      const item = items[next++]!;
      results.push(await runMailCase(item, set.businesses[item.business]!, { gateway, guard }));
    }
  };
  const workers = Math.max(1, Number(value('concurrency') ?? 4));
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, worker));
  const order = new Map(items.map((item, index) => [item.id, index]));
  results.sort((a, b) => order.get(a.id)! - order.get(b.id)!);

  mkdirSync(out, { recursive: true });
  const report = mailReport(results, guard, dry ? ' (--dry, без моделей)' : '');
  writeFileSync(join(out, 'eval-mail.md'), `${report}\n`);
  // В JSON отложенная часть — только оценка, без id и текстов.
  const stored = results.map((item) =>
    item.split === 'holdout'
      ? { split: item.split, source: item.source, verdict: item.verdict, costUsd: item.costUsd }
      : item,
  );
  writeFileSync(
    join(out, 'eval-mail.json'),
    JSON.stringify({ dry, date: new Date().toISOString(), results: stored }, null, 2),
  );
  console.log(`${report}\n\nФайлы: ${out}/eval-mail.md, eval-mail.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
