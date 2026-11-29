/**
 * Проверка цитат модели (анализ v2, B3): «что теряется сейчас» и находки по сайту показываются,
 * только если цитата действительно есть в источнике — на этой странице сайта, в описании человека
 * или в его ответах. Как проверка чисел (impact.ts, verifyTaskNumbers): непроверенное не попадает
 * в отчёт.
 */

import type { LostNow, SiteFindingOutput } from './schemas.js';

/** Минимальная длина цитаты: короче — совпадение случайно. */
const MIN_QUOTE = 8;

/** Сравнение без регистра, лишних пробелов, кавычек и разницы «е/ё». */
export function normalizeQuote(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"“”„'’`]/g, '')
    .replace(/[\s\u00a0]+/g, ' ')
    .replace(/\s*…\s*$/, '')
    .trim();
}

/** Текст сайта в анализе: блоки «## /путь — заголовок» (site-crawl.ts). */
export interface SiteText {
  text: string;
  pages?: ReadonlyArray<{ path: string }>;
}

/** Текст одной страницы из общего текста сайта; null — страница не прочитана. */
export function pageSection(site: SiteText, page: string): string | null {
  const header = `## ${page}`;
  const lines = site.text.split('\n');
  const start = lines.findIndex((line) => line === header || line.startsWith(`${header} — `));
  if (start < 0) {
    // Анализ до чтения нескольких страниц: весь текст — главная.
    return !site.pages && page === '/' ? site.text : null;
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## /'));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n');
}

function contains(haystack: string, quote: string): boolean {
  const needle = normalizeQuote(quote);
  return needle.length >= MIN_QUOTE && normalizeQuote(haystack).includes(needle);
}

/** Находки по сайту — только с цитатой, которая есть на названной странице. */
export function verifySiteFindings(
  findings: readonly SiteFindingOutput[],
  site: SiteText | null,
): SiteFindingOutput[] {
  if (!site) return [];
  return findings.filter((finding) => {
    const section = pageSection(site, finding.page);
    return section !== null && contains(section, finding.evidence);
  });
}

/**
 * «Сейчас теряется» — только настоящая потеря (сравнение моделей B5b, 29.11.2026): строка вида
 * «неизвестно, теряются ли…», «процесс не описан», «объём потерь не указан» — это пересказ того,
 * чего нет в данных, а не потеря; цитата проходит проверку, но человеку она ничего не говорит.
 */
const NOT_A_LOSS = [
  /(?:^|[^а-яё])(?:неизвестн|не\s+известн|неясн|не\s+ясн|не\s+описан|не\s+указан|не\s+уточн|не\s+подтвержд|не\s+сообщ|не\s+назван|нет\s+(?:сведений|данных|информации)|нужно\s+(?:подтвердить|уточнить))/i,
  /\b(?:unknown|unclear|not\s+(?:known|described|specified|stated|clear|confirmed|mentioned|given)|no\s+(?:data|information|details)|needs?\s+(?:to\s+be\s+)?confirm)/i,
];

/** Основы слов (первые 5 букв): «принимают» и «принимаем» — одно слово. */
const words = (value: string) =>
  normalizeQuote(value)
    .split(/[^a-zа-я0-9]+/i)
    .filter((word) => word.length >= 4)
    .map((word) => word.slice(0, 5));

/**
 * Текст — потеря, а не пересказ: без «неизвестно / не описано / не указано» и не повтор цитаты о
 * бизнесе (почти все слова текста есть в цитате — значит, он только описывает, как всё устроено).
 */
export function isLossText(text: string, evidence: string): boolean {
  if (NOT_A_LOSS.some((pattern) => pattern.test(text))) return false;
  const own = words(text);
  if (own.length === 0) return false;
  const quoted = new Set(words(evidence));
  const shared = own.filter((word) => quoted.has(word)).length;
  return shared / own.length < 0.8;
}

export interface EvidenceSources {
  site: SiteText | null;
  description: string;
  answers: readonly string[];
}

/**
 * «Что теряется сейчас» — только настоящая потеря (isLossText) и с проверенной цитатой. Для сайта
 * страница уточняется: если она не названа или названа неверно, берётся та, где цитата есть. Нет
 * цитаты нигде — null.
 */
export function verifyLostNow(lostNow: LostNow | null, sources: EvidenceSources): LostNow | null {
  if (!lostNow) return null;
  if (!isLossText(lostNow.text, lostNow.evidence)) return null;
  if (lostNow.source === 'description') {
    return contains(sources.description, lostNow.evidence) ? { ...lostNow, page: null } : null;
  }
  if (lostNow.source === 'answer') {
    return sources.answers.some((answer) => contains(answer, lostNow.evidence))
      ? { ...lostNow, page: null }
      : null;
  }
  const site = sources.site;
  if (!site) return null;
  const named = lostNow.page ? pageSection(site, lostNow.page) : null;
  if (named !== null && contains(named, lostNow.evidence)) return lostNow;
  for (const page of site.pages ?? [{ path: '/' }]) {
    const section = pageSection(site, page.path);
    if (section !== null && contains(section, lostNow.evidence)) {
      return { ...lostNow, page: page.path };
    }
  }
  return null;
}
