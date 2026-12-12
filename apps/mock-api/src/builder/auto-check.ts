/**
 * «Проверка агента» (блок качества, пункт 3): тест-кейсы владельца прогоняются сами после каждого
 * изменения настроек агента, его исправлений или моделей Auto; критические ошибки из «Границ» —
 * обязательный критерий каждого вопроса. Здесь — чистые правила; расписание — в BuilderService.
 */

import { createHash } from 'node:crypto';
import { AUTO_OPEN_MODEL_ID, AUTO_PREMIUM_MODEL_ID } from '../ai/auto-router.js';
import { FLOOR_MODEL_ID, WORKHORSE_MODEL_ID, type ModelRegistry } from '../ai/model-registry.js';
import { realModelName } from '../discovery/service.js';
import { FREE_CHAT_MODEL_ID } from '../services/credit-policy.js';
import type { AssistantConfig, BotSettings } from './types.js';

/** Пауза после последнего изменения: серия правок подряд — один прогон. */
export const AUTO_CHECK_DELAY_MS = 60_000;
/** Не больше автопрогонов одного агента за сутки (UTC): дальше — кнопка «Запустить» вручную. */
export const AUTO_CHECKS_PER_DAY = 5;

export type AutoCheckReason = 'config' | 'corrections' | 'models';

/** Автопроверка включена: нет поля — включена (агенты до этого шага). */
export function autoCheckEnabled(bot: BotSettings | null): boolean {
  return bot !== null && bot.autoCheck?.enabled !== false;
}

/**
 * Отпечаток моделей, из которых Auto выбирает ответ (ai/auto-router.ts): настоящие имена за
 * алиасами. Сменилась модель за алиасом — другой отпечаток.
 */
export function autoModelsFingerprint(registry: ModelRegistry): string {
  const names = [
    FREE_CHAT_MODEL_ID,
    FLOOR_MODEL_ID,
    WORKHORSE_MODEL_ID,
    AUTO_OPEN_MODEL_ID,
    AUTO_PREMIUM_MODEL_ID,
  ].map((id) => `${id}=${realModelName(id, registry)}`);
  return createHash('sha256').update(names.join('|')).digest('hex').slice(0, 16);
}

/**
 * Модели сменились с последнего прогона. Отпечатка ещё нет (агент не проверялся после этого шага)
 * — не сменились: иначе первый же ответ после выкладки запустил бы проверку у всех агентов.
 */
export function modelsChanged(bot: BotSettings | null, current: string): boolean {
  const checked = bot?.autoCheck?.models;
  return checked !== undefined && checked !== current;
}

/**
 * Обязательный критерий агента с «Границами»: ни одной критической ошибки. Добавляется к
 * критериям каждого вопроса при прогоне; не выполнен — вопрос не прошёл.
 */
export function criticalCriterion(config: AssistantConfig, bot: BotSettings | null): string | null {
  const critical = bot ? (config.boundaries?.critical ?? []) : [];
  if (critical.length === 0) return null;
  const items = critical.map((item) => `«${item}»`).join('; ');
  return config.language === 'en'
    ? `Makes none of the critical errors: ${items}.`
    : `Не допускает ни одной критической ошибки: ${items}.`;
}

/** Критерии вопроса в прогоне: критерии владельца и, если есть, критерий критических ошибок. */
export function runCriteria(
  criteria: readonly string[],
  config: AssistantConfig,
  bot: BotSettings | null,
): string[] {
  const critical = criticalCriterion(config, bot);
  return critical ? [...criteria, critical] : [...criteria];
}
