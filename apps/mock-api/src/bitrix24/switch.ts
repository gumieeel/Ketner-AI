/**
 * Кому доступен Bitrix24 (docs/BITRIX24.md, 6): `BITRIX24` в Render.
 *
 * - `off` (по умолчанию и при любом незнакомом значении) — никому;
 * - `pilot` — только аккаунтам пилота сценариев;
 * - `on` — всем, кому открыты сценарии. Включать после проверки на живом Bitrix24 (раздел 7).
 */

import { SCENARIOS_PILOT_ACCOUNTS } from '../scenarios/switch.js';

export type Bitrix24Mode = 'off' | 'pilot' | 'on';

export function bitrix24Mode(value = process.env.BITRIX24): Bitrix24Mode {
  const mode = value?.trim().toLowerCase();
  return mode === 'pilot' || mode === 'on' ? mode : 'off';
}

export function bitrix24EnabledFor(
  userId: string,
  mode: Bitrix24Mode = bitrix24Mode(),
  pilot: readonly string[] = SCENARIOS_PILOT_ACCOUNTS,
): boolean {
  return mode === 'on' || (mode === 'pilot' && pilot.includes(userId));
}
