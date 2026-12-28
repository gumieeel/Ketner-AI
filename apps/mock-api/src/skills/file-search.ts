/**
 * Поиск по документам бизнеса (docs/SKILLS_V4.md, 4.4): какие куски показать модели. Без модели и без
 * базы: слова вопроса сравниваются с текстом по началу слова, редкое слово важнее частого.
 */

import type { FileText } from './file-store.js';

export interface FilePiece {
  file: string;
  /** Страница, лист или раздел. */
  label: string;
  text: string;
}

const PIECE_CHARS = 700;
/** Столько текста уходит модели за вопрос; помещается всё — уходит всё. */
export const PIECES_CHARS = 10_000;

/** Соседние абзацы и строки таблицы — вместе, но не длиннее куска. */
export function cutPieces(files: readonly FileText[]): FilePiece[] {
  const pieces: FilePiece[] = [];
  for (const { name, sections } of files) {
    for (const { label, text } of sections) {
      let piece = '';
      const flush = () => {
        if (piece.trim()) pieces.push({ file: name, label, text: piece.trim() });
        piece = '';
      };
      for (const line of text.split('\n')) {
        // Длинный абзац — по предложениям, а если их нет — просто по длине.
        for (const part of line.match(/.{1,600}(?:[.!?;](?=\s)|$)|.{1,600}/gu) ?? ['']) {
          if (piece.length + part.length > PIECE_CHARS) flush();
          piece += part;
        }
        piece += '\n';
      }
      flush();
    }
  }
  return pieces;
}

const STOP = new Set(
  `что как где когда кто чем для при или это эти этот все нас нам нами наш наша наше наши наших нашем нашей
   есть быть был было про под над без они она оно его если надо можно нужно какой какая какие какое каком
   сколько почему зачем там тут меня мне мой моя мои моем моих свой свои написано сказано говорится
   документ документе документах документы файл файле the and for our what how where when who are was does
   say says about with from have has there document file`.split(/\s+/u),
);
/** Начала слов: «возврата» и «возврат» — одно. */
export function stems(text: string): string[] {
  const words =
    text
      .toLowerCase()
      .replaceAll('ё', 'е')
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const kept = words.filter((word) => (word.length > 2 || /\d/u.test(word)) && !STOP.has(word));
  return [
    ...new Set(kept.map((word) => (/\d/u.test(word) ? word : word.slice(0, stemEnd(word.length))))),
  ];
}
const stemEnd = (length: number) => (length > 7 ? length - 3 : length > 4 ? length - 2 : length);

/** `matched` — слова вопроса в тексте нашлись, а не просто всё поместилось. */
export function findPieces(
  files: readonly FileText[],
  question: string,
  limit = PIECES_CHARS,
): { pieces: FilePiece[]; matched: boolean } {
  const pieces = cutPieces(files);
  const words = stems(question);
  const plain = pieces.map(({ text, label }) => ` ${`${label} ${text}`.toLowerCase()}`);
  const starts = (text: string, word: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${word}`, 'u').test(text.replaceAll('ё', 'е'));
  const found = words.map((word) => plain.map((text) => starts(text, word)));
  const scores = pieces.map(({ file }, at) =>
    words.reduce((sum, word, index) => {
      const among = found[index]!.filter(Boolean).length;
      const weight = found[index]![at] ? Math.log(1 + pieces.length / among) : 0;
      // «В регламенте…»: слово из названия документа поднимает весь документ.
      return sum + weight + (starts(` ${file.toLowerCase()}`, word) ? 0.5 : 0);
    }, 0),
  );
  const matched = found.some((hits) => hits.some(Boolean));
  if (pieces.reduce((sum, { text }) => sum + text.length, 0) <= limit) return { pieces, matched };
  const taken = new Set<number>();
  let chars = 0;
  for (const at of pieces.map((_, index) => index).sort((a, b) => scores[b]! - scores[a]!)) {
    if (scores[at] === 0 || chars + pieces[at]!.text.length > limit) break;
    taken.add(at);
    chars += pieces[at]!.text.length;
  }
  return { pieces: pieces.filter((_, at) => taken.has(at)), matched };
}
