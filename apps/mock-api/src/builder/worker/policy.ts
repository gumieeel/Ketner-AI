/**
 * Настройки агента-работника → требования одобрения (docs/AGENT_WORKER_V1.md, 6). Риск каждого
 * действия считает platform/risk.ts; настройки владельца только ужесточают (`alwaysApprove`) или
 * выдают заранее данное разрешение (`standingPermissions`) там, где риск это допускает.
 */

import { approvalRequirement, type ActionId, type ApprovalPolicy } from '../../platform/risk.js';
import type { WorkerSettings } from './settings.js';

const HOUR = 3_600_000;

/** Действия агента-работника в разговоре. */
export const WORKER_ACTIONS = [
  'calendar.read_availability',
  'booking.create',
  'booking.change',
  'booking.request',
  'catalog.read',
] as const satisfies readonly ActionId[];

export function workerApprovalPolicy(
  settings: Pick<WorkerSettings, 'confirm' | 'reminders'>,
): ApprovalPolicy {
  return {
    alwaysApprove: settings.confirm.create === 'owner' ? ['booking.create'] : [],
    standingPermissions: [
      ...(settings.confirm.change === 'owner' ? [] : ['booking.change']),
      ...(settings.reminders.enabled ? ['booking.reminder'] : []),
    ],
  };
}

/**
 * Перенос или отмена этой записи сейчас — сами или ждут владельца. `auto_before`: разрешение
 * действует, пока до начала записи больше `changeBeforeHours` часов.
 */
export function changeNeedsOwner(
  settings: Pick<WorkerSettings, 'confirm' | 'reminders'>,
  startsAt: number,
  now: number,
): boolean {
  if (approvalRequirement('booking.change', workerApprovalPolicy(settings)) !== 'none') return true;
  if (settings.confirm.change === 'auto_before') {
    return startsAt - now <= settings.confirm.changeBeforeHours * HOUR;
  }
  return false;
}

/** Создание записи ждёт владельца (настройка «подтверждать каждую запись»). */
export function createNeedsOwner(settings: Pick<WorkerSettings, 'confirm' | 'reminders'>): boolean {
  return approvalRequirement('booking.create', workerApprovalPolicy(settings)) !== 'none';
}

/** Сколько время держится за клиентом, пока владелец решает (6.1, 6.2). */
const DECISION_HOLD_MS = 2 * HOUR;
/** Меньше этого на решение — изменение не принимается, его делает человек (6.2). */
export const MIN_DECISION_MS = 15 * 60_000;

/**
 * Срок решения владельца: `now + 2 часа`, но для новой записи — не позже чем за час до начала, для
 * переноса и отмены — за 30 минут. Меньше 15 минут на решение — null: ждать некогда.
 */
export function decisionUntil(
  kind: 'create' | 'change',
  startsAt: number,
  now: number,
): number | null {
  const until = Math.min(
    now + DECISION_HOLD_MS,
    startsAt - (kind === 'create' ? HOUR : 30 * 60_000),
  );
  return until - now >= MIN_DECISION_MS ? until : null;
}
