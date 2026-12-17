import type { TranslationKey } from '@/i18n';
import type { DemoTurn } from './api';

/** Сообщение демо-разговора на странице; `offerContact` — место, где была бы форма заявки. */
export interface DemoMessage extends DemoTurn {
  id: number;
  offerContact?: boolean;
}

/**
 * Разговор с одним демо-агентом. Живёт на странице (главная или страница ниши): вкладка
 * закрывается — разговор остаётся, сервер его не хранит.
 */
export interface ChatState {
  messages: DemoMessage[];
  draft: string;
  sending: boolean;
  error: TranslationKey | null;
}

export const EMPTY_CHAT: ChatState = { messages: [], draft: '', sending: false, error: null };
export type UpdateChat = (change: (chat: ChatState) => ChatState) => void;
