/**
 * Письмо и Telegram (бот Ketner) владельцу, когда канал WhatsApp перестал отвечать клиентам
 * (docs/WHATSAPP_CHANNEL.md, раздел 10): токен больше не действует, номер снят с Cloud API или аккаунт
 * ограничен Meta. Одно уведомление на поломку: его отправляет тот, кто перевёл канал в `token_invalid`.
 */

import { sendOwnerNotice, type OwnerNoticeDeps } from '../google/delivery-runtime.js';
import type { WhatsAppChannel } from './channel-store.js';

export function brokenWhatsAppText(
  code: string,
  phone: string,
  link: string,
): { subject: string; text: string } {
  const reason =
    code === 'number_unregistered'
      ? `Номер ${phone} снят с WhatsApp Business Platform.`
      : code === 'restricted'
        ? `Meta ограничила аккаунт WhatsApp Business номера ${phone} за нарушение правил.`
        : `Ключ доступа WhatsApp для номера ${phone} больше не действует.`;
  return {
    subject: `WhatsApp ${phone} больше не отвечает клиентам`,
    text: [
      reason,
      'Клиенты, которые пишут на этот номер, ответа не получают.',
      `Карточка канала в кабинете агента: ${link}`,
    ].join('\n'),
  };
}

export async function notifyBrokenWhatsApp(
  deps: OwnerNoticeDeps & { siteUrl: () => string },
  channel: WhatsAppChannel,
  code: string,
): Promise<void> {
  await sendOwnerNotice(
    deps,
    channel.userId,
    `[whatsapp-channel] уведомление владельцу ${channel.userId} (канал ${channel.id}, ${code})`,
    brokenWhatsAppText(
      code,
      channel.displayPhone,
      `${deps.siteUrl()}/solutions/${channel.solutionId}`,
    ),
  );
}
