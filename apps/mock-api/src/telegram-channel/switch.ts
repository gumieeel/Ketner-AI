/**
 * Канал Telegram для клиентов бизнеса (docs/TELEGRAM_CHANNEL.md). Для всех выключен: адреса кабинета
 * отвечают 503, вебхук — 404. Открыть всем — правкой здесь и ревью, после пилота (раздел 12, шаг 5).
 */
export const TELEGRAM_CHANNEL_ENABLED = false;

/**
 * Пилот (решение владельца 03.12.2026, как пилот Google Таблиц): аккаунты, для которых канал работает
 * при выключенном `TELEGRAM_CHANNEL_ENABLED`. Проверка владельцем — docs/TELEGRAM_CHANNEL_PILOT.md.
 * Список живёт только на сервере. Выключить пилот — убрать аккаунт отсюда (сначала отключить бота).
 */
export const TELEGRAM_CHANNEL_PILOT_ACCOUNTS: readonly string[] = [
  // Владелец (тот же аккаунт, что был в пилоте Google Таблиц)
  'c4b78d88-6aee-4183-bd19-33a40e9ffece',
];

let override: boolean | null = null;

/** Только для тестов: включить или выключить канал; `null` — значение из кода. */
export function setTelegramChannelForTests(enabled: boolean | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('telegram channel switch cannot be changed in production');
  }
  override = enabled;
}

/** Канал открыт для всех (переключатель). */
export function telegramChannelEnabled(): boolean {
  return override ?? TELEGRAM_CHANNEL_ENABLED;
}

let pilotOverride: readonly string[] | null = null;

/** Только для тестов: свой список пилота; `null` — список из кода. */
export function setTelegramChannelPilotForTests(accounts: readonly string[] | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('telegram channel pilot cannot be changed in production');
  }
  pilotOverride = accounts;
}

function pilotAccounts(): readonly string[] {
  return pilotOverride ?? TELEGRAM_CHANNEL_PILOT_ACCOUNTS;
}

/** Канал для аккаунта: открыт для всех или аккаунт в пилоте. */
export function telegramChannelEnabledFor(userId: string | null | undefined): boolean {
  if (telegramChannelEnabled()) return true;
  return Boolean(userId) && pilotAccounts().includes(userId!);
}

/** Есть ли хоть кто-то, для кого канал работает (обход принятых сообщений). */
export function telegramChannelEnabledForAnyone(): boolean {
  return telegramChannelEnabled() || pilotAccounts().length > 0;
}
