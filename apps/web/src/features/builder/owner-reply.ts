import type { TranslationKey } from '@/i18n';

/** Ответ владельца клиенту (docs/OWNER_TAKEOVER.md): общее для «Диалогов» и «Входящих». */

/** Id сообщения владельца: один на сообщение, повтор запроса клиенту второй раз не уходит. */
export function newMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Запасной путь для старых браузеров: uuid v4 из Math.random.
  return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );
}

/** Почему ответ не дошёл до клиента; `null` — дошёл (или кода доставки нет). */
export function deliveryProblemKey(delivery: string | undefined): TranslationKey | null {
  if (!delivery || delivery === 'sent' || delivery === 'in_chat') return null;
  return delivery === 'blocked'
    ? 'builder.bot.takeover.notDelivered.blocked'
    : delivery === 'no_channel'
      ? 'builder.bot.takeover.notDelivered.noChannel'
      : delivery === 'outside_window'
        ? 'builder.bot.takeover.notDelivered.outsideWindow'
        : delivery === 'stopped'
          ? 'builder.bot.takeover.notDelivered.stopped'
          : 'builder.bot.takeover.notDelivered.other';
}
