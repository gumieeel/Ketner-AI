/**
 * Строки сценариев в Google Таблице владельца (docs/CORE_V3.md, разделы 3.2 и 6).
 *
 * У каждого сценария свой лист в той же таблице «Заявки Ketner»: лист «Заявки» с постоянными
 * колонками остаётся прежней доставке. Лист находится по числовому id, поэтому его можно
 * переименовать; колонки — по названиям, поэтому их можно переставить и добавить свои.
 *
 * - Последние колонки служебные: пометка пробы и id действия. По id видно, записана ли уже строка:
 *   перед записью он ищется всегда, поэтому повтор второй строки не создаёт.
 * - Новый лист, недостающие заголовки и строка уходят одним `batchUpdate`: он применяется целиком
 *   или никак.
 * - Значения — `stringValue` и `numberValue`: формулой ячейка стать не может.
 */

import { createHash } from 'node:crypto';
import { CELL_LIMIT, GoogleSheetsError, googleErrorCode } from './sheets.js';

export type SheetCell = string | number;

export const NOTE_COLUMN = 'Ketner: пометка';
export const ID_COLUMN = 'Ketner: ID';
export const TRIAL_NOTE = 'Проба';

const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
const TIMEOUT_MS = 20_000;
/** Название листа Google — до 100 знаков. */
const TITLE_CHARS = 80;
/** С запасом: колонки, которые владелец убрал из сценария, на листе остаются. */
const COLUMN_COUNT = 60;

/** Id листа: постоянный для сценария, положительный int32. Ноль — первый лист таблицы. */
export function scenarioTabId(scenarioId: string): number {
  return (createHash('sha256').update(scenarioId).digest().readUInt32BE(0) % 0x7ffffffe) + 1;
}

/** Открытая таблица владельца. */
export interface SheetAccess {
  accessToken: string;
  spreadsheetId: string;
  fetchImpl?: typeof fetch;
}
export interface ScenarioTab extends SheetAccess {
  scenarioId: string;
}

export interface ScenarioRow {
  /** Название сценария — для нового листа. */
  title: string;
  columns: readonly string[];
  cells: readonly SheetCell[];
  trial: boolean;
  /** Id действия в журнале. */
  id: string;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export async function request(
  tab: SheetAccess,
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await (tab.fetchImpl ?? fetch)(
      `${SHEETS_URL}/${encodeURIComponent(tab.spreadsheetId)}${path}`,
      {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${tab.accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
  } catch {
    throw new GoogleSheetsError('unavailable');
  }
  if (!response.ok) throw new GoogleSheetsError(googleErrorCode(response.status));
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

interface SheetProperties {
  sheetId?: unknown;
  title?: unknown;
  gridProperties?: { rowCount?: unknown; columnCount?: unknown };
}

/** Листы таблицы: id, название и размер. */
export async function sheetsOf(
  tab: SheetAccess,
): Promise<Array<{ id: number; title: string; rows: number; columns: number }>> {
  const body = await request(
    tab,
    '?fields=sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))',
  );
  const sheets = Array.isArray(body.sheets) ? body.sheets : [];
  return sheets.map(({ properties }: { properties?: SheetProperties }) => ({
    // У первого листа Google опускает нулевой id.
    id: Number(properties?.sheetId ?? 0),
    title: String(properties?.title ?? ''),
    rows: Number(properties?.gridProperties?.rowCount ?? 0),
    columns: Number(properties?.gridProperties?.columnCount ?? 0),
  }));
}

/** Значения листа; `range` — границы строк и колонок. Пустой хвост Google не присылает. */
async function read(tab: ScenarioTab, range: Record<string, number> = {}): Promise<SheetCell[][]> {
  const body = await request(tab, '/values:batchGetByDataFilter', {
    dataFilters: [{ gridRange: { sheetId: scenarioTabId(tab.scenarioId), ...range } }],
    majorDimension: 'ROWS',
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const ranges = Array.isArray(body.valueRanges) ? body.valueRanges : [];
  const values = (ranges[0] as { valueRange?: { values?: unknown } } | undefined)?.valueRange
    ?.values;
  if (!Array.isArray(values)) return [];
  return values.map((row: unknown) =>
    Array.isArray(row) ? row.map((cell) => (typeof cell === 'number' ? cell : String(cell))) : [],
  );
}

export const cellData = (value: SheetCell | undefined, bold = false) => {
  if (value === undefined || value === '') return {};
  const entered =
    typeof value === 'number'
      ? { numberValue: value }
      : { stringValue: value.slice(0, CELL_LIMIT - 1) };
  return {
    userEnteredValue: entered,
    ...(bold ? { userEnteredFormat: { textFormat: { bold: true } } } : {}),
  };
};

const headerIndex = (header: readonly SheetCell[], column: string) =>
  header.findIndex((cell) => same(String(cell), column));

/** Заголовки листа вместе с теми, которых на нём ещё нет: новые — в конец. */
function withMissing(header: readonly SheetCell[], columns: readonly string[]): string[] {
  const full = header.map(String);
  for (const column of columns) if (headerIndex(full, column) === -1) full.push(column);
  return full;
}

function appendRequests(sheetId: number, header: readonly SheetCell[], row: ScenarioRow) {
  const full = withMissing(header, [...row.columns, NOTE_COLUMN, ID_COLUMN]);
  const values: SheetCell[] = [];
  row.columns.forEach((column, index) => {
    values[headerIndex(full, column)] = row.cells[index] ?? '';
  });
  values[headerIndex(full, NOTE_COLUMN)] = row.trial ? TRIAL_NOTE : '';
  values[headerIndex(full, ID_COLUMN)] = row.id;
  const added = full.slice(header.length);
  return [
    ...(added.length > 0
      ? [
          {
            updateCells: {
              start: { sheetId, rowIndex: 0, columnIndex: header.length },
              rows: [{ values: added.map((title) => cellData(title, true)) }],
              fields: 'userEnteredValue,userEnteredFormat.textFormat.bold',
            },
          },
        ]
      : []),
    {
      appendCells: {
        sheetId,
        rows: [{ values: Array.from(values, (value) => cellData(value)) }],
        fields: 'userEnteredValue',
      },
    },
  ];
}

/** Название нового листа: занятое получает номер. */
export function freeTitle(wanted: string, taken: readonly string[]): string {
  const base = wanted.trim().slice(0, TITLE_CHARS) || 'Ketner';
  let title = base;
  for (let n = 2; taken.some((item) => same(item, title)); n += 1) title = `${base} (${n})`;
  return title;
}

export const addSheet = (
  sheetId: number,
  title: string,
  gridProperties: { rowCount: number; columnCount: number; frozenRowCount: number },
) => ({ addSheet: { properties: { sheetId, title, gridProperties } } });

/** Номер строки с этим действием (с нуля); `-1` — нет. */
async function rowOf(tab: ScenarioTab, header: readonly SheetCell[], id: string): Promise<number> {
  const column = headerIndex(header, ID_COLUMN);
  if (column === -1) return -1;
  const ids = await read(tab, { startColumnIndex: column, endColumnIndex: column + 1 });
  return ids.findIndex((row) => row[0] === id);
}

/** Ссылка на лист сценария. */
export function scenarioTabUrl(spreadsheetId: string, scenarioId: string): string {
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit#gid=${scenarioTabId(scenarioId)}`;
}

export type WriteOutcome =
  | 'written'
  /** Эта строка уже есть. */
  | 'present'
  /** Запрос на запись ушёл, а ответа нет или сбой у Google: строка могла появиться. */
  | 'unknown';

/**
 * Записать строку. `GoogleSheetsError` — точно не записано: сбой чтения до записи или отказ Google
 * с кодом 4xx.
 */
export async function writeScenarioRow(tab: ScenarioTab, row: ScenarioRow): Promise<WriteOutcome> {
  const sheetId = scenarioTabId(tab.scenarioId);
  const existing = await sheetsOf(tab);
  const creating = !existing.some((item) => item.id === sheetId);
  let requests: Array<Record<string, unknown>>;
  if (!creating) {
    const [header = []] = await read(tab, { startRowIndex: 0, endRowIndex: 1 });
    if ((await rowOf(tab, header, row.id)) !== -1) return 'present';
    requests = appendRequests(sheetId, header, row);
  } else {
    const title = freeTitle(
      row.title,
      existing.map((item) => item.title),
    );
    requests = [
      addSheet(sheetId, title, { rowCount: 1_000, columnCount: COLUMN_COUNT, frozenRowCount: 1 }),
      ...appendRequests(sheetId, [], row),
    ];
  }
  try {
    await request(tab, ':batchUpdate', { requests });
    return 'written';
  } catch (error) {
    const code = error instanceof GoogleSheetsError ? error.code : 'unavailable';
    if (code === 'unavailable' || code === 'http_5xx') return 'unknown';
    // Две первые заявки разом: лист уже создала другая, теперь строка просто добавится.
    if (
      creating &&
      code === 'http_4xx' &&
      (await sheetsOf(tab)).some((item) => item.id === sheetId)
    ) {
      return writeScenarioRow(tab, row);
    }
    throw error;
  }
}

/** Есть ли на листе строка этого действия. Нет листа — нет и строки. */
export async function hasScenarioRow(tab: ScenarioTab, id: string): Promise<boolean> {
  const sheetId = scenarioTabId(tab.scenarioId);
  if (!(await sheetsOf(tab)).some((item) => item.id === sheetId)) return false;
  const [header = []] = await read(tab, { startRowIndex: 0, endRowIndex: 1 });
  return (await rowOf(tab, header, id)) !== -1;
}

export type RemoveOutcome = 'removed' | 'gone' | 'changed';

/** Апостроф перед «формулой» Google может и не вернуть. */
const plain = (value: SheetCell | undefined) => String(value ?? '').replace(/^'/, '');

/**
 * Убрать строку (раздел 6): только если владелец её не менял — ни наших значений, ни своих колонок
 * рядом. Между чтением и удалением есть доля секунды: если строки за это время сдвинут, удалится
 * соседняя. Прежний вид таблицы остаётся в истории версий Google.
 */
export async function removeScenarioRow(
  tab: ScenarioTab,
  row: Pick<ScenarioRow, 'columns' | 'cells' | 'id'>,
): Promise<RemoveOutcome> {
  const sheetId = scenarioTabId(tab.scenarioId);
  if (!(await sheetsOf(tab)).some((item) => item.id === sheetId)) return 'gone';
  const [header = []] = await read(tab, { startRowIndex: 0, endRowIndex: 1 });
  const index = await rowOf(tab, header, row.id);
  if (index === -1) return 'gone';
  const [actual = []] = await read(tab, { startRowIndex: index, endRowIndex: index + 1 });

  if (actual[headerIndex(header, ID_COLUMN)] !== row.id) return 'changed';
  const ours = new Map(
    row.columns.map((column, at) => [headerIndex(header, column), row.cells[at]] as const),
  );
  const service = [NOTE_COLUMN, ID_COLUMN].map((column) => headerIndex(header, column));
  const width = Math.max(actual.length, header.length);
  for (let at = 0; at < width; at += 1) {
    if (!service.includes(at) && plain(actual[at]) !== plain(ours.get(at))) return 'changed';
  }
  // Колонку переименовали или убрали: то, что мы записали, уже не там.
  if (ours.has(-1)) return 'changed';

  await request(tab, ':batchUpdate', {
    requests: [
      {
        deleteDimension: {
          range: { sheetId, dimension: 'ROWS', startIndex: index, endIndex: index + 1 },
        },
      },
    ],
  });
  return 'removed';
}
