/**
 * Поддельный Google Sheets API для таблицы цен агента-работника (builder/worker/catalog.ts): метаданные
 * файла, первая строка листов (`values:batchGet`) и строки листа (`values.get`). Только чтение.
 */

export const PRICE_SHEET_TOKEN = 'sheets-access-token';

interface FakeFile {
  title: string;
  /** Лист → строки (первая — заголовки). */
  sheets: Record<string, string[][]>;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/** `'Лист ''1'''!A2:J2001` → имя листа и номера первой и последней строки. */
function parseRange(range: string): { sheet: string; first: number; last: number } | null {
  const match = /^'((?:[^']|'')+)'!A(\d+):J(\d+)$/.exec(range);
  if (!match) return null;
  return { sheet: match[1].replace(/''/g, "'"), first: Number(match[2]), last: Number(match[3]) };
}

export function createFakePriceSheet() {
  const files = new Map<string, FakeFile>();
  const requests: string[] = [];
  /** Следующие ответы — этот HTTP-статус (401 — доступ отозван, 404 — файла нет, 503 — сбой). */
  let failWith: number | null = null;

  function rows(file: FakeFile, range: string): string[][] | null {
    const parsed = parseRange(range);
    if (!parsed || !(parsed.sheet in file.sheets)) return null;
    return file.sheets[parsed.sheet]
      .slice(parsed.first - 1, parsed.last)
      .map((row) => row.slice(0, 10));
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    requests.push(`${url.pathname}${url.search}`);
    const auth = new Headers(init?.headers).get('Authorization');
    if (failWith !== null) return json(failWith, { error: { code: failWith } });
    if (auth !== `Bearer ${PRICE_SHEET_TOKEN}`) return json(401, { error: { code: 401 } });
    const match = /^\/v4\/spreadsheets\/([^/]+)(?:\/(values:batchGet|values\/(.+)))?$/.exec(
      url.pathname,
    );
    const file = match ? files.get(decodeURIComponent(match[1])) : undefined;
    if (!match || !file) return json(404, { error: { code: 404 } });
    if (!match[2]) {
      return json(200, {
        properties: { title: file.title },
        sheets: Object.keys(file.sheets).map((title) => ({
          properties: { title, sheetType: 'GRID' },
        })),
      });
    }
    if (match[2] === 'values:batchGet') {
      const ranges = url.searchParams.getAll('ranges').map((range) => rows(file, range));
      if (ranges.some((value) => value === null)) return json(400, { error: { code: 400 } });
      return json(200, {
        valueRanges: ranges.map((value) => (value!.length > 0 ? { values: value } : {})),
      });
    }
    const values = rows(file, decodeURIComponent(match[3]));
    if (values === null) return json(400, { error: { code: 400 } });
    return json(200, values.length > 0 ? { values } : {});
  }) as typeof fetch;

  return {
    files,
    requests,
    fetchImpl,
    add(fileId: string, title: string, sheets: Record<string, string[][]>) {
      files.set(fileId, { title, sheets });
    },
    fail(status: number | null) {
      failWith = status;
    },
  };
}
