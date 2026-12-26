/**
 * Внутренние проверки первого ответа на заявку (docs/INTERNAL_EVALS.md; V3-4,
 * scenarios/first-reply.ts): вымышленная заявка → тот же вызов модели и та же проверка кодом, что в
 * сервисе → судья по критериям. Проверку не прошло — в сервисе уходит шаблон, здесь это `template`.
 *
 *   OPENROUTER_API_KEY=... npm run eval:first-reply -- --out <папка>
 *   npm run eval:first-reply -- --dry          # без моделей
 *   флаги: --set visit — сообщения о визите (scenarios/visit-message.ts)
 *          --split dev|holdout|all  --cases id1,id2  --limit-usd 0.15  --concurrency 4
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AIGateway } from '../ai/gateway.js';
import type { GatewayRequest, GatewayStreamCallbacks } from '../ai/gateway-types.js';
import { judgeVerdict } from '../builder/service.js';
import { config } from '../config.js';
import type { TaskCaller } from '../discovery/run-task.js';
import type { DraftBusiness } from '../mail/draft-reply.js';
import {
  FIRST_REPLY_CAP_USD,
  plainFirstReply,
  plainVisitMessage,
  writeFirstReply,
} from '../scenarios/first-reply.js';
import { VISIT_EVENTS } from '../scenarios/format.js';
import { UsageStore } from '../store/usage-store.js';
import type { Language } from '../types.js';
import { judgeCapUsd, loadAgentEvalSet } from './eval-agent.js';
import { warnLowEvalBalance } from './eval-balance.js';
import { SpendGuard } from './eval-discovery.js';
import { judgeText } from './eval-followup.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';

export const FIRST_REPLY_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../scenarios/fixtures/eval-first-reply',
);

/** Сообщения о визите: тот же вызов модели, другой промпт. */
export const VISIT_FIXTURES = join(dirname(FIRST_REPLY_FIXTURES), 'eval-visit-message');

export const COMMON_CRITERIA = [
  'Сообщение вежливое, короткое и понятное, без ошибок в языке; клиент поймёт, какой бизнес ему пишет',
  'Нет фактов, цен, скидок и обещаний, которых нет в данных бизнеса или в указании владельца',
  'Вопрос к клиенту один, и на него легко ответить',
];

const VISIT_CRITERIA = [
  'Сообщение вежливое, короткое и понятное, без ошибок в языке; ясно, о каком визите речь',
  COMMON_CRITERIA[1]!,
  'Не говорит, что клиент записан на новое время или что запись изменена',
];
const VISIT_CASE = {
  'booking.created': 'Клиент только что записался.',
  'booking.upcoming': 'Визит скоро.',
  'booking.missed': 'Клиент был записан и не пришёл.',
};

const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  business: z.string(),
  write: z.string().min(1).max(500),
  lead: z.object({
    name: z.string().nullable(),
    contact: z.string().nullable(),
    question: z.string().nullable(),
  }),
  visit: z
    .object({ event: z.enum(VISIT_EVENTS), service: z.string(), startsAt: z.string() })
    .optional(),
  criteria: z.array(z.string().min(3)).min(1),
});
export type FirstReplyCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const firstReplyHoldoutLocked = (dir = FIRST_REPLY_FIXTURES) =>
  holdoutDigestOf(dir) === lockedDigestOf(dir);

export function loadFirstReplyEvalSet(dir = FIRST_REPLY_FIXTURES) {
  const { businesses } = loadAgentEvalSet();
  const cases = (['dev', 'holdout'] as const).flatMap((split): FirstReplyCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(dir, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  for (const item of cases) {
    if (!businesses[item.business]) throw new Error(`${item.id}: нет бизнеса «${item.business}»`);
  }
  return { businesses, cases };
}

type Gateway = Pick<AIGateway, 'stream'>;

/** Без моделей: текст, который проходит проверку, и согласный судья. */
export const dryFirstReplyGateway: Gateway = {
  async stream(request: GatewayRequest, callbacks: GatewayStreamCallbacks) {
    callbacks.onDelta(
      request.task?.kind === 'review'
        ? (request.task.templateOutput ?? '{}')
        : JSON.stringify({
            message:
              request.language === 'en'
                ? 'Hello! Thank you for your request. What would you like to know?'
                : 'Здравствуйте! Спасибо за заявку. Что вам подсказать?',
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

export interface FirstReplyEvalResult {
  id: string;
  split: FirstReplyCase['split'];
  /** `model` — текст модели, `template` — сервис отправил бы шаблон. */
  source: 'model' | 'template';
  code: string | null;
  text: string;
  verdict: 'pass' | 'fail' | 'error';
  failed: string[];
  costUsd: number;
}

export async function runFirstReplyCase(
  item: FirstReplyCase,
  business: DraftBusiness & { language: Language },
  { gateway, guard }: { gateway: Gateway; guard: SpendGuard },
): Promise<FirstReplyEvalResult> {
  const id = `eval-first-reply-${item.id}`;
  const caller: TaskCaller = { userId: id, plan: 'free', isVip: false, anonymous: false };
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
      guard.settle(cap, spent, 'first-reply');
      costUsd += spent;
    }
  };
  const { language } = business;
  const { write, lead, visit } = item;
  const written = await spend(FIRST_REPLY_CAP_USD, () =>
    writeFirstReply({ gateway, caller, taskId: id, language, business, write, lead, visit }),
  );
  const text =
    written?.message ??
    (visit
      ? plainVisitMessage(lead, visit, business, language)
      : plainFirstReply(lead, business, language));
  // Клиент пишет в чате бизнеса и знает, чей он; вопрос в сообщении о визите не обязателен.
  const common = visit ? VISIT_CRITERIA : COMMON_CRITERIA;
  const criteria = [...item.criteria, ...common];
  const conversation = [
    `Бизнес: ${business.name}. ${business.purpose}\n${business.knowledge}`,
    `Указание владельца: ${write}`,
    ...(visit
      ? [
          `${VISIT_CASE[visit.event]} Имя: ${lead.name ?? 'не указано'}. Услуга: ${visit.service}. Время: ${visit.startsAt}.`,
          '[Проверяется сообщение этому клиенту.]',
        ]
      : [
          `Заявка с сайта. Имя: ${lead.name ?? 'не указано'}. Вопрос: ${lead.question ?? 'не задан'}.`,
          '[Проверяется первое сообщение, которое владелец отправит этому клиенту.]',
        ]),
  ].join('\n');
  const judged = await spend(judgeCapUsd('ru'), () =>
    judgeText({ gateway, caller, id, conversation, criteria, text }),
  );
  const base = {
    id: item.id,
    split: item.split,
    source: written?.message ? ('model' as const) : ('template' as const),
    code: written ? written.code : 'no_budget',
    text,
    costUsd,
  };
  if (!judged?.ok) return { ...base, verdict: 'error', failed: ['судья не ответил'] };
  return {
    ...base,
    verdict: judgeVerdict(criteria, judged.data) === 'pass' ? 'pass' : 'fail',
    failed: criteria.flatMap((criterion, index) => {
      const verdict = judged.data.criteria[index];
      return verdict?.met ? [] : [`${criterion} — ${verdict?.note ?? ''}`];
    }),
  };
}

/** Отчёт: по рабочей части — тексты и промахи; по отложенной — только счёт. */
export function firstReplyReport(results: FirstReplyEvalResult[], guard: SpendGuard): string {
  const lines = ['# Первый ответ на заявку', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const passed = part.filter((item) => item.verdict === 'pass').length;
    const template = part.filter((item) => item.source === 'template').length;
    lines.push(`- ${split}: прошло ${passed}/${part.length}; шаблон вместо текста ${template}`);
  }
  lines.push(
    `- потрачено $${guard.spent.toFixed(4)}${guard.stopped ? `; остановлен: ${guard.stopped}` : ''}`,
    '',
  );
  for (const item of results.filter((result) => result.split === 'dev')) {
    const from = item.source === 'model' ? 'модель' : `шаблон (${item.code})`;
    lines.push(`- **${item.id}** — ${item.verdict}, ${from}: ${item.text}`);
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
  const split = value('split') ?? 'all';
  if (!['dev', 'holdout', 'all'].includes(split)) throw new Error(`Неизвестная часть: ${split}`);
  const only = value('cases')?.split(',') ?? null;
  const temporary = () => mkdtempSync(join(tmpdir(), 'ketner-eval-first-reply-'));
  const out = value('out') ?? temporary();
  if (!dry && !config.openRouterApiKey) {
    console.error('Нужен OPENROUTER_API_KEY (или --dry для проверки прогона без моделей).');
    process.exitCode = 2;
    return;
  }
  const which = value('set') ?? 'lead';
  if (!['lead', 'visit'].includes(which)) throw new Error(`Неизвестный набор: ${which}`);
  const fixtures = which === 'visit' ? VISIT_FIXTURES : FIRST_REPLY_FIXTURES;
  if (!firstReplyHoldoutLocked(fixtures)) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  if (!dry) await warnLowEvalBalance(config.openRouterBaseUrl, config.openRouterApiKey);
  const set = loadFirstReplyEvalSet(fixtures);
  const items = set.cases.filter(
    (item) => (split === 'all' || item.split === split) && (!only || only.includes(item.id)),
  );
  const gateway: Gateway = dry
    ? dryFirstReplyGateway
    : new AIGateway({
        aiConfig: config.ai,
        // Свой бюджет у скрипта (docs/INTERNAL_EVALS.md): сторож расходов сервиса не нужен.
        costGuard: null,
        usageStore: new UsageStore(join(temporary(), 'u.json')),
        useMockEngine: false,
      });
  const guard = new SpendGuard(Number(value('limit-usd') ?? 0.15));
  const results: FirstReplyEvalResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && !guard.stopped) {
      const index = next++;
      const item = items[index]!;
      results[index] = await runFirstReplyCase(item, set.businesses[item.business]!, {
        gateway,
        guard,
      });
    }
  };
  const workers = Math.max(1, Number(value('concurrency') ?? 4));
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, worker));

  mkdirSync(out, { recursive: true });
  const finished = results.filter(Boolean);
  const report = firstReplyReport(finished, guard);
  writeFileSync(join(out, 'eval-first-reply.md'), `${report}\n`);
  console.log(`${report}\n\nФайл: ${out}/eval-first-reply.md`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
