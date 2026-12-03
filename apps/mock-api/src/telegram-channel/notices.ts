/**
 * Письмо и Telegram (бот Ketner) владельцу, когда его бот перестал работать как канал
 * (docs/TELEGRAM_CHANNEL.md, раздел 8): токен больше не действует или вебхук бота занят / снят.
 * Одно уведомление на поломку: его отправляет тот, кто перевёл канал в `token_invalid`.
 */

import { sendOwnerNotice, type OwnerNoticeDeps } from '../google/delivery-runtime.js';
import type { TelegramChannel } from './channel-store.js';

export type BrokenChannelCode = 'unauthorized' | 'webhook_taken' | 'webhook_removed';

export function brokenChannelText(
  code: BrokenChannelCode,
  username: string,
  link: string,
): { subject: string; text: string } {
  const bot = `@${username}`;
  if (code === 'unauthorized') {
    return {
      subject: `Бот ${bot} больше не отвечает клиентам`,
      text: [
        `Токен бота ${bot} больше не действует: его сменили в @BotFather или бота удалили.`,
        'Клиенты, которые пишут боту, ответа не получают.',
        `Подключите бота снова с новым токеном в кабинете агента: ${link}`,
      ].join('\n'),
    };
  }
  return {
    subject: `Ketner не получает сообщения бота ${bot}`,
    text: [
      code === 'webhook_taken'
        ? `Бот ${bot} подключён к другому сервису — сообщения клиентов уходят туда, Ketner их не получает.`
        : `У бота ${bot} снят адрес для сообщений — Ketner их не получает.`,
      `Если бот должен отвечать через Ketner, нажмите «Подключить снова» в кабинете агента: ${link}`,
    ].join('\n'),
  };
}

export async function notifyBrokenChannel(
  deps: OwnerNoticeDeps & { siteUrl: () => string },
  channel: TelegramChannel,
  code: BrokenChannelCode,
): Promise<void> {
  await sendOwnerNotice(
    deps,
    channel.userId,
    `[telegram-channel] уведомление владельцу ${channel.userId} (канал ${channel.id}, ${code})`,
    brokenChannelText(code, channel.username, `${deps.siteUrl()}/solutions/${channel.solutionId}`),
  );
}
