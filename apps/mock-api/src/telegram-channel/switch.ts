/**
 * Канал Telegram для клиентов бизнеса (docs/TELEGRAM_CHANNEL.md). Выключено: пока нет приёма
 * сообщений (вебхук — следующий PR), адреса подключения отвечают 503. Включить — правкой здесь и
 * ревью, после пилота на аккаунте владельца (раздел 12, шаг 5).
 */
export const TELEGRAM_CHANNEL_ENABLED = false;

let override: boolean | null = null;

/** Только для тестов: включить или выключить канал; `null` — значение из кода. */
export function setTelegramChannelForTests(enabled: boolean | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('telegram channel switch cannot be changed in production');
  }
  override = enabled;
}

export function telegramChannelEnabled(): boolean {
  return override ?? TELEGRAM_CHANNEL_ENABLED;
}
