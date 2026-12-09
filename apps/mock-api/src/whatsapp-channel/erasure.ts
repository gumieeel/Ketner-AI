/**
 * Очистка каналов WhatsApp при удалении аккаунта (docs/WHATSAPP_CHANNEL.md, раздел 10): строки
 * `whatsapp_channels` удаляются, чаты клиентов (`whatsapp_chats`) — каскадом базы. Номер и аккаунт
 * Meta Ketner не трогает: у пилота это аккаунт Ketner (подписка приложения остаётся — на нём могут
 * быть другие номера), у Embedded Signup — аккаунт владельца.
 */

import type { AccountErasure } from '../platform/account-erasure.js';
import type { WhatsAppChannelStore } from './channel-store.js';

export const WHATSAPP_CHANNEL_ERASURE_STEP = 'whatsapp_channel';
const WHAT = 'каналы WhatsApp (whatsapp_channels, чаты — каскадом)';

export function registerWhatsAppChannelErasure(
  registry: AccountErasure,
  store: WhatsAppChannelStore,
): void {
  registry.register({
    name: WHATSAPP_CHANNEL_ERASURE_STEP,
    preview(userId) {
      return [{ what: WHAT, count: store.listForUser(userId).length }];
    },
    async erase(userId) {
      let removed = 0;
      for (const channel of store.listForUser(userId)) {
        if (await store.remove(channel.id)) removed += 1;
      }
      return { items: [{ what: WHAT, count: removed }], notes: [] };
    },
  });
}
