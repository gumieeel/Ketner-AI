import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { checkMockApiDist } from './check-mock-api-dist.mjs';

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const DEFINITION = { name: 'x', nodes: [], connections: {}, settings: {} };

/** Поддельный apps/mock-api: src/n8n/templates и dist/n8n с заданным загрузчиком. */
function fakeApp(loaderBody, approved = DEFINITION) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mock-api-dist-'));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'src/n8n/templates'), { recursive: true });
  writeFileSync(path.join(dir, 'src/n8n/templates/t.v1.json'), JSON.stringify(approved));
  mkdirSync(path.join(dir, 'dist/n8n'), { recursive: true });
  writeFileSync(
    path.join(dir, 'dist/n8n/catalogue.js'),
    `import { readFileSync } from 'node:fs';
export const N8N_TEMPLATES = [{ id: 't', version: 1 }];
export function loadTemplateDefinition(spec) { ${loaderBody} }
`,
  );
  writeFileSync(
    path.join(dir, 'dist/n8n/template.js'),
    `export function checkTemplate(def) { return def && Array.isArray(def.nodes) ? [] : ['не процесс'] }
`,
  );
  return dir;
}

describe('check-mock-api-dist', () => {
  it('шаблон в dist и совпадает с одобренным — проблем нет', async () => {
    const dir = fakeApp(`return ${JSON.stringify(DEFINITION)};`);
    assert.deepEqual(await checkMockApiDist(dir), []);
  });

  it('JSON шаблона не попал в dist (ENOENT, как на пилоте) — проблема', async () => {
    const dir = fakeApp(
      `return JSON.parse(readFileSync(new URL('./templates/t.v1.json', import.meta.url), 'utf8'));`,
    );
    const problems = await checkMockApiDist(dir);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^t\.v1: не загружается из dist: Error ENOENT/);
  });

  it('в dist другой JSON — проблема', async () => {
    const dir = fakeApp(`return ${JSON.stringify({ ...DEFINITION, name: 'другой' })};`);
    assert.deepEqual(await checkMockApiDist(dir), [
      't.v1: в dist не тот JSON, что в src/n8n/templates',
    ]);
  });

  it('dist не собран — проблема', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mock-api-dist-'));
    dirs.push(dir);
    const problems = await checkMockApiDist(dir);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^dist\/n8n не загружается/);
  });
});
