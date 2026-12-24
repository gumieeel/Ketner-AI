/**
 * Как владелец пишет письма (docs/PRODUCT_V2.md, 2.5, шаг 2c): заметка и примеры его писем для тона
 * черновиков. Владелец вводит их сам, папку «Отправленные» Ketner не читает. `ketner_docs`,
 * пространство `mail_style` — без миграции; удаляется вместе с аккаунтом (mail/erasure.ts).
 */

import { DocStore } from '../store/doc-store.js';
import { cleanLetterText, clip } from './letter-text.js';

export const MAIL_STYLE_NAMESPACE = 'mail_style';
export const STYLE_LIMITS = { note: 500, samples: 5, sample: 1_500 } as const;

export interface MailStyle {
  note: string;
  samples: string[];
}

interface MailStyleDoc extends MailStyle {
  /** id аккаунта Ketner. */
  id: string;
  updatedAt: string;
}

export interface MailStyleStore {
  readonly docs: DocStore<MailStyleDoc>;
  /** `null` — не задан. */
  of(userId: string): MailStyle | null;
  /** Пустые заметка и примеры — запись удаляется. Возвращает сохранённое. */
  set(userId: string, style: MailStyle): Promise<MailStyle>;
  remove(userId: string): Promise<boolean>;
}

/** Примеры — без цитат, как и письма: чужая переписка в тон владельца не входит. */
export function cleanStyle({ note, samples }: MailStyle): MailStyle {
  return {
    note: clip(note.trim(), STYLE_LIMITS.note),
    samples: samples
      .map((sample) => clip(cleanLetterText(sample), STYLE_LIMITS.sample))
      .filter(Boolean)
      .slice(0, STYLE_LIMITS.samples),
  };
}

export function createMailStyleStore(
  docs = new DocStore<MailStyleDoc>(MAIL_STYLE_NAMESPACE),
): MailStyleStore {
  return {
    docs,
    of(userId) {
      const doc = docs.get(userId);
      return doc ? { note: doc.note, samples: doc.samples } : null;
    },
    async set(userId, style) {
      const clean = cleanStyle(style);
      if (!clean.note && clean.samples.length === 0) await docs.removeDurable(userId);
      else await docs.putDurable({ id: userId, ...clean, updatedAt: new Date().toISOString() });
      return clean;
    },
    remove: (userId) => docs.removeDurable(userId),
  };
}
