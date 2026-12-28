/**
 * Озвучить вымышленные фразы набора `eval:voice` и сохранить как у Telegram: OGG, Opus, моно.
 * Нужен один раз, когда добавлен пример. Платит ключ проверок: около $0.001 за фразу — в SPEND.md.
 *
 *   OPENROUTER_API_KEY=... node speak.mjs id1 id2     (нужен ffmpeg)
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ids = process.argv.slice(2);
const cases = ['dev', 'holdout']
  .flatMap((split) => JSON.parse(readFileSync(join(here, `${split}.json`), 'utf8')))
  .filter(({ id }) => ids.includes(id));

for (const { id, voice, say, noise, tempo = 1 } of cases) {
  const response = await fetch('https://openrouter.ai/api/v1/audio/speech', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'google/gemini-3.8-flash-lite-tts',
      input: say,
      voice,
      response_format: 'pcm',
    }),
  });
  if (!response.ok) throw new Error(`${id}: ${response.status}`);
  const filter = noise
    ? [
        '-filter_complex',
        `[0]atempo=${tempo}[v];anoisesrc=color=pink:amplitude=${noise}:sample_rate=24000:seed=7[n];[v][n]amix=inputs=2:duration=first:normalize=0`,
      ]
    : ['-af', `atempo=${tempo}`];
  const input = ['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', '-'];
  const output = ['-c:a', 'libopus', '-b:a', '16k', '-ac', '1', '-map_metadata', '-1'];
  const args = [
    '-y',
    '-loglevel',
    'error',
    ...input,
    ...filter,
    ...output,
    join(here, `${id}.ogg`),
  ];
  const done = spawnSync('ffmpeg', args, { input: Buffer.from(await response.arrayBuffer()) });
  if (done.status !== 0) throw new Error(`${id}: ${done.stderr}`);
  console.log(id);
}
