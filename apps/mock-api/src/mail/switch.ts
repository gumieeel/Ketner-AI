/**
 * Кому доступна почта (docs/PRODUCT_V2.md, 2.3). Нужны оба условия:
 *
 * - `MAIL_INBOX_ENABLED` = `on` в Render — общий выключатель, по умолчанию выключено;
 * - раздел открыт всем или аккаунт в пилоте. Открытие всем — отдельный PR после раздела о почте в
 *   политике конфиденциальности (решение владельца 19.12.2026).
 */

/** Почта открыта всем. */
export const MAIL_INBOX_OPEN = false;

/** Пилот: аккаунт владельца, как в пилотах Telegram, Google и WhatsApp. */
export const MAIL_INBOX_PILOT_ACCOUNTS: readonly string[] = [
  'c4b78d88-6aee-4183-bd19-33a40e9ffece',
];

let pilotOverride: readonly string[] | null = null;

/** Только для тестов: свой список пилота; `null` — список из кода. */
export function setMailInboxPilotForTests(accounts: readonly string[] | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('mail inbox pilot cannot be changed in production');
  }
  pilotOverride = accounts;
}

/** Общий выключатель: читать ящики и разбирать письма хоть кому-то. */
export function mailInboxEnabled(value = process.env.MAIL_INBOX_ENABLED): boolean {
  return value?.trim().toLowerCase() === 'on';
}

export function mailInboxEnabledFor(userId: string): boolean {
  if (!mailInboxEnabled()) return false;
  return MAIL_INBOX_OPEN || (pilotOverride ?? MAIL_INBOX_PILOT_ACCOUNTS).includes(userId);
}
