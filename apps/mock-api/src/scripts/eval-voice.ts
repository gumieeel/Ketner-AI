/**
 * Внутренняя проверка голоса (docs/SKILLS_V4.md, 3.1; ai/speech.ts): вымышленная фраза, озвученная
 * синтезатором (fixtures/eval-voice/speak.mjs), → то же распознавание, что в боте → слова и числа.
 *
 *   OPENROUTER_API_KEY=... npm run eval:voice
 *   флаги: --split dev|holdout|all  --cases id1,id2  --failed  --max-usd 0.05  --dry
 *
 * Порог: числа верны во всех фразах; слова — в 90%.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { SPEECH_CAP_USD, createSpeech } from '../ai/speech.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';
import { startEval, type EvalGateway, type SpendGuard } from './eval-run.js';

export const VOICE_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../ai/fixtures/eval-voice',
);

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  voice: z.string(),
  /** Шум на фоне и скорость речи — как их добавил speak.mjs. */
  noise: z.number().optional(),
  tempo: z.number().optional(),
  say: z.string(),
  /** Числа фразы — цифрами, без пробелов. */
  numbers: z.array(z.number()),
  /** Части слов; подходят несколько — через `|`. */
  words: z.array(z.string()),
});
export type VoiceCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const voiceHoldoutLocked = () =>
  holdoutDigestOf(VOICE_FIXTURES) === lockedDigestOf(VOICE_FIXTURES);

export function loadVoiceSet(): VoiceCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): VoiceCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(VOICE_FIXTURES, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}
export const voiceAudio = (id: string): Buffer => readFileSync(join(VOICE_FIXTURES, `${id}.ogg`));

export interface VoiceEvalResult {
  id: string;
  split: VoiceCase['split'];
  numbersRight: boolean;
  misses: string[];
  heard: string;
}

const plain = (value: string) => value.toLowerCase().replaceAll('ё', 'е');

export function voiceMisses({ numbers, words }: VoiceCase, heard: string) {
  const found = (
    heard.replace(/(?<=\d)[ .,](?=\d{3}(?!\d))/gu, '').match(/\d+(?:[.,]\d+)?/gu) ?? []
  ).map((value) => Number(value.replace(',', '.')));
  const same = [...found].sort().join() === [...numbers].sort().join();
  return {
    numbersRight: same,
    misses: [
      ...(same
        ? []
        : [`числа: ${found.join(', ') || 'нет'} вместо ${numbers.join(', ') || 'нет'}`]),
      ...words
        .filter((word) => !word.split('|').some((item) => plain(heard).includes(plain(item))))
        .map((word) => `нет слова «${word}»`),
    ],
  };
}

export function voiceReport(results: VoiceEvalResult[], guard: SpendGuard): string {
  const lines = ['# Голос', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const count = (fits: (item: VoiceEvalResult) => boolean) => part.filter(fits).length;
    lines.push(
      `- ${split}: числа верны ${count((item) => item.numbersRight)}/${part.length}, ` +
        `вся фраза ${count((item) => item.misses.length === 0)}/${part.length}`,
    );
  }
  lines.push(`- потрачено $${guard.spent.toFixed(4)}`, '');
  for (const item of results) {
    if (item.split === 'dev' && item.misses.length > 0) {
      lines.push(`- **${item.id}**: ${item.misses.join('; ')} — «${item.heard}»`);
    }
  }
  return lines.join('\n');
}

const noGateway: EvalGateway = {
  stream: async () => {
    throw new Error('голосу шлюз не нужен');
  },
};

async function main() {
  if (!voiceHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  const run = await startEval('voice', noGateway);
  if (!run) return;
  const speech = createSpeech({ usage: null, guard: null });
  const results = await run.each(
    run.pick(loadVoiceSet()),
    async (item): Promise<VoiceEvalResult> => {
      const base = { id: item.id, split: item.split, heard: '' };
      if (run.dry) return { ...base, numbersRight: false, misses: ['без модели'] };
      if (!run.guard.reserve(SPEECH_CAP_USD)) {
        return { ...base, numbersRight: false, misses: ['лимит расходов'] };
      }
      const heard = await speech.hear(`eval-voice-${item.id}`, voiceAudio(item.id));
      run.guard.settle(SPEECH_CAP_USD, heard.costUsd, 'voice');
      return heard.ok
        ? { ...base, heard: heard.text, ...voiceMisses(item, heard.text) }
        : { ...base, numbersRight: false, misses: [`сбой: ${heard.reason}`] };
    },
    (result) => result.misses.length === 0,
    6,
  );
  console.log(voiceReport(results, run.guard));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
