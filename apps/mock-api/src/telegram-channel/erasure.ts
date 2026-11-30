/**
 * Очистка каналов Telegram при удалении аккаунта (docs/TELEGRAM_CHANNEL.md, раздел 7): строки
 * `telegram_channels` удаляются, чаты клиентов (`telegram_chats`) — каскадом базы. Сам бот в Telegram
 * принадлежит владельцу: Ketner его не удаляет. Вебхук пока не ставится (приём сообщений — следующий
 * PR), поэтому и не снимается; снятие `deleteWebhook` добавится вместе с ним.
 */

import type { AccountErasure } from '../platform/account-erasure.js';
import type { TelegramChannelStore } from './channel-store.js';

export const TELEGRAM_CHANNEL_ERASURE_STEP = 'telegram_channel';

export function registerTelegramChannelErasure(
  registry: AccountErasure,
  store: TelegramChannelStore,
): void {
  registry.register({
    name: TELEGRAM_CHANNEL_ERASURE_STEP,

    preview(userId) {
      return [
        {
          what: 'каналы Telegram (telegram_channels, чаты — каскадом)',
          count: store.listForUser(userId).length,
        },
      ];
    },

    async erase(userId) {
      let removed = 0;
      for (const channel of store.listForUser(userId)) {
        if (await store.remove(channel.id)) removed += 1;
      }
      return {
        items: [{ what: 'каналы Telegram (telegram_channels, чаты — каскадом)', count: removed }],
        notes: [],
      };
    },
  });
}
