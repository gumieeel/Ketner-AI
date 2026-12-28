/**
 * Анализ v2 для всех (docs/ANALYSIS_V2.md, B7): промпт v2 у всех аккаунтов и гостей; модель поиска —
 * по режиму (model-policy.ts): по тарифу Claude Sonnet 5.5, без тарифа GPT-6 Luna. Пилот на одном аккаунте (B6-pilot) закончен,
 * список больше не нужен.
 *
 * Переключатель остаётся, как у product-switches.ts: константа в коде, без переменной окружения.
 * `false` возвращает прежний поиск (модель режима и прежние правила) — правкой кода и ревью.
 */

export const ANALYSIS_V2_ENABLED = true;

let override: boolean | null = null;

/** Только для тестов: включить или выключить анализ v2; `null` — значение из кода. */
export function setAnalysisV2ForTests(enabled: boolean | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('analysis v2 switch cannot be changed in production');
  }
  override = enabled;
}

/** Поиск возможностей идёт по анализу v2 (промпт v2). Одинаково для всех. */
export function analysisV2Enabled(): boolean {
  return override ?? ANALYSIS_V2_ENABLED;
}
