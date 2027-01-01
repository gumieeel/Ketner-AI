import { strFromU8, unzipSync } from 'fflate';
import type { ImportRow } from './api';

/**
 * Файл с клиентами → таблица → строки для сервера. Читаем в браузере: файл владельца никуда целиком не
 * уходит, на сервер идут только выбранные колонки. Понимаем Excel (.xlsx), CSV и контакты телефона (.vcf).
 */

export type Cells = string[][];
export const COLUMN_ROLES = ['name', 'phone', 'email', 'tags', 'note', 'skip'] as const;
export type ColumnRole = (typeof COLUMN_ROLES)[number];
export type FileProblem = 'old_excel' | 'unreadable' | 'empty' | 'too_big';
export class ImportFileError extends Error {
  constructor(readonly problem: FileProblem) {
    super(problem);
  }
}

export const FILE_MAX_BYTES = 10 * 1024 * 1024;
const UNPACKED_MAX_BYTES = 80 * 1024 * 1024;
export const ROWS_MAX = 20_000;
const COLUMNS_MAX = 40;
const CELL_MAX = 2_000;
/** Сервер берёт до 500 строк за раз; длинные заметки — меньшими частями. */
const PART_ROWS = 500;
const PART_CHARS = 300_000;

const clean = (value: string) =>
  value
    .replace(/\u00a0/gu, ' ')
    .trim()
    .slice(0, CELL_MAX);

/** Excel в русских настройках сохраняет CSV в windows-1251: как UTF-8 такой файл не читается. */
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1251').decode(bytes);
  }
}

export function parseCsv(text: string): Cells {
  const source = text.replace(/^\ufeff/u, '');
  const firstLine = source.slice(0, source.search(/\r?\n|$/u));
  const count = (mark: string) => firstLine.split(mark).length;
  const separator = [';', '\t', ','].reduce((best, mark) =>
    count(mark) > count(best) ? mark : best,
  );
  const rows: Cells = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at]!;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (source[at + 1] === '"') {
        cell += '"';
        at += 1;
      } else quoted = false;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === separator) endCell();
    else if (char === '\n') endRow();
    else if (char !== '\r') cell += char;
  }
  if (cell !== '' || row.length > 0) endRow();
  return rows;
}

const xml = (bytes: Uint8Array | undefined) =>
  bytes ? new DOMParser().parseFromString(strFromU8(bytes), 'application/xml') : null;
const all = (root: Document | Element, name: string) => [...root.getElementsByTagNameNS('*', name)];

/** Номер колонки из адреса ячейки: «B7» → 1. */
function columnOf(address: string): number {
  const letters = /^[A-Z]+/u.exec(address)?.[0] ?? 'A';
  return [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

/** Телефон в Excel часто лежит числом: «8.7001234567E10» — это 87001234567. */
const numberText = (value: string) => {
  const number = Number(value);
  return Number.isSafeInteger(number) ? String(number) : value;
};

export function parseXlsx(bytes: Uint8Array): Cells {
  let unpacked = 0;
  const files = unzipSync(bytes, {
    filter: ({ name, originalSize }) => {
      if (
        !/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/u.test(
          name,
        )
      ) {
        return false;
      }
      unpacked += originalSize;
      if (unpacked > UNPACKED_MAX_BYTES) throw new ImportFileError('too_big');
      return true;
    },
  });
  const book = xml(files['xl/workbook.xml']);
  const first = book && all(book, 'sheet')[0];
  const link = first
    ? [...first.attributes].find(({ localName }) => localName === 'id')?.value
    : undefined;
  const links = xml(files['xl/_rels/workbook.xml.rels']);
  const target =
    links && all(links, 'Relationship').find((item) => item.getAttribute('Id') === link);
  const path = target?.getAttribute('Target')?.replace(/^\/?(?:xl\/)?/u, 'xl/');
  const sheet = xml(files[path ?? ''] ?? files['xl/worksheets/sheet1.xml']);
  if (!sheet) throw new ImportFileError('unreadable');
  const strings = xml(files['xl/sharedStrings.xml']);
  const textOf = (node: Element) =>
    all(node, 't')
      // Транскрипция для японского — не текст ячейки.
      .filter((item) => item.parentElement?.localName !== 'rPh')
      .map((item) => item.textContent ?? '')
      .join('');
  const shared = strings ? all(strings, 'si').map(textOf) : [];
  return all(sheet, 'row')
    .slice(0, ROWS_MAX + 1)
    .map((row) => {
      const cells: string[] = [];
      all(row, 'c').forEach((cell, index) => {
        const address = cell.getAttribute('r');
        const at = address ? columnOf(address) : index;
        if (at >= COLUMNS_MAX) return;
        const type = cell.getAttribute('t');
        const value = all(cell, 'v')[0]?.textContent ?? '';
        while (cells.length < at) cells.push('');
        cells[at] =
          type === 's'
            ? (shared[Number(value)] ?? '')
            : type === 'inlineStr'
              ? textOf(cell)
              : type === null || type === 'n'
                ? numberText(value)
                : value;
      });
      return cells;
    });
}

const quotedPrintable = (value: string) => {
  const bytes = [...value.replace(/=\r?\n/gu, '').matchAll(/=([0-9A-F]{2})|([\s\S])/giu)].flatMap(
    ([, hex, char]) => (hex ? [parseInt(hex, 16)] : [...new TextEncoder().encode(char)]),
  );
  return new TextDecoder().decode(new Uint8Array(bytes));
};

/** Контакты телефона: имя, первый номер, почта, заметка. */
export function parseVcard(text: string): Cells {
  const lines = text
    // Длинная строка переносится с пробелом, а в quoted-printable — со знаком «=».
    .replace(/=\r?\n(?=\S)/gu, '')
    .replace(/\r?\n[ \t]/gu, '')
    .split(/\r?\n/u);
  const rows: Cells = [['Имя', 'Телефон', 'Почта', 'Заметка']];
  let card: string[] | null = null;
  for (const line of lines) {
    if (/^BEGIN:VCARD$/iu.test(line)) card = ['', '', '', ''];
    else if (/^END:VCARD$/iu.test(line)) {
      if (card?.some(Boolean)) rows.push(card);
      card = null;
    } else if (card) {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const [key = '', ...options] = line.slice(0, colon).toUpperCase().split(';');
      const raw = line.slice(colon + 1);
      const value = (
        options.some((item) => item.includes('QUOTED-PRINTABLE')) ? quotedPrintable(raw) : raw
      )
        .replace(/\\n/giu, '\n')
        .replace(/\\([,;\\])/gu, '$1');
      const at = ['FN', 'TEL', 'EMAIL', 'NOTE'].indexOf(key.replace(/^ITEM\d+\./u, ''));
      if (at >= 0 && card[at] === '') card[at] = value.replace(/^tel:/iu, '');
    }
  }
  return rows;
}

export function readTable(name: string, bytes: Uint8Array): Cells {
  if (bytes.length > FILE_MAX_BYTES) throw new ImportFileError('too_big');
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  // Старый Excel (.xls) — другой формат: просим пересохранить, а не показываем мусор.
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new ImportFileError('old_excel');
  let rows: Cells;
  try {
    if (zip) rows = parseXlsx(bytes);
    else {
      const text = decode(bytes);
      if (text.includes('\u0000')) throw new ImportFileError('unreadable');
      rows =
        /\.vcf$/iu.test(name) || /^\s*BEGIN:VCARD/iu.test(text) ? parseVcard(text) : parseCsv(text);
    }
  } catch (error) {
    if (error instanceof ImportFileError) throw error;
    throw new ImportFileError('unreadable');
  }
  const filled = rows
    .map((row) => row.slice(0, COLUMNS_MAX).map(clean))
    .filter((row) => row.some(Boolean));
  if (filled.length === 0) throw new ImportFileError('empty');
  const width = Math.max(...filled.map((row) => row.length));
  return filled
    .slice(0, ROWS_MAX + 1)
    .map((row) => [...row, ...Array<string>(width - row.length).fill('')]);
}

const HEADERS: ReadonlyArray<readonly [ColumnRole, RegExp]> = [
  ['email', /e-?mail|почт/iu],
  ['phone', /тел|phone|моб|whats?app|ватсап|номер|контакт|contact/iu],
  ['tags', /тег|метк|групп|категор|сегмент|tag|label|group/iu],
  ['note', /замет|коммент|примеч|описан|note|comment/iu],
  ['name', /имя|фио|ф\.и\.о|клиент|фамил|отчеств|name|customer|client|аты/iu],
];
const looksPhone = (value: string) =>
  /^[\d\s()+.-]+$/u.test(value) && value.replace(/\D/gu, '').length >= 10;
const looksMail = (value: string) => /^\S+@\S+\.\S+$/u.test(value);

/** Первая строка — названия колонок? И что в какой колонке лежит. Владелец может поправить. */
export function guessColumns(table: Cells): { header: boolean; roles: ColumnRole[] } {
  const [first = []] = table;
  const header =
    !first.some((cell) => looksPhone(cell) || looksMail(cell)) &&
    first.some((cell) => HEADERS.some(([, words]) => words.test(cell)));
  const body = table.slice(header ? 1 : 0, 51);
  const share = (at: number, test: (value: string) => boolean) => {
    const values = body.map((row) => row[at] ?? '').filter(Boolean);
    return values.length === 0 ? 0 : values.filter(test).length / values.length;
  };
  const roles = first.map<ColumnRole>((title, at) => {
    const named = header ? HEADERS.find(([, words]) => words.test(title))?.[0] : undefined;
    if (share(at, looksMail) > 0.5) return 'email';
    if (share(at, looksPhone) > 0.5) return 'phone';
    // «Номер» бывает и номером строки.
    return named === 'phone' && share(at, (value) => /\d{7}/u.test(value)) === 0
      ? 'skip'
      : (named ?? 'skip');
  });
  if (!roles.includes('name')) {
    const words = roles.findIndex(
      (role, at) => role === 'skip' && share(at, (value) => /\p{L}{2}/u.test(value)) > 0.5,
    );
    if (words >= 0) roles[words] = 'name';
  }
  return { header, roles };
}

/** Выбранные колонки → клиенты. Фамилия и имя в разных колонках складываются; лишнее в заметке подписано. */
export function toRows(table: Cells, header: boolean, roles: readonly ColumnRole[]): ImportRow[] {
  const titles = header ? (table[0] ?? []) : [];
  return table.slice(header ? 1 : 0).map((cells) => {
    const of = (role: ColumnRole) =>
      roles.flatMap((item, at) => (item === role && cells[at] ? [{ value: cells[at], at }] : []));
    const note = of('note').map(({ value, at }) => {
      const title = titles[at];
      return title && !/замет|коммент|примеч|note|comment/iu.test(title)
        ? `${title}: ${value}`
        : value;
    });
    // Второй телефон и вторая почта не пропадают: они в заметке.
    const [phone, ...phones] = of('phone').map(({ value }) => value);
    const [email, ...emails] = of('email').map(({ value }) => value);
    return {
      name:
        of('name')
          .map(({ value }) => value)
          .join(' ') || null,
      phone: phone ?? null,
      email: email ?? null,
      note: [...note, ...phones, ...emails].join('\n').slice(0, CELL_MAX) || null,
      tags: of('tags')
        .flatMap(({ value }) =>
          value
            .split(/[,;]/u)
            .map((tag) => tag.trim().slice(0, 40))
            .filter(Boolean),
        )
        .slice(0, 20),
    };
  });
}

/** Части, которые сервер примет за один запрос. */
export function partsOf(rows: readonly ImportRow[]): ImportRow[][] {
  const parts: ImportRow[][] = [];
  let part: ImportRow[] = [];
  let chars = 0;
  for (const row of rows) {
    const size = JSON.stringify(row).length;
    if (part.length > 0 && (part.length >= PART_ROWS || chars + size > PART_CHARS)) {
      parts.push(part);
      part = [];
      chars = 0;
    }
    part.push(row);
    chars += size;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}
