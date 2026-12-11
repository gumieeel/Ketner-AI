/**
 * Канал WhatsApp для клиентов бизнеса (docs/WHATSAPP_CHANNEL.md, раздел 12). Пока — только пилот:
 * номер в аккаунте WhatsApp Ketner (тестовый номер приложения Meta), токен — в окружении Render.
 *
 * Канал работает для аккаунта, только если: он открыт всем или аккаунт в пилоте, И заданы все
 * переменные окружения пилота (`whatsappPilotConfig`). Чего-то нет — раздела в кабинете нет, вебхук
 * отвечает `200` без действий (подтверждение адреса работает, если задан verify token).
 *
 * Выключить пилот — убрать аккаунт из списка (PR и выкладка) или удалить `WHATSAPP_APP_SECRET` в
 * Render (вебхук отвечает `401`, Meta копит и повторяет до 7 дней) — раздел 16.
 */

/** Канал открыт всем. Открытие — отдельный PR (B4) после Embedded Signup и ревью пользователя. */
export const WHATSAPP_CHANNEL_ENABLED = false;

/** Пилот (решение владельца 09.12.2026): аккаунт владельца, как в пилотах Telegram и Google. */
export const WHATSAPP_CHANNEL_PILOT_ACCOUNTS: readonly string[] = [
  'c4b78d88-6aee-4183-bd19-33a40e9ffece',
];

/** Версия Graph API (WHATSAPP_CHANNEL.md, раздел 15). */
export const GRAPH_API_VERSION = 'v27.0';

export interface WhatsAppPilotConfig {
  /** Токен системного пользователя или временный токен (24 часа) — только в окружении. */
  accessToken: string;
  /** Секрет приложения: подпись вебхука `X-Hub-Signature-256`. */
  appSecret: string;
  /** Verify token, который владелец вписал в настройки вебхука приложения. */
  verifyToken: string;
  phoneNumberId: string;
  wabaId: string;
}

const env = (name: string): string => (process.env[name] ?? '').trim();
const META_ID = /^[0-9]{5,30}$/;

/** Окружение пилота; нет чего-то или id не числа — `null`. Значения в логи не попадают. */
export function whatsappPilotConfig(): WhatsAppPilotConfig | null {
  const config = {
    accessToken: env('WHATSAPP_ACCESS_TOKEN'),
    appSecret: env('WHATSAPP_APP_SECRET'),
    verifyToken: env('WHATSAPP_WEBHOOK_VERIFY_TOKEN'),
    phoneNumberId: env('WHATSAPP_PILOT_PHONE_NUMBER_ID'),
    wabaId: env('WHATSAPP_BUSINESS_ACCOUNT_ID'),
  };
  if (!config.accessToken || !config.appSecret || !config.verifyToken) return null;
  if (!META_ID.test(config.phoneNumberId) || !META_ID.test(config.wabaId)) return null;
  return config;
}

/** Verify token отдельно: подтверждение адреса вебхука в Meta — до остальных переменных. */
export function whatsappVerifyToken(): string {
  return env('WHATSAPP_WEBHOOK_VERIFY_TOKEN');
}

let override: boolean | null = null;
let pilotOverride: readonly string[] | null = null;

/** Только для тестов: открыть или закрыть канал всем; `null` — значение из кода. */
export function setWhatsAppChannelForTests(enabled: boolean | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('whatsapp channel switch cannot be changed in production');
  }
  override = enabled;
}

/** Только для тестов: свой список пилота; `null` — список из кода. */
export function setWhatsAppChannelPilotForTests(accounts: readonly string[] | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('whatsapp channel pilot cannot be changed in production');
  }
  pilotOverride = accounts;
}

function pilotAccounts(): readonly string[] {
  return pilotOverride ?? WHATSAPP_CHANNEL_PILOT_ACCOUNTS;
}

/** Канал для аккаунта: (открыт всем или аккаунт в пилоте) и окружение пилота задано. */
export function whatsappChannelEnabledFor(userId: string | null | undefined): boolean {
  if (!whatsappPilotConfig()) return false;
  if (override ?? WHATSAPP_CHANNEL_ENABLED) return true;
  return Boolean(userId) && pilotAccounts().includes(userId!);
}

/** Есть ли хоть кто-то, для кого канал работает (обход принятых сообщений). */
export function whatsappChannelEnabledForAnyone(): boolean {
  if (!whatsappPilotConfig()) return false;
  return (override ?? WHATSAPP_CHANNEL_ENABLED) || pilotAccounts().length > 0;
}
