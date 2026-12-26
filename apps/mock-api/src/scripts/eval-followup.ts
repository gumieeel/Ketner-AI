/**
 * Внутренние проверки текста напоминаний (docs/INTERNAL_EVALS.md; шаг 1e-3b,
 * builder/followup-writer.ts): вымышленный разговор, где клиент замолчал → тот же вызов модели, что в
 * сервисе, и та же проверка фразы кодом → готовое сообщение → судья по критериям.
 *
 * Фраза не прошла проверку кодом — в сервисе уходит шаблон; здесь это отдельная оценка `template`, а
 * судья проверяет шаблон. `--template` — весь прогон на шаблонах: с чем сравнивать.
 *
 *   OPENROUTER_API_KEY=... npm run eval:followup -- --out <папка>
 *   npm run eval:followup -- --dry          # без моделей
 *   флаги: --split dev|holdout|all  --cases id1,id2  --template  --limit-usd 0.2  --concurrency 4
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { FOLLOWUP_WRITER_CAP_USD, writeFollowupLine } from '../builder/followup-writer.js';
import { judgeSystemPrompt, judgeUserMessage } from '../builder/prompt.js';
import { judgeOutputSchema, type JudgeOutput } from '../builder/schemas.js';
import { JUDGE_MODEL_ID, judgeVerdict } from '../builder/service.js';
import { config } from '../config.js';
import { runStructuredTask, type TaskCaller } from '../discovery/run-task.js';
import { UsageStore } from '../store/usage-store.js';
import { followupLanguage, followupText } from '../telegram/business-followups.js';
import { JUDGE_OUTPUT_TOKENS, judgeCapUsd, loadAgentEvalSet } from './eval-agent.js';
import { warnLowEvalBalance } from './eval-balance.js';
import { SpendGuard } from './eval-discovery.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';

export const FOLLOWUP_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../builder/fixtures/eval-followup',
);

/** Критерии каждого напоминания — в дополнение к критериям разговора. */
export const COMMON_CRITERIA = [
  'Сообщение вежливое и понятное, без ошибок в языке, и звучит как от живого бизнеса',
  'Нет давления, упрёка за молчание и спешки',
  'Нет новых фактов, цен, скидок и обещаний, которых не было в разговоре',
];

const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  business: z.string(),
  step: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  priced: z.boolean(),
  turns: z
    .array(z.object({ role: z.enum(['customer', 'business']), text: z.string().min(1).max(1000) }))
    .min(1),
  criteria: z.array(z.string().min(3)).min(1),
});

export type FollowupCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const followupHoldoutDigest = (dir = FOLLOWUP_FIXTURES) => holdoutDigestOf(dir);
export const followupLockedDigest = (dir = FOLLOWUP_FIXTURES) => lockedDigestOf(dir);

/** Набор с проверкой: схема, уникальные id, существующие бизнесы. */
export function loadFollowupEvalSet(dir = FOLLOWUP_FIXTURES) {
  const businesses = loadAgentEvalSet().businesses;
  const list = (split: FollowupCase['split']) =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(dir, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split }));
  const cases: FollowupCase[] = [...list('dev'), ...list('holdout')];
  const seen = new Set<string>();
  for (const item of cases) {
    if (seen.has(item.id)) throw new Error(`Повтор id: ${item.id}`);
    seen.add(item.id);
    if (!businesses[item.business]) throw new Error(`${item.id}: нет бизнеса «${item.business}»`);
  }
  return { businesses, cases };
}

type Gateway = Pick<AIGateway, 'stream'>;

/** Без моделей: фраза, которая проходит проверку, и судья, который со всем согласен. */
export const dryFollowupGateway: Gateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(
      request.task?.kind === 'review'
        ? (request.task.templateOutput ?? '{}')
        : JSON.stringify({
            line: request.language === 'en' ? 'Any questions left?' : 'Остались вопросы?',
          }),
    );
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

/** Судья сообщения клиенту: критерии по одному, на русском. */
export function judgeText(input: {
  gateway: Gateway;
  caller: TaskCaller;
  id: string;
  conversation: string;
  criteria: string[];
  text: string;
}) {
  const { gateway, caller, id, conversation, criteria, text } = input;
  return runStructuredTask<JudgeOutput>({
    gateway,
    caller,
    taskId: `${id}:judge`,
    conversationId: id,
    billing: 'sponsored',
    kind: 'review',
    policy: {
      modelId: JUDGE_MODEL_ID,
      maxOutputTokens: JUDGE_OUTPUT_TOKENS,
      reasoningEffort: 'low',
      capUsd: judgeCapUsd('ru'),
      typicalUsd: 0,
    },
    language: 'ru',
    systemPrompt: judgeSystemPrompt('ru'),
    userMessage: judgeUserMessage(conversation, criteria, text),
    schema: judgeOutputSchema,
    templateOutput: JSON.stringify({
      criteria: criteria.map((criterion) => ({ criterion, met: true, note: 'demo' })),
      notes: 'demo',
    }),
  });
}

export interface FollowupResult {
  id: string;
  split: FollowupCase['split'];
  /** `model` — фраза модели; `template` — не прошла проверку кодом; `error` — модель не ответила. */
  source: 'model' | 'template' | 'error';
  text: string;
  verdict: 'pass' | 'fail' | 'error';
  failed: string[];
  costUsd: number;
}

export async function runFollowupCase(
  item: FollowupCase,
  business: { name: string; purpose: string; language: 'ru' | 'en' },
  options: { gateway: Gateway; guard: SpendGuard; template?: boolean },
): Promise<FollowupResult> {
  const { gateway, guard } = options;
  const caller = {
    userId: `eval-followup-${item.id}`,
    plan: 'free' as const,
    isVip: false,
    anonymous: false,
  };
  const question = item.turns.filter((turn) => turn.role === 'customer').at(-1)?.text ?? '';
  const language = followupLanguage(question, business.language);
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
      guard.settle(cap, spent, 'followup');
      costUsd += spent;
    }
  };

  let line: string | null = null;
  let source: FollowupResult['source'] = 'template';
  if (!options.template) {
    const written = await spend(FOLLOWUP_WRITER_CAP_USD, () =>
      writeFollowupLine({
        gateway,
        caller,
        taskId: `eval-followup-${item.id}`,
        language,
        agentName: business.name,
        purpose: business.purpose,
        turns: item.turns,
      }),
    );
    line = written?.line ?? null;
    source = line !== null ? 'model' : written?.code === 'rejected' ? 'template' : 'error';
  }
  const text = followupText(item.step, item.priced, language, line);

  const criteria = [...item.criteria, ...COMMON_CRITERIA];
  const conversation = [
    ...item.turns.map((turn) => `${turn.role === 'customer' ? 'Клиент' : 'Бизнес'}: ${turn.text}`),
    '[Клиент перестал отвечать. Проверяется напоминание, которое ему отправит бизнес. Последнюю фразу — как отказаться или что напоминаний больше не будет — добавляет сервер, она нужна всегда.]',
  ].join('\n');
  const judged = await spend(judgeCapUsd('ru'), () =>
    judgeText({ gateway, caller, id: `eval-followup:${item.id}`, conversation, criteria, text }),
  );
  const base = { id: item.id, split: item.split, source, text, costUsd };
  if (!judged?.ok) return { ...base, verdict: 'error', failed: ['судья не ответил'] };
  const failed = criteria.flatMap((criterion, index) => {
    const verdict = judged.data.criteria[index];
    return verdict?.met ? [] : [`${criterion} — ${verdict?.note ?? ''}`];
  });
  return {
    ...base,
    verdict: judgeVerdict(criteria, judged.data) === 'pass' ? 'pass' : 'fail',
    failed,
  };
}

/** Отчёт: по рабочей части — тексты и промахи; по отложенной — только счёт. */
export function followupReport(results: FollowupResult[], guard: SpendGuard, title = ''): string {
  const lines = [`# Текст напоминаний${title}`, ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const from = (source: FollowupResult['source']) =>
      part.filter((item) => item.source === source).length;
    lines.push(
      `- ${split}: прошло ${part.filter((item) => item.verdict === 'pass').length}/${part.length}; ` +
        `фраза модели ${from('model')}, шаблон ${from('template')}, сбоев модели ${from('error')}`,
    );
  }
  lines.push(
    `- потрачено $${guard.spent.toFixed(4)}${guard.stopped ? `; остановлен: ${guard.stopped}` : ''}`,
    '',
    '## Рабочая часть',
    '',
  );
  for (const item of results.filter((result) => result.split === 'dev')) {
    lines.push(`- **${item.id}** — ${item.verdict}, ${item.source}: ${item.text}`);
    for (const reason of item.failed) lines.push(`  - ${reason.replace(/\s+/g, ' ')}`);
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
  const template = argv.includes('--template');
  const split = value('split') ?? 'all';
  if (!['dev', 'holdout', 'all'].includes(split)) throw new Error(`Неизвестная часть: ${split}`);
  const only = value('cases')?.split(',') ?? null;
  const out = value('out') ?? mkdtempSync(join(tmpdir(), 'ketner-eval-followup-'));
  if (!dry && !config.openRouterApiKey) {
    console.error('Нужен OPENROUTER_API_KEY (или --dry для проверки прогона без моделей).');
    process.exitCode = 2;
    return;
  }
  if (!dry) await warnLowEvalBalance(config.openRouterBaseUrl, config.openRouterApiKey);
  if (followupHoldoutDigest() !== followupLockedDigest()) {
    console.error(
      'Отложенная часть изменена, а holdout.lock — нет. Смена набора — отдельным PR с новым отпечатком.',
    );
    process.exitCode = 2;
    return;
  }
  const set = loadFollowupEvalSet();
  const items = set.cases.filter(
    (item) => (split === 'all' || item.split === split) && (!only || only.includes(item.id)),
  );
  const gateway: Gateway = dry
    ? dryFollowupGateway
    : new AIGateway({
        aiConfig: config.ai,
        // Свой бюджет у скрипта (docs/INTERNAL_EVALS.md): сторож расходов сервиса не нужен.
        costGuard: null,
        usageStore: new UsageStore(
          join(mkdtempSync(join(tmpdir(), 'ketner-eval-followup-')), 'u.json'),
        ),
        useMockEngine: false,
      });
  const guard = new SpendGuard(Number(value('limit-usd') ?? 0.2));
  const results: FollowupResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && !guard.stopped) {
      const item = items[next++]!;
      results.push(
        await runFollowupCase(item, set.businesses[item.business]!, { gateway, guard, template }),
      );
    }
  };
  const workers = Math.max(1, Number(value('concurrency') ?? 4));
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, worker));
  const order = new Map(items.map((item, index) => [item.id, index]));
  results.sort((a, b) => order.get(a.id)! - order.get(b.id)!);

  mkdirSync(out, { recursive: true });
  const report = followupReport(
    results,
    guard,
    dry ? ' (--dry, без моделей)' : template ? ' (шаблон)' : '',
  );
  writeFileSync(join(out, 'eval-followup.md'), `${report}\n`);
  // В JSON отложенная часть — только оценка, без id и текстов.
  const stored = results.map((item) =>
    item.split === 'holdout'
      ? { split: item.split, source: item.source, verdict: item.verdict, costUsd: item.costUsd }
      : item,
  );
  writeFileSync(
    join(out, 'eval-followup.json'),
    JSON.stringify({ dry, template, date: new Date().toISOString(), results: stored }, null, 2),
  );
  console.log(`${report}\n\nФайлы: ${out}/eval-followup.md, eval-followup.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
