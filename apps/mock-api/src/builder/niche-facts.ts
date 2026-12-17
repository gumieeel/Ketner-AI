import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { starterPageFacts } from './starters.js';

/** Копия фактов заготовок для сайта (страницы `/for/<id>`, docs/NICHE_PAGES.md). */
export const NICHE_FACTS_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../web/src/features/content/niche-facts.json',
);

/** Данные niche-facts.json — то, что пишет `npm run niche-facts -w apps/mock-api`. */
export function nicheFactsData() {
  return {
    $comment:
      'Копия starterPageFacts() из apps/mock-api/src/builder/starters.ts для страниц /for/<ниша> (docs/NICHE_PAGES.md). Не править руками: npm run niche-facts -w apps/mock-api. Совпадение проверяет builder/starters.test.ts.',
    ru: starterPageFacts('ru'),
    en: starterPageFacts('en'),
  };
}
