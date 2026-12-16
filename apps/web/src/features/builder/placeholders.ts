import type { AssistantConfig } from './api';

/**
 * Места заготовки, которые владелец заполняет своими данными: `[ЗАПОЛНИТЕ: цена]`,
 * `[FILL IN: price]`. То же правило, что на сервере (builder/starters.ts): пока они есть, агента
 * нельзя запустить.
 */
const PLACEHOLDER = /\[(?:ЗАПОЛНИТЕ|FILL IN)(?::[^\]\n]*)?\]/giu;

export function countPlaceholders(value: string): number {
  return value.match(PLACEHOLDER)?.length ?? 0;
}

/** Места во «Знаниях» и в остальных полях настроек. */
export function configPlaceholders(config: AssistantConfig): { knowledge: number; other: number } {
  const other = [
    config.name,
    config.purpose,
    config.instructions,
    ...config.examples.flatMap((item) => [item.input, item.output]),
    ...config.restrictions,
    ...(config.boundaries ? [...config.boundaries.handoff, ...config.boundaries.critical] : []),
  ].reduce((sum, value) => sum + countPlaceholders(value), 0);
  return { knowledge: countPlaceholders(config.knowledge), other };
}
