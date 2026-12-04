/**
 * Одноразовые nonce подключения Notion — только на сервере: `ketner_docs`, пространство
 * `notion_oauth`, id = nonce из `state`, срок 10 минут. Как verifier Google
 * (google/verifier-store.ts): `take` удаляет запись синхронно, до любого `await`, поэтому один
 * `state` нельзя обменять дважды.
 */

import { DocStore } from '../store/doc-store.js';

export const NOTION_OAUTH_NAMESPACE = 'notion_oauth';

export interface NotionStateDoc {
  /** nonce из `state`. */
  id: string;
  userId: string;
  /** Срок, мс с эпохи. */
  expiresAt: number;
}

export interface NotionStateStore {
  readonly docs: DocStore<NotionStateDoc>;
  put(record: NotionStateDoc, now?: number): Promise<void>;
  /** Забирает nonce. `false` — нет, просрочен или чужой пользователь. */
  take(nonce: string, userId: string, now?: number): boolean;
  idsOf(userId: string): string[];
}

export function createNotionStateStore(
  docs = new DocStore<NotionStateDoc>(NOTION_OAUTH_NAMESPACE),
): NotionStateStore {
  return {
    docs,

    async put(record, now = Date.now()) {
      for (const stale of docs.filter((doc) => doc.expiresAt < now)) docs.remove(stale.id);
      await docs.putDurable(record);
    },

    take(nonce, userId, now = Date.now()) {
      const record = docs.get(nonce);
      if (!record) return false;
      docs.remove(nonce);
      return record.userId === userId && record.expiresAt >= now;
    },

    idsOf(userId) {
      return docs.filter((doc) => doc.userId === userId).map((doc) => doc.id);
    },
  };
}
