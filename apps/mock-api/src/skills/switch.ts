/**
 * Кому доступны умения (docs/SKILLS_V4.md, 1.4): `SKILLS` в Render, как у сценариев.
 *
 * - `off` (по умолчанию и при любом незнакомом значении) — никому;
 * - `pilot` — только аккаунтам пилота сценариев;
 * - `on` — всем. Включать после разделов о сделках и суммах в политике конфиденциальности.
 */

import {
  SCENARIOS_PILOT_ACCOUNTS,
  scenariosMode,
  type ScenariosMode,
} from '../scenarios/switch.js';

export const skillsMode = (value = process.env.SKILLS): ScenariosMode =>
  scenariosMode(value ?? 'off');

export const skillsEnabledFor = (
  userId: string,
  mode: ScenariosMode = skillsMode(),
  pilot: readonly string[] = SCENARIOS_PILOT_ACCOUNTS,
): boolean => mode === 'on' || (mode === 'pilot' && pilot.includes(userId));
