/**
 * Рисует вымышленные чеки и документы набора `eval:papers` из `*.json` в `*.jpg`. Нужен Playwright с
 * Chromium (в репозитории его нет: готовые картинки лежат рядом, скрипт — чтобы менять набор).
 *
 *   node draw.mjs [id …]
 *
 * Строка листа: `# крупно`, `слева|справа`, `---`, `^| ячейка | ячейка` — таблица, остальное — текст.
 * Размер — как у фото, которое бот получает от Telegram: 800 px по длинной стороне.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const dir = dirname(fileURLToPath(import.meta.url));
const only = process.argv.slice(2);
const cases = ['dev', 'holdout'].flatMap((split) =>
  JSON.parse(readFileSync(join(dir, `${split}.json`), 'utf8')),
);

const esc = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
/** `[[текст]]` — место, где испорчена печать: клякса, блик или складка. */
const marked = (text) =>
  esc(text).replace(/\[\[(.+?)\]\]/g, (_, inner) => `<span class="spoilt">${inner}</span>`);

function lines(rows) {
  let table = [];
  const out = [];
  const flush = () => {
    if (table.length > 0) out.push(`<table>${table.join('')}</table>`);
    table = [];
  };
  for (const row of rows) {
    if (row.startsWith('^|')) {
      const cells = row.slice(2).split('|');
      table.push(`<tr>${cells.map((cell) => `<td>${marked(cell.trim())}</td>`).join('')}</tr>`);
      continue;
    }
    flush();
    if (row === '---') out.push('<hr>');
    else if (row.includes('|')) {
      const [left, right] = row.replace(/^# /, '').split('|');
      const big = row.startsWith('# ') ? ' big' : '';
      out.push(
        `<p class="two${big}"><span>${marked(left)}</span><span>${marked(right)}</span></p>`,
      );
    } else if (row.startsWith('# ')) out.push(`<h1>${marked(row.slice(2))}</h1>`);
    else out.push(`<p>${marked(row) || '&nbsp;'}</p>`);
  }
  flush();
  return out.join('');
}

const FONT = {
  receipt: '"DejaVu Sans Mono", monospace',
  doc: '"FreeSerif", serif',
  hand: '"FreeSerif", serif',
};
const SPOILT = {
  smudge: 'background:rgba(60,55,50,.55);filter:blur(5px);',
  glare: 'color:transparent;background:radial-gradient(#fff,#fffc);box-shadow:0 0 22px 16px #fff;',
  fade: 'opacity:.13;',
};

function page({ look = {}, rows }) {
  const {
    font = 'receipt',
    width = 430,
    size = 14,
    rotate = 0,
    skew = 0,
    blur = 0,
    shadow = false,
    crop = 0,
    ink = '#222',
    table = '#7a6a58',
    spoilt = 'smudge',
  } = look;
  return `<style>
    * { box-sizing: border-box; margin: 0 }
    body { width: 600px; height: 800px; overflow: hidden; background: ${table}; display: grid; place-items: center }
    .paper { width: ${width}px; padding: 22px 20px; background: #f7f5ef; color: ${ink};
      font: ${size}px/1.35 ${FONT[font]}; ${font === 'hand' ? 'font-style: italic; letter-spacing: .3px;' : ''}
      transform: translateY(${crop}px) rotate(${rotate}deg) skewX(${skew}deg); filter: blur(${blur}px);
      box-shadow: 0 6px 24px #0008 }
    h1 { font-size: 1.15em; text-align: center; margin: .3em 0 }
    .two { display: flex; justify-content: space-between; gap: 12px }
    .big { font-size: 1.15em; font-weight: bold }
    .two span:last-child { white-space: nowrap }
    hr { border: 0; border-top: 1px dashed #555; margin: .45em 0 }
    table { border-collapse: collapse; width: 100%; margin: .5em 0; font-size: .92em }
    td { border: 1px solid #444; padding: 2px 5px }
    .spoilt { ${SPOILT[spoilt]} border-radius: 5px }
    .shade { position: fixed; inset: 0; background: linear-gradient(115deg, #0009 0%, #0003 45%, transparent 70%) }
  </style><div class="paper">${lines(rows)}</div>${shadow ? '<div class="shade"></div>' : ''}`;
}

const browser = await chromium.launch();
const tab = await browser.newPage({ viewport: { width: 600, height: 800 } });
for (const { id, paper, text } of cases) {
  if (text) continue;
  if (only.length > 0 && !only.includes(id)) continue;
  await tab.setContent(page(paper));
  await tab.screenshot({ path: join(dir, `${id}.jpg`), type: 'jpeg', quality: 70 });
}
await browser.close();
