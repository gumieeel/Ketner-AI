/**
 * HTML письма → простой текст для разбора (docs/PRODUCT_V2.md, 2.5). Один проход по строке, без
 * регулярных выражений с возвратами: письмо присылает кто угодно.
 *
 * - Скрытое от человека (`display:none`, `hidden`, стили, скрипты) в текст не попадает: там прячут
 *   предзаголовки рассылок и указания для модели.
 * - Цитата (`<blockquote>`) помечается `>` — её потом срежет `cleanLetterText`.
 * - Адреса ссылок не переносятся, остаётся их текст.
 */

/** Содержимое этих тегов — не текст письма. */
const SKIP = new Set(['script', 'style', 'head', 'title', 'template', 'noscript', 'svg', 'object']);
const BLOCK = new Set([
  ...['p', 'div', 'tr', 'table', 'ul', 'ol', 'li', 'blockquote', 'section', 'article', 'header'],
  ...['footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'hr', 'form', 'center', 'address'],
]);
/** Закрывающего тега нет: в стек не кладём. */
const VOID = new Set([
  ...['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'col', 'area', 'base', 'source', 'embed'],
]);
const HIDDEN_STYLE =
  /display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|font-size\s*:\s*0(?![.\d]*[1-9])/iu;
const QUOTE_MAX = 3;
const DEPTH_MAX = 1_000;

const ENTITIES: Readonly<Record<string, string>> = {
  ...{ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', zwnj: '', zwj: '' },
  ...{ laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', bdquo: '„', lsquo: '‘', rsquo: '’' },
  ...{ ndash: '–', mdash: '—', hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®' },
  ...{ trade: '™', deg: '°', times: '×', euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§' },
  ...{ numero: '№', ensp: ' ', emsp: ' ', thinsp: ' ' },
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/giu, (match, name: string) => {
    if (!name.startsWith('#')) return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? match;
    const code = /^#x/iu.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return valid ? String.fromCodePoint(code) : '';
  });
}

/** Конец тега: `>` вне кавычек. Нет — тег не закрыт. */
function tagEnd(html: string, from: number): number {
  let quote = '';
  for (let index = from; index < html.length; index += 1) {
    const char = html[index]!;
    if (quote) {
      if (char === quote) quote = '';
    } else if ((char === '"' || char === "'") && html[index - 1] === '=') quote = char;
    else if (char === '>') return index;
  }
  return -1;
}

function isHidden(tag: string): boolean {
  if (/\shidden(?=[\s=/]|$)/iu.test(tag.replace(/"[^"]*"|'[^']*'/gu, '""'))) return true;
  const style = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(tag);
  return HIDDEN_STYLE.test(decodeEntities(style?.[1] ?? style?.[2] ?? style?.[3] ?? ''));
}

export function htmlToText(html: string): string {
  const lines: string[] = [];
  let line = '';
  /** Открытые теги; `hidden` — этот тег скрыл содержимое. */
  const stack: { name: string; hidden: boolean }[] = [];
  let hidden = 0;
  let quotes = 0;

  const flush = () => {
    const text = line.replace(/\s+/gu, ' ').trim();
    line = '';
    if (text) lines.push(`${'> '.repeat(Math.min(quotes, QUOTE_MAX))}${text}`);
    else if (lines.length > 0 && lines.at(-1) !== '') lines.push('');
  };
  const close = (item: { name: string; hidden: boolean }) => {
    if (item.hidden) hidden -= 1;
    if (item.name === 'blockquote') {
      flush();
      quotes -= 1;
    }
  };

  /** Кавычка в теге не закрыта (битая вёрстка): дальше тег кончается на первом `>`. */
  let brokenQuotes = false;
  const endOf = (from: number) => {
    const end = brokenQuotes ? -1 : tagEnd(html, from);
    if (end >= 0) return end;
    brokenQuotes = true;
    return html.indexOf('>', from);
  };

  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    const text = html.slice(at, open < 0 ? undefined : open);
    if (hidden === 0) line += decodeEntities(text);
    if (open < 0) break;
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    // «Цена < 5000» — не тег.
    if (!/[a-z/!?]/iu.test(html[open + 1] ?? '')) {
      if (hidden === 0) line += '<';
      at = open + 1;
      continue;
    }
    const end = endOf(open + 1);
    if (end < 0) break;
    const tag = html.slice(open + 1, end);
    at = end + 1;
    const name = /^\/?([a-z][a-z0-9:-]*)/iu.exec(tag)?.[1]?.toLowerCase();
    if (!name) continue;

    if (tag.startsWith('/')) {
      const index = stack.findLastIndex((item) => item.name === name);
      // Закрывается и всё, что внутри забыли закрыть.
      if (index >= 0) for (const item of stack.splice(index).reverse()) close(item);
      if (BLOCK.has(name)) flush();
      else if (name === 'td' || name === 'th') line += ' ';
      continue;
    }
    if (name === 'br') {
      if (hidden === 0) flush();
      continue;
    }
    if (BLOCK.has(name)) flush();
    // `<p>` и `<li>` часто не закрывают: новый абзац закрывает прежний, иначе скрытый съел бы письмо.
    const last = stack.at(-1);
    if (last && ((last.name === 'p' && BLOCK.has(name)) || (last.name === 'li' && name === 'li'))) {
      close(stack.pop()!);
    }
    if (VOID.has(name)) continue;
    if (SKIP.has(name)) {
      // Внутри — не разметка: ищем закрывающий тег.
      const from = html.slice(at).search(new RegExp(`</${name}\\b`, 'iu'));
      if (from < 0) break;
      const skipped = html.indexOf('>', at + from);
      if (skipped < 0) break;
      at = skipped + 1;
      continue;
    }
    if (stack.length >= DEPTH_MAX) continue;
    const item = { name, hidden: isHidden(tag) };
    stack.push(item);
    if (item.hidden) hidden += 1;
    if (name === 'blockquote') quotes += 1;
    if (name === 'li') line += '- ';
  }
  flush();
  return lines.join('\n').trim();
}
