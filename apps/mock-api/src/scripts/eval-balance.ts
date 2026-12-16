/**
 * Остаток ключа проверок «ketner-evals» перед прогоном eval (docs/INTERNAL_EVALS.md, бюджет).
 * Ключ проверок в продакшене не держим (решение рецензента в #196) — смотрят сами скрипты: ключ,
 * которым идёт прогон, — `OPENROUTER_API_KEY` в окружении того, кто запускает.
 */
import { openRouterRemaining } from '../ops/runtime.js';

/** Меньше этого остатка, $, — предупреждение перед прогоном. */
export const EVAL_KEY_MIN_USD = 1;

/** Текст предупреждения или `null`, если остаток в порядке или его не узнать. */
export function evalBalanceWarning(remainingUsd: number | null): string | null {
  if (remainingUsd === null || remainingUsd >= EVAL_KEY_MIN_USD) return null;
  return (
    `Внимание: на ключе проверок осталось $${remainingUsd.toFixed(2)} (меньше $${EVAL_KEY_MIN_USD}). ` +
    'Прогон может оборваться на середине — пополните ключ или уменьшите --limit-usd.'
  );
}

/** Смотрит остаток ключа и печатает предупреждение. Ошибки сети не мешают прогону. */
export async function warnLowEvalBalance(
  baseUrl: string,
  apiKey: string | undefined,
  options: { fetchImpl?: typeof fetch; warn?: (message: string) => void } = {},
): Promise<number | null> {
  const remaining = await openRouterRemaining(baseUrl, apiKey, options.fetchImpl ?? fetch);
  const warning = evalBalanceWarning(remaining);
  if (warning) (options.warn ?? ((message: string) => console.warn(message)))(warning);
  return remaining;
}
