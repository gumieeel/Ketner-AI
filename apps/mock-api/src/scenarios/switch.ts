/**
 * Кому доступны сценарии (docs/CORE_V3.md, раздел 10.1): `SCENARIOS` в Render.
 *
 * - `off` (по умолчанию и при любом незнакомом значении) — никому;
 * - `pilot` — только аккаунтам из списка ниже;
 * - `on` — всем. Включать после раздела о формах и журнале в политике конфиденциальности.
 */

export type ScenariosMode = 'off' | 'pilot' | 'on';

/** Пилот: аккаунт владельца, как в пилотах почты, amoCRM и WhatsApp. */
export const SCENARIOS_PILOT_ACCOUNTS: readonly string[] = ['c4b78d88-6aee-4183-bd19-33a40e9ffece'];

export function scenariosMode(value = process.env.SCENARIOS): ScenariosMode {
  const mode = value?.trim().toLowerCase();
  return mode === 'pilot' || mode === 'on' ? mode : 'off';
}

export function scenariosEnabledFor(
  userId: string,
  mode: ScenariosMode = scenariosMode(),
  pilot: readonly string[] = SCENARIOS_PILOT_ACCOUNTS,
): boolean {
  return mode === 'on' || (mode === 'pilot' && pilot.includes(userId));
}
