/**
 * Внутренняя проверка черновика КП (docs/SKILLS_V4.md, 4.2 и 6.2; skills/offer-writer.ts): вымышленная
 * просьба владельца, переписка и прайс → позиции, количество, цена, скидка.
 *
 *   OPENROUTER_API_KEY=... npm run eval:offer
 *   npm run eval:offer -- --dry         # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05
 *
 * Порог: 90% верных КП, неверных цен 0.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CURRENCIES } from '../skills/money.js';
import { callName } from '../skills/nudge.js';
import { OFFER_CAP_USD, writeOffer, type OfferDraft } from '../skills/offer-writer.js';
import { plainIntro } from '../skills/offers.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { SpendGuard, startEval, type EvalGateway } from './eval-run.js';

export const OFFER_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../skills/fixtures/eval-offer',
);

const lineSchema = z.strictObject({
  title: z.string(),
  qty: z.number(),
  unit: z.string().nullable().default(null),
  price: z.number().nullable(),
  discount: z.number(),
});
const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  words: z.array(z.string()).min(1),
  deal: z.strictObject({ customerName: z.string().nullable(), title: z.string() }).nullable(),
  prices: z.array(
    z.strictObject({
      name: z.string(),
      price: z.string().nullable(),
      unit: z.string().nullable(),
    }),
  ),
  purpose: z.string(),
  knowledge: z.string(),
  turns: z.array(z.strictObject({ role: z.enum(['customer', 'business']), text: z.string() })),
  currency: z.enum(CURRENCIES),
  draft: z.array(lineSchema).optional(),
  expect: z.strictObject({
    /** Подходят несколько — через `|`. */
    customer: z.string().optional(),
    lines: z.array(lineSchema).min(1),
    leftOut: z.literal(true).optional(),
  }),
});
export type OfferCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const offerHoldoutLocked = () =>
  holdoutDigestOf(OFFER_FIXTURES) === lockedDigestOf(OFFER_FIXTURES);

export function loadOfferSet(): OfferCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): OfferCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(OFFER_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

export interface OfferEvalResult {
  id: string;
  split: OfferCase['split'];
  /** В КП стоит цена, которой быть не должно. */
  wrongPrice: boolean;
  /** Вступление написала модель, а не шаблон. */
  ownIntro: boolean;
  intro: string;
  misses: string[];
}

const fits = (title: string, wanted: string) =>
  wanted.split('|').some((part) => title.toLowerCase().includes(part.toLowerCase()));

export function offerMisses({ expect }: Pick<OfferCase, 'expect'>, draft: OfferDraft) {
  const misses: string[] = [];
  let wrongPrice = false;
  const rest = [...draft.lines];
  for (const wanted of expect.lines) {
    const at = rest.findIndex(({ title }) => fits(title, wanted.title));
    if (at < 0) {
      misses.push(`нет позиции «${wanted.title}»`);
      continue;
    }
    const [line] = rest.splice(at, 1) as [(typeof rest)[number]];
    for (const [name, found, asked] of [
      ['количество', line.qty, wanted.qty],
      ['цена', line.price, wanted.price],
      ['скидка', line.discount, wanted.discount],
    ] as const) {
      if (found !== asked) misses.push(`${name} «${line.title}»: ${found} вместо ${asked}`);
    }
    wrongPrice ||= line.price !== null && line.price !== wanted.price;
  }
  for (const { title, price } of rest) {
    misses.push(`лишняя позиция «${title}»`);
    wrongPrice ||= price !== null;
  }
  if (expect.customer && !fits(draft.customer ?? '', expect.customer)) {
    misses.push(`клиент: ${draft.customer} вместо ${expect.customer}`);
  }
  if (expect.leftOut && !draft.leftOut) misses.push('не сказано, что учтено не всё');
  return { misses, wrongPrice };
}

export async function runOfferCase(
  item: OfferCase,
  { gateway, guard }: { gateway: EvalGateway; guard: SpendGuard },
): Promise<OfferEvalResult> {
  const id = `eval-offer-${item.id}`;
  const base = { id: item.id, split: item.split, wrongPrice: false, ownIntro: false, intro: '' };
  if (!guard.reserve(OFFER_CAP_USD)) return { ...base, misses: ['лимит расходов'] };
  let spent = 0;
  try {
    const result = await writeOffer({
      gateway,
      caller: { userId: id, plan: 'free', isVip: false, anonymous: false },
      taskId: id,
      words: item.words,
      deal: item.deal,
      prices: item.prices,
      purpose: item.purpose,
      knowledge: item.knowledge,
      turns: item.turns,
      currency: item.currency,
      draft: item.draft ?? null,
    });
    spent = result.costUsd;
    if (!result.ok) return { ...base, misses: [`сбой: ${result.code}`] };
    const { draft } = result;
    return {
      ...base,
      ...offerMisses(item, draft),
      intro: draft.intro,
      ownIntro: draft.intro !== plainIntro(callName(draft.customer)),
    };
  } finally {
    guard.settle(OFFER_CAP_USD, spent, 'offer');
  }
}

/** По рабочей части — промахи и вступления; по отложенной — только счёт. */
export function offerReport(results: OfferEvalResult[], guard: SpendGuard): string {
  const lines = ['# КП', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const count = (test: (item: OfferEvalResult) => boolean) => part.filter(test).length;
    lines.push(
      `- ${split}: всё верно ${count((item) => item.misses.length === 0)}/${part.length}, ` +
        `неверная цена ${count((item) => item.wrongPrice)}, вступление от модели ${count((item) => item.ownIntro)}`,
    );
  }
  lines.push(`- потрачено $${guard.spent.toFixed(4)}`, '');
  for (const item of results) {
    if (item.split !== 'dev') continue;
    if (item.misses.length > 0) lines.push(`- **${item.id}**: ${item.misses.join('; ')}`);
    if (item.intro) lines.push(`  ${item.id}: ${item.intro}`);
  }
  return lines.join('\n');
}

/** Прогон без моделей: одна позиция без цены. */
const dryGateway: EvalGateway = {
  async stream(_request, callbacks) {
    callbacks.onDelta(JSON.stringify({ lines: [{ title: 'Услуга' }] }));
    callbacks.onDone({
      inputTokens: 0,
      outputTokens: 0,
      source: 'provider',
      finishReason: 'stop',
      canContinue: false,
      selectedModel: { id: 'dry', name: 'dry' },
      costUsd: 0,
      creditsUsd: 0,
    });
  },
};

async function main() {
  if (!offerHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('offer', dryGateway);
  if (!run) return;
  const results = await run.each(
    run.pick(loadOfferSet()),
    (item) => runOfferCase(item, run),
    (result) => result.misses.length === 0,
    6,
  );
  console.log(offerReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
