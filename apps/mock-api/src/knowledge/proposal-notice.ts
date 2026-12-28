/** «Запомнить?» в боте Ketner (docs/CORE_V3.md, раздел 4): текст сообщения и ответ на кнопки. */

import { escapeHtml } from '../builder/lead-notify.js';
import { ACTIVE_FACTS_MAX, type FactStore } from './facts.js';
import type { ProposalNotice } from './learn.js';

const HINTS = {
  price:
    'Это цена из настроек записи. Поправьте её там: одного «запомнить» мало, агент записывает по настройкам.',
  schedule:
    'За днями и часами следят настройки записи. Поправьте их там: одного «запомнить» мало, агент предложит время по настройкам.',
} as const;

/** Всё чужое — экранировано: это слова владельца и текст модели. */
export function proposalHtml({ agentName, fact, replaced, hint }: ProposalNotice): string {
  return [
    `🧠 ${escapeHtml(agentName)}. Запомнить?`,
    `<b>${escapeHtml(fact.text)}</b>`,
    ...(replaced ? [`Сейчас агент говорит: ${escapeHtml(replaced)}`] : []),
    hint
      ? HINTS[hint]
      : 'Заметил в вашем ответе клиенту. Пока вы не решили, агент этого не говорит.',
  ].join('\n\n');
}

/** Кнопки сообщения; `remember` нет, когда менять надо настройки. */
export function proposalLinks(
  siteUrl: string,
  { agentId, hint }: Pick<ProposalNotice, 'agentId' | 'hint'>,
) {
  const agent = `${siteUrl}/solutions/${encodeURIComponent(agentId)}`;
  return hint
    ? { remember: false, link: { text: '⚙️ Настройки записи', url: `${agent}#bookings` } }
    : { remember: true, link: { text: '✏️ Изменить', url: `${agent}/knowledge` } };
}

/** «Запомнить» и «Нет» из Telegram: решает владелец факта, чужой не найден. */
export async function decideProposal(
  store: Pick<FactStore, 'agentOf' | 'accept' | 'dismiss'> | null,
  userId: string,
  factId: string,
  remember: boolean,
): Promise<{ ok: boolean; message: string }> {
  const gone = { ok: false, message: 'Уже решено. Всё, что знает агент, — в кабинете' };
  const agentId = await store?.agentOf(userId, factId);
  if (!store || !agentId) return gone;
  if (!remember) {
    const done = await store.dismiss(userId, agentId, factId);
    return done ? { ok: true, message: 'Хорошо, не запоминаю' } : gone;
  }
  const result = await store.accept(userId, agentId, factId);
  if (result === 'full') {
    return { ok: false, message: `Агент помнит до ${ACTIVE_FACTS_MAX} фактов. Удалите ненужные` };
  }
  return typeof result === 'string' ? gone : { ok: true, message: '✅ Запомнил' };
}
