/**
 * Вопросы владельца по своим документам в боте Ketner (docs/SKILLS_V4.md, 4.4): «что у нас в регламенте
 * про возврат?» → ответ, название документа и место дословно.
 */

import { randomUUID } from 'node:crypto';
import type { AIGateway } from '../ai/gateway.js';
import { escapeHtml } from '../builder/lead-notify.js';
import type { TaskCaller } from '../discovery/run-task.js';
import type { CommandButton, CommandReply } from '../owner-commands/run.js';
import { answerFromFiles, type FileAnswer } from './file-answer.js';
import { findPieces } from './file-search.js';
import type { BusinessFileStore } from './file-store.js';

export interface FileCommandsDeps {
  enabledFor: (userId: string) => boolean;
  store: () => Pick<BusinessFileStore, 'texts'> | null;
  gateway: Pick<AIGateway, 'stream'>;
  callerOf: (userId: string) => TaskCaller | null;
  link: (path: string) => CommandButton[];
}

/** Владелец сам назвал документ: «в регламенте», «по договору», «что в прайсе». */
export const asksFiles = (message: string): boolean =>
  /(?<!\p{L})(?:в|во|по|из|согласно|на)\s+(?:\p{L}+\s+){0,2}?(?:регламент|документ|договор|прайс|инструкци|правил|положени|памятк|политик|оферт|стандарт)\p{L}*/iu.test(
    message,
  ) &&
  /\?|(?<!\p{L})(?:что|как|какой|какая|какие|какое|сколько|где|когда|есть ли|можно|кто|найди|покажи|посмотри)(?!\p{L})/iu.test(
    message,
  ) &&
  !/сделк/iu.test(message);

export class FileCommands {
  constructor(private readonly deps: FileCommandsDeps) {}

  open(userId: string): boolean {
    return this.deps.enabledFor(userId) && this.deps.store() !== null;
  }

  /**
   * `named` — владелец сам сказал о документах: тогда отвечаем и «не нашёл». Иначе это последняя догадка:
   * `null`, если слов вопроса в документах нет или ответа не вышло.
   */
  async ask(userId: string, question: string, named: boolean): Promise<CommandReply | null> {
    const store = this.deps.store();
    const caller = this.deps.callerOf(userId);
    if (!this.open(userId) || !store || !caller) return null;
    const buttons = [this.deps.link('/documents')].filter((row) => row.length > 0);
    const say = (html: string): CommandReply | null => (named ? { html, buttons } : null);
    const files = await store.texts(userId);
    if (files.length === 0) {
      return say(
        'Документов пока нет. Загрузите прайс, регламент или договор на странице «Документы» — и спрашивайте здесь.',
      );
    }
    const { pieces, matched } = findPieces(files, question);
    if (pieces.length === 0 || (!named && !matched)) return say(this.missing(files));
    const result = await answerFromFiles({
      gateway: this.deps.gateway,
      caller,
      taskId: `files-${randomUUID()}`,
      question,
      pieces,
    });
    if (!result.ok) {
      console.warn(`[skills] нет ответа по документам (${result.code})`);
      return say('Не получилось найти ответ. Спросите ещё раз чуть позже.');
    }
    return result.answer
      ? { html: answerHtml(result.answer), buttons: [] }
      : say(this.missing(files));
  }

  private missing(files: ReadonlyArray<{ name: string }>): string {
    const names = files.slice(0, 5).map(({ name }) => `• ${escapeHtml(name)}`);
    const rest = files.length > 5 ? [`и ещё ${files.length - 5}`] : [];
    return [
      'В ваших документах этого не нашёл. Попробуйте другими словами. Я смотрел:',
      ...names,
      ...rest,
    ].join('\n');
  }
}

/** Места из одной части документа — под одним названием; строка таблицы — через точку. */
export function answerHtml({ answer, quotes }: FileAnswer): string {
  const places = new Map<string, string[]>();
  for (const { file, label, quote } of quotes) {
    const place = [file, label].filter(Boolean).join(', ');
    places.set(place, [...(places.get(place) ?? []), quote]);
  }
  return [
    escapeHtml(answer),
    ...[...places].map(
      ([place, found]) =>
        `📄 ${escapeHtml(place)}\n<blockquote>${escapeHtml(found.join('\n').replace(/\s*\|\s*/gu, ' · '))}</blockquote>`,
    ),
  ].join('\n\n');
}
