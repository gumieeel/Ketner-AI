/**
 * Пересобирает apps/web/src/features/content/niche-facts.json из заготовок (builder/starters.ts) для
 * страниц ниш `/for/<id>` (docs/NICHE_PAGES.md). Запуск: `npm run niche-facts -w apps/mock-api`.
 * Без моделей и сети; совпадение файла с заготовками проверяет builder/starters.test.ts.
 */
import { writeFileSync } from 'node:fs';
import { format, resolveConfig } from 'prettier';
import { nicheFactsData, NICHE_FACTS_PATH } from '../builder/niche-facts.js';

const options = (await resolveConfig(NICHE_FACTS_PATH)) ?? {};
const text = await format(JSON.stringify(nicheFactsData()), {
  ...options,
  filepath: NICHE_FACTS_PATH,
});
writeFileSync(NICHE_FACTS_PATH, text);
console.log('niche-facts: файл для сайта обновлён');
