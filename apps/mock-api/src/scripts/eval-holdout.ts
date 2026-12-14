/**
 * Отложенные части наборов внутренних проверок (docs/INTERNAL_EVALS.md): на них не настраивают
 * промпты и модели. Файл части заперт отпечатком: правка без нового `holdout.lock` роняет тест, и
 * смена набора видна в ревью отдельной строкой.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Отпечаток по содержимому JSON, а не по байтам: форматирование его не меняет. */
export function holdoutDigestOf(dir: string, file = 'holdout.json'): string {
  const parsed: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  return createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
}

export function lockedDigestOf(dir: string): string {
  return readFileSync(join(dir, 'holdout.lock'), 'utf8').trim().split(/\s+/)[0] ?? '';
}
