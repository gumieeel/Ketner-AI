/**
 * Незавершённые подключения Google для шаблонов: `ketner_docs`, пространство
 * `google_templates_oauth`, id = nonce из `state`, срок 10 минут, PKCE verifier — только здесь.
 * `take` удаляет запись синхронно, до любого `await`: один `state` нельзя обменять дважды.
 */

import { DocStore } from '../store/doc-store.js';

export const GOOGLE_TEMPLATES_OAUTH_NAMESPACE = 'google_templates_oauth';

export interface GoogleTemplatesStateDoc {
  id: string;
  userId: string;
  verifier: string;
  expiresAt: number;
}

export interface GoogleTemplatesStateStore {
  readonly docs: DocStore<GoogleTemplatesStateDoc>;
  put(record: GoogleTemplatesStateDoc, now?: number): Promise<void>;
  /** Забирает verifier. `null` — нет, просрочен или чужой пользователь. */
  take(nonce: string, userId: string, now?: number): string | null;
  idsOf(userId: string): string[];
}

export function createGoogleTemplatesStateStore(
  docs = new DocStore<GoogleTemplatesStateDoc>(GOOGLE_TEMPLATES_OAUTH_NAMESPACE),
): GoogleTemplatesStateStore {
  return {
    docs,

    async put(record, now = Date.now()) {
      for (const stale of docs.filter((doc) => doc.expiresAt < now)) docs.remove(stale.id);
      await docs.putDurable(record);
    },

    take(nonce, userId, now = Date.now()) {
      const record = docs.get(nonce);
      if (!record) return null;
      docs.remove(nonce);
      return record.userId === userId && record.expiresAt >= now ? record.verifier : null;
    },

    idsOf(userId) {
      return docs.filter((doc) => doc.userId === userId).map((doc) => doc.id);
    },
  };
}
