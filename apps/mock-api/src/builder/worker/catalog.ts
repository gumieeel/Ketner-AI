/**
 * Цены и наличие из Google Таблицы владельца (docs/AGENT_WORKER_V1.md, 3.2 и 5.4).
 *
 * - **Доступ — только к выбранному файлу.** Владелец выбирает таблицу в Google Picker с номером
 *   проекта Ketner; разрешение `drive.file` подключения Таблицы (`google_connections`) даёт доступ
 *   ровно к этому файлу. Токен — тот же, что у кнопки «Выбрать прежнюю таблицу».
 * - **Только чтение:** `values.get` выбранного листа, не больше 2 000 строк и 10 колонок. Кэш в
 *   памяти — 5 минут на агента; «Обновить сейчас» его сбрасывает.
 * - **Модель получает только найденные строки**, не всю таблицу; каждое значение — текст ячейки, не
 *   длиннее 100 символов, без управляющих символов.
 */

import { googleErrorCode } from '../../google/sheets.js';

const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
export const CATALOG_MAX_ROWS = 2000;
export const CATALOG_MAX_COLUMNS = 10;
export const CATALOG_CACHE_MS = 5 * 60_000;
/** Сбой чтения помнится минуту: разговор не стучится в Google на каждом вопросе. */
export const CATALOG_FAILURE_MS = 60_000;
export const CATALOG_CELL_CHARS = 100;
/** Строк в ответе инструмента — не больше. */
export const CATALOG_MATCHES = 10;
/** Листов в предпросмотре — не больше. */
const PREVIEW_SHEETS = 20;
const LAST_COLUMN = 'J';

/** Колонки таблицы по номеру (0 — A): название обязательно, остальные — если есть. */
export interface CatalogColumns {
  name: number;
  price?: number;
  stock?: number;
  unit?: number;
}

export interface CatalogSettings {
  fileId: string;
  /** Название файла в Google — только для показа владельцу. */
  title: string;
  sheet: string;
  columns: CatalogColumns;
}

export interface CatalogItem {
  name: string;
  price: string | null;
  stock: string | null;
  unit: string | null;
}

/**
 * Сбой чтения: `reconnect` — доступ к Google отозван (нужно подключить Таблицу снова);
 * `no_access` — файла нет или Ketner к нему больше не допущен; `no_sheet` — листа нет;
 * `unavailable` — Google не ответил.
 */
export type CatalogFailure = 'reconnect' | 'no_access' | 'no_sheet' | 'unavailable';

export class CatalogError extends Error {
  constructor(readonly code: CatalogFailure) {
    super(`catalog: ${code}`);
    this.name = 'CatalogError';
  }
}

/** Текст ячейки для модели и владельца: без управляющих символов, не длиннее 100 знаков. */
export function cellText(value: unknown): string {
  const text = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return clean.length > CATALOG_CELL_CHARS ? `${clean.slice(0, CATALOG_CELL_CHARS - 1)}…` : clean;
}

/** Диапазон листа в нотации A1: имя в кавычках, кавычка внутри удваивается. */
export function sheetRange(sheet: string, cells: string): string {
  return `'${sheet.replace(/'/g, "''")}'!${cells}`;
}

async function getJson(url: URL, token: string, fetchImpl: typeof fetch): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new CatalogError('unavailable');
  }
  if (!response.ok) {
    const code = googleErrorCode(response.status);
    if (code === 'invalid_grant') throw new CatalogError('reconnect');
    if (code === 'forbidden' || code === 'not_found') throw new CatalogError('no_access');
    // 400 — диапазона нет: такого листа в таблице нет.
    if (response.status === 400) throw new CatalogError('no_sheet');
    throw new CatalogError('unavailable');
  }
  return response.json().catch(() => {
    throw new CatalogError('unavailable');
  });
}

/** Название файла, листы и первая строка каждого листа (заголовки колонок A–J). */
export async function previewCatalog(
  token: string,
  fileId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ title: string; sheets: { title: string; headers: string[] }[] }> {
  const meta = new URL(`${SHEETS_URL}/${encodeURIComponent(fileId)}`);
  meta.searchParams.set('fields', 'properties.title,sheets.properties(title,sheetType)');
  const body = (await getJson(meta, token, fetchImpl)) as {
    properties?: { title?: unknown };
    sheets?: { properties?: { title?: unknown; sheetType?: unknown } }[];
  };
  const titles = (body.sheets ?? [])
    .map((sheet) => sheet.properties)
    .filter((p) => typeof p?.title === 'string' && (p.sheetType ?? 'GRID') === 'GRID')
    .map((p) => p!.title as string)
    .slice(0, PREVIEW_SHEETS);
  if (titles.length === 0) return { title: cellText(body.properties?.title), sheets: [] };
  const batch = new URL(`${SHEETS_URL}/${encodeURIComponent(fileId)}/values:batchGet`);
  for (const title of titles)
    batch.searchParams.append('ranges', sheetRange(title, `A1:${LAST_COLUMN}1`));
  batch.searchParams.set('majorDimension', 'ROWS');
  const values = (await getJson(batch, token, fetchImpl)) as {
    valueRanges?: { values?: unknown[][] }[];
  };
  return {
    title: cellText(body.properties?.title),
    sheets: titles.map((title, index) => ({
      title,
      headers: (values.valueRanges?.[index]?.values?.[0] ?? [])
        .slice(0, CATALOG_MAX_COLUMNS)
        .map(cellText),
    })),
  };
}

/** Строки листа без заголовка: не больше 2 000, только колонки A–J; пустое название — пропуск. */
export async function readCatalog(
  token: string,
  catalog: Pick<CatalogSettings, 'fileId' | 'sheet' | 'columns'>,
  fetchImpl: typeof fetch = fetch,
): Promise<CatalogItem[]> {
  const url = new URL(
    `${SHEETS_URL}/${encodeURIComponent(catalog.fileId)}/values/${encodeURIComponent(
      sheetRange(catalog.sheet, `A2:${LAST_COLUMN}${CATALOG_MAX_ROWS + 1}`),
    )}`,
  );
  url.searchParams.set('majorDimension', 'ROWS');
  url.searchParams.set('valueRenderOption', 'FORMATTED_VALUE');
  const body = (await getJson(url, token, fetchImpl)) as { values?: unknown[][] };
  const pick = (row: unknown[], column: number | undefined) => {
    if (column === undefined) return null;
    const value = cellText(row[column]);
    return value === '' ? null : value;
  };
  return (body.values ?? [])
    .slice(0, CATALOG_MAX_ROWS)
    .map((row) => ({
      name: cellText(row[catalog.columns.name]),
      price: pick(row, catalog.columns.price),
      stock: pick(row, catalog.columns.stock),
      unit: pick(row, catalog.columns.unit),
    }))
    .filter((item) => item.name !== '');
}

const normalize = (value: string) => value.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');

/**
 * Поиск по названию: все слова запроса есть в названии (без регистра, «ё» = «е»). Сначала точное
 * совпадение и начало названия.
 */
export function findItems(items: readonly CatalogItem[], query: string): CatalogItem[] {
  const words = normalize(query).trim().split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const whole = words.join(' ');
  return items
    .map((item) => ({ item, name: normalize(item.name) }))
    .filter(({ name }) => words.every((word) => name.includes(word)))
    .sort(
      (a, b) =>
        Number(b.name === whole) - Number(a.name === whole) ||
        Number(b.name.startsWith(whole)) - Number(a.name.startsWith(whole)) ||
        a.name.length - b.name.length,
    )
    .slice(0, CATALOG_MATCHES)
    .map(({ item }) => item);
}

export interface CatalogDeps {
  /** Access-токен подключения Таблицы (`drive.file`); сбой — исключение с `code`. */
  token: (userId: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Чтение с кэшем на 5 минут: ключ — агент, файл и лист. */
export class CatalogReader {
  private readonly cache = new Map<string, { at: number; items: CatalogItem[] }>();
  private readonly failures = new Map<string, { at: number; code: CatalogFailure }>();
  private readonly now: () => number;

  constructor(private readonly deps: CatalogDeps) {
    this.now = deps.now ?? Date.now;
  }

  private key(solutionId: string, catalog: Pick<CatalogSettings, 'fileId' | 'sheet'>) {
    return `${solutionId}|${catalog.fileId}|${catalog.sheet}`;
  }

  async token(userId: string): Promise<string> {
    try {
      return await this.deps.token(userId);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      throw new CatalogError(
        code === 'invalid_grant' || code === 'token_unreadable' || code === 'disconnected'
          ? 'reconnect'
          : 'unavailable',
      );
    }
  }

  async preview(userId: string, fileId: string) {
    return previewCatalog(await this.token(userId), fileId, this.deps.fetchImpl);
  }

  /** Строки таблицы и когда они прочитаны. `fresh` — мимо кэша. */
  async items(
    userId: string,
    solutionId: string,
    catalog: Pick<CatalogSettings, 'fileId' | 'sheet' | 'columns'>,
    fresh = false,
  ): Promise<{ items: CatalogItem[]; at: number }> {
    const key = this.key(solutionId, catalog);
    const cached = this.cache.get(key);
    if (!fresh && cached && this.now() - cached.at < CATALOG_CACHE_MS) return cached;
    const failed = this.failures.get(key);
    if (!fresh && failed && this.now() - failed.at < CATALOG_FAILURE_MS) {
      throw new CatalogError(failed.code);
    }
    try {
      const items = await readCatalog(await this.token(userId), catalog, this.deps.fetchImpl);
      const entry = { at: this.now(), items };
      this.failures.delete(key);
      this.cache.set(key, entry);
      return entry;
    } catch (error) {
      const code = error instanceof CatalogError ? error.code : 'unavailable';
      this.failures.set(key, { at: this.now(), code });
      throw error instanceof CatalogError ? error : new CatalogError(code);
    }
  }

  /** Сбросить кэш агента (смена таблицы, «Обновить сейчас»). */
  forget(solutionId: string): void {
    for (const map of [this.cache, this.failures]) {
      for (const key of map.keys()) if (key.startsWith(`${solutionId}|`)) map.delete(key);
    }
  }
}
