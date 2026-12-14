/**
 * 👎 → вопрос «Проверки агента» (блок качества, пункт 2): вопрос клиента — вопрос проверки,
 * исправленный ответ владельца — ожидаемый ответ. Ожидаемый ответ в проверке — это критерии (до 5,
 * по 200 символов), поэтому исправление режется по предложениям на критерии «по смыслу говорит: …».
 */

import { LIMITS } from './api';

const PREFIX = { ru: 'По смыслу говорит: «', en: 'Says, in substance: "' } as const;
const SUFFIX = { ru: '»', en: '"' } as const;

/** Предложения исправления; длинное предложение режется по словам. */
function pieces(text: string, room: number): string[] {
  const sentences = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?…])\s+/)
    .filter(Boolean);
  const out: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= room) {
      out.push(sentence);
      continue;
    }
    let rest = sentence;
    while (rest.length > room) {
      const cut = rest.lastIndexOf(' ', room);
      const at = cut > room / 2 ? cut : room;
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/** Критерии из исправленного ответа: предложения склеиваются, пока помещаются в 200 символов. */
export function correctionCriteria(answer: string, language: 'ru' | 'en'): string[] {
  const prefix = PREFIX[language];
  const suffix = SUFFIX[language];
  const room = LIMITS.criterionChars - prefix.length - suffix.length;
  const chunks: string[] = [];
  for (const piece of pieces(answer, room)) {
    const last = chunks.at(-1);
    if (last !== undefined && last.length + 1 + piece.length <= room) {
      chunks[chunks.length - 1] = `${last} ${piece}`;
    } else {
      chunks.push(piece);
    }
  }
  if (chunks.length > LIMITS.criteria) {
    // Не поместилось — последний критерий с многоточием: проверка всё равно по смыслу.
    chunks.length = LIMITS.criteria;
    const last = chunks[LIMITS.criteria - 1]!;
    chunks[LIMITS.criteria - 1] = `${last.slice(0, room - 1).trimEnd()}…`;
  }
  return chunks.map((chunk) => `${prefix}${chunk}${suffix}`);
}

/** Вопрос проверки из вопроса клиента: не длиннее лимита вопроса. */
export function correctionCaseInput(question: string): string {
  return question.trim().slice(0, LIMITS.caseInput);
}
