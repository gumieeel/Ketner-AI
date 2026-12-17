import type { Language } from '@/features/preferences/preferences-store';
import nicheFacts from './niche-facts.json';

/**
 * Страницы ниш `/for/<id>` (очередь K, docs/NICHE_PAGES.md). Что агент делает, что передаёт владельцу
 * и чего не делает — из тех же заготовок, что получает новый агент (apps/mock-api/src/builder/
 * starters.ts). Копию niche-facts.json сверяет с заготовками builder/starters.test.ts на сервере;
 * руками её не правят: `npm run niche-facts -w apps/mock-api`.
 */
export interface NicheFacts {
  id: string;
  /** Название ниши в каталоге заготовок: «Салон красоты или барбершоп». */
  label: string;
  summary: string;
  /** Роль агента одной фразой — из настроек заготовки. */
  purpose: string;
  greeting: string;
  quickReplies: string[];
  /** «Когда передавать человеку». */
  handoff: string[];
  /** Ограничения: «Не давать медицинских советов…». */
  restrictions: string[];
  /** Критические ошибки (границы): «Называть цену, которой нет в знаниях». */
  critical: string[];
  /** Услуги записи по умолчанию; пусто — записи в заготовке нет (магазин). */
  bookingServices: string[];
}

const FACTS = nicheFacts as unknown as Record<Language, NicheFacts[]>;

export const NICHE_IDS: readonly string[] = FACTS.ru.map((item) => item.id);

export function nichePath(id: string): string {
  return `/for/${id}`;
}

export function findNiche(id: string | undefined, language: Language): NicheFacts | undefined {
  return id ? FACTS[language].find((item) => item.id === id) : undefined;
}

export function nicheList(language: Language): readonly NicheFacts[] {
  return FACTS[language];
}

/**
 * Куда ведёт «Создать агента» со страницы ниши: мастер с выбранной заготовкой. Гость сначала
 * регистрируется и попадает туда же (`redirect`).
 */
export function starterPath(id: string): string {
  return `/solutions/new?starter=${encodeURIComponent(id)}`;
}
