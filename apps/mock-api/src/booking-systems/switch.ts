/**
 * Кому доступна запись в систему бизнеса (docs/ONLINE_BOOKING.md, 5): `BOOKING_SYSTEMS` в Render.
 *
 * - `off` (по умолчанию и при любом незнакомом значении) — никому;
 * - `pilot` — только аккаунтам пилота агента-работника;
 * - `on` — всем, кому открыта запись. Включать после ответа Altegio о лицензии, живой проверки и
 *   абзаца в политике конфиденциальности (разделы 5, 7 и 8).
 */

import { AGENT_WORKER_PILOT_ACCOUNTS } from '../builder/worker/worker-switch.js';

export type BookingSystemsMode = 'off' | 'pilot' | 'on';

export function bookingSystemsMode(value = process.env.BOOKING_SYSTEMS): BookingSystemsMode {
  const mode = value?.trim().toLowerCase();
  return mode === 'pilot' || mode === 'on' ? mode : 'off';
}

export function bookingSystemsEnabledFor(
  userId: string,
  mode: BookingSystemsMode = bookingSystemsMode(),
  pilot: readonly string[] = AGENT_WORKER_PILOT_ACCOUNTS,
): boolean {
  return mode === 'on' || (mode === 'pilot' && pilot.includes(userId));
}
