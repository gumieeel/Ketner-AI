/**
 * Очистка каналов Telegram при удалении аккаунта (docs/TELEGRAM_CHANNEL.md, раздел 7): строки
 * `telegram_channels` удаляются, чаты клиентов (`telegram_chats`) — каскадом базы. Сам бот в Telegram
 * принадлежит владельцу: Ketner его не удаляет. Вебхук подключённого канала снимается по возможности
 * (`deleteWebhook`): не удалось — заметка в отчёте, строка всё равно удаляется.
 */

import type { AccountErasure } from '../platform/account-erasure.js';
import { TelegramBotApiError, deleteBotWebhook } from './bot-api.js';
import type { TelegramChannelStore } from './channel-store.js';

export const TELEGRAM_CHANNEL_ERASURE_STEP = 'telegram_channel';

export function registerTelegramChannelErasure(
  registry: AccountErasure,
  store: TelegramChannelStore,
  fetchImpl: typeof fetch = fetch,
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
      let unhooked = 0;
      const notes: string[] = [];
      for (const channel of store.listForUser(userId)) {
        const token = channel.status === 'connected' ? store.tokenOf(channel.id) : undefined;
        if (token) {
          try {
            await deleteBotWebhook(token, fetchImpl);
            unhooked += 1;
          } catch (error) {
            const code = error instanceof TelegramBotApiError ? error.code : 'unknown';
            notes.push(`вебхук бота @${channel.username} не снят (${code}) — строка удаляется`);
          }
        }
        if (await store.remove(channel.id)) removed += 1;
      }
      return {
        items: [
          { what: 'каналы Telegram (telegram_channels, чаты — каскадом)', count: removed },
          { what: 'снятые вебхуки ботов', count: unhooked },
        ],
        notes,
      };
    },
  });
}
