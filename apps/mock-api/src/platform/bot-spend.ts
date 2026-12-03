/**
 * Расход агента для клиентов за день — суточный потолок `bot.dailyCapCredits` и «сегодня» в кабинете
 * (builder/bot-service.ts). Считается по журналу исполнений, а не по сообщениям диалогов: владелец
 * может удалить разговор (вместе с его сообщениями), а журнал при этом не меняется — удаление не
 * открывает потолок заново.
 *
 * Одно правило — в двух видах: функция для журнала в памяти и выражение SQL для Postgres; тест сверяет их.
 *
 * - Учитываются исполнения посетителей и событий (`COUNTED_TRIGGERS`): проба владельца (`manual`)
 *   платит бесплатный лимит и в потолок не входила.
 * - Расход исполнения: на тарифе (`output_meta.funding = 'tier'`) баланс не списывается, и потолок
 *   считается по стоимости ответа (`cost_usd`); иначе — по списанным кредитам (`credits_usd`).
 *   Ошибочные исполнения тоже входят: деньги на них потрачены.
 * - Ответы — засчитанные обращения тарифа за день (platform/request-count.ts): модель ответила
 *   посетителю. Заглушки без модели (потолок, режим заявок) ответами не считаются.
 */

import { COUNTED_TRIGGERS } from './request-count.js';

export interface SpendExecution {
  triggerKind: string;
  costUsd: number;
  creditsUsd: number;
  outputMeta: Record<string, unknown>;
}

/** Учитывается ли исполнение в расходе агента для клиентов. */
export function isCustomerExecution(execution: { triggerKind: string }): boolean {
  return (COUNTED_TRIGGERS as readonly string[]).includes(execution.triggerKind);
}

/** Расход исполнения для суточного потолка, $. */
export function capSpendUsd(execution: SpendExecution): number {
  return execution.outputMeta.funding === 'tier' ? execution.costUsd : execution.creditsUsd;
}

/** То же правило выражением SQL над строкой `executions`. */
export const CAP_SPEND_SQL = `CASE WHEN output_meta ->> 'funding' = 'tier' THEN cost_usd ELSE credits_usd END`;

/** Условие SQL: исполнение посетителя или события. */
export const CUSTOMER_EXECUTION_SQL = `trigger_kind IN (${COUNTED_TRIGGERS.map((kind) => `'${kind}'`).join(', ')})`;

/** Расход и ответы агента за период. */
export interface BotSpend {
  /** Засчитанные обращения (ответы модели посетителям). */
  replies: number;
  /** Расход для суточного потолка, $. */
  spendUsd: number;
}
