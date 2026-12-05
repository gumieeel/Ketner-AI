#!/usr/bin/env node
/**
 * Проверка собранного сервера (apps/mock-api/dist) после `npm run build`: то, что тесты из src не
 * видят. Тесты идут через tsx из исходников, а Render запускает dist — файл, который tsc не положил
 * в dist, находится в тестах и пропадает на сайте (так шаблон n8n дал storage_failed на пилоте).
 *
 * Сейчас проверяется: каждый шаблон каталога n8n загружается из dist, проходит проверку шаблона и
 * совпадает с одобренным JSON в src/n8n/templates.
 *
 * Запуск: `npm run check:dist` (в CI — сразу после сборки).
 */
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_APP_DIR = path.join(ROOT, 'apps/mock-api');

/** Проблемы собранного сервера; пустой список — всё на месте. */
export async function checkMockApiDist(appDir = DEFAULT_APP_DIR) {
  const problems = [];
  const dist = path.join(appDir, 'dist');
  let catalogue;
  let template;
  try {
    catalogue = await import(pathToFileURL(path.join(dist, 'n8n/catalogue.js')).href);
    template = await import(pathToFileURL(path.join(dist, 'n8n/template.js')).href);
  } catch (error) {
    return [`dist/n8n не загружается: ${describe(error)}`];
  }
  if (!Array.isArray(catalogue.N8N_TEMPLATES) || catalogue.N8N_TEMPLATES.length === 0) {
    return ['dist/n8n/catalogue.js: каталог шаблонов пуст'];
  }
  for (const spec of catalogue.N8N_TEMPLATES) {
    const name = `${spec.id}.v${spec.version}`;
    let definition;
    try {
      definition = catalogue.loadTemplateDefinition(spec);
    } catch (error) {
      problems.push(`${name}: не загружается из dist: ${describe(error)}`);
      continue;
    }
    for (const problem of template.checkTemplate(definition, spec)) {
      problems.push(`${name}: ${problem}`);
    }
    let approved;
    try {
      approved = JSON.parse(
        readFileSync(path.join(appDir, 'src/n8n/templates', `${name}.json`), 'utf8'),
      );
    } catch (error) {
      problems.push(`${name}: нет одобренного JSON в src/n8n/templates: ${describe(error)}`);
      continue;
    }
    if (!isDeepStrictEqual(definition, approved)) {
      problems.push(`${name}: в dist не тот JSON, что в src/n8n/templates`);
    }
  }
  return problems;
}

function describe(error) {
  if (!(error instanceof Error)) return String(error);
  const code = typeof error.code === 'string' ? ` ${error.code}` : '';
  return `${error.name}${code}: ${error.message}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = await checkMockApiDist(process.argv[2] ?? DEFAULT_APP_DIR);
  if (problems.length > 0) {
    console.error('Собранный сервер (apps/mock-api/dist) неполный:');
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('Соберите заново (npm run build) и проверьте, что файл попадает в dist.');
    process.exit(1);
  }
  console.log('apps/mock-api/dist: шаблоны n8n загружаются и совпадают с одобренными.');
}
