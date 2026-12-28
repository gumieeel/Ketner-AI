/**
 * Документы бизнеса в ответах агента клиенту (docs/SKILLS_V4.md, 4.4): только те, что владелец открыл
 * клиентам. Найденное по последнему вопросу кладём агенту сразу: дешёвая модель сама ищет не всегда и
 * отвечала «такого не делаем». Дальше он ищет через `knowledge_search`.
 */

import type { AssistantConfig } from '../builder/types.js';
import { findPieces } from './file-search.js';
import type { BusinessFileStore } from './file-store.js';

/** Сколько текста документов видит агент за один поиск. */
const SEARCH_CHARS = 3_000;

export interface CustomerFiles {
  names: readonly string[];
  /** Куски, где есть слова запроса, с названием документа. */
  search: (query: string) => Promise<string[]>;
}

/** Найденное — в знаниях этого ответа; сами настройки не меняются. */
export const withFound = (config: AssistantConfig, pieces: readonly string[]): AssistantConfig =>
  pieces.length > 0
    ? { ...config, knowledge: [config.knowledge, ...pieces].filter(Boolean).join('\n') }
    : config;

/** `null` — открытых документов нет. База не ответила — агент отвечает по знаниям, а не молчит. */
export function customerFiles(deps: {
  enabledFor: (userId: string) => boolean;
  store: () => Pick<BusinessFileStore, 'openNames' | 'texts'> | null;
}): (userId: string) => Promise<CustomerFiles | null> {
  const quiet = async <T>(work: () => Promise<T>, empty: T): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      console.error(`[files] не прочитаны: ${error instanceof Error ? error.name : 'unknown'}`);
      return empty;
    }
  };
  return async (userId) => {
    const store = deps.store();
    if (!store || !deps.enabledFor(userId)) return null;
    const names = await quiet(() => store.openNames(userId), []);
    if (names.length === 0) return null;
    return {
      names,
      search: async (query) => {
        const files = await quiet(() => store.texts(userId, { forCustomers: true }), []);
        const { pieces, matched } = findPieces(files, query, SEARCH_CHARS);
        return matched ? pieces.map(({ file, text }) => `[${file}] ${text}`) : [];
      },
    };
  };
}
