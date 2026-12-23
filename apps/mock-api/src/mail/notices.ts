/**
 * Письмо и Telegram владельцу: почтовый сервис больше не принимает пароль приложения, письма не
 * читаются (docs/PRODUCT_V2.md, 2.3). Один раз на поломку — решает `MailStore.pollFailed`.
 */

import { sendOwnerNotice, type OwnerNoticeDeps } from '../google/delivery-runtime.js';
import type { MailAccount } from './mail-store.js';

export async function notifyMailAuthFailed(
  deps: OwnerNoticeDeps & { siteUrl: () => string },
  account: MailAccount,
): Promise<void> {
  await sendOwnerNotice(deps, account.userId, `[mail] ящик ${account.id}: пароль не подошёл`, {
    subject: `Ketner больше не читает почту ${account.address}`,
    text: [
      `Почта ${account.address} не принимает пароль приложения: его отозвали или сменили пароль от почты.`,
      'Новые письма в Ketner не приходят. Уже разобранные остались на месте.',
      `Создайте новый пароль приложения и введите его в кабинете: ${deps.siteUrl()}/inbox`,
    ].join('\n'),
  });
}
