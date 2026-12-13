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
