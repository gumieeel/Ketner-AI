/**
 * Листы «Сделки», «Деньги» и «Остатки» в таблице владельца (docs/SKILLS_V4.md, 3.5): Ketner переписывает свои
 * колонки целиком, обратно не читает. Колонки правее и другие листы не трогает: там могут быть формулы
 * владельца.
 *
 * Все листы уходят одним `batchUpdate`: он применяется целиком или никак. Повтор безвреден.
 */

import type { Cell, Table } from '../skills/export.js';
import {
  addSheet,
  cellData,
  freeTitle,
  request,
  scenarioTabId,
  sheetsOf,
  type SheetAccess,
} from './scenario-sheet.js';
import { GoogleSheetsError, neutralizeFormula } from './sheets.js';

export const TABLE_NOTE =
  'Этот лист обновляет Ketner. Правки в этих колонках пропадут — меняйте в кабинете. Свои формулы и заметки держите правее или на другом листе.';
const CUT_NOTE = 'Здесь последние записи, старые не поместились.';
/** Строка с пояснением и строка заголовков. */
const HEAD = 2;
const ROWS_MIN = 1_000;
const COLUMNS_MIN = 26;

export const tableTabId = (key: Table['key']) => scenarioTabId(`ketner:skill:${key}`);
/** Ссылка на лист. */
export const tableTabUrl = (spreadsheetId: string, key: Table['key']) =>
  `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit#gid=${tableTabId(key)}`;

/** Дата в таблицах Google — число дней с 30.12.1899. */
const serial = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000 + 25_569;

function requestsFor(
  table: Table,
  sheets: ReadonlyArray<{ id: number; title: string; rows: number; columns: number }>,
): Array<Record<string, unknown>> {
  const sheetId = tableTabId(table.key);
  const present = sheets.find(({ id }) => id === sheetId);
  const width = table.columns.length;
  const rowCount = Math.max(present?.rows ?? ROWS_MIN, table.rows.length + HEAD);
  const columnCount = Math.max(present?.columns ?? COLUMNS_MIN, width);
  const area = { sheetId, startColumnIndex: 0, endColumnIndex: width };
  const bold = (row: number, format: Record<string, unknown>) => ({
    repeatCell: {
      range: { ...area, startRowIndex: row, endRowIndex: row + 1 },
      cell: { userEnteredFormat: { textFormat: format } },
      fields: 'userEnteredFormat.textFormat',
    },
  });
  const grid = { rowCount, columnCount };
  const cell = (value: Cell, at: number) =>
    cellData(
      value !== null && table.columns[at]!.day
        ? serial(String(value))
        : typeof value === 'string'
          ? neutralizeFormula(value)
          : (value ?? undefined),
    );
  return [
    ...(present
      ? [
          {
            updateSheetProperties: {
              properties: { sheetId, gridProperties: grid },
              fields: 'gridProperties.rowCount,gridProperties.columnCount',
            },
          },
        ]
      : [
          addSheet(
            sheetId,
            freeTitle(
              table.title,
              sheets.map(({ title }) => title),
            ),
            { ...grid, frozenRowCount: HEAD },
          ),
          bold(0, { italic: true }),
          bold(1, { bold: true }),
          ...table.columns.flatMap(({ day }, at) =>
            day
              ? [
                  {
                    repeatCell: {
                      range: {
                        sheetId,
                        startRowIndex: HEAD,
                        startColumnIndex: at,
                        endColumnIndex: at + 1,
                      },
                      cell: {
                        userEnteredFormat: {
                          numberFormat: { type: 'DATE', pattern: 'dd.mm.yyyy' },
                        },
                      },
                      fields: 'userEnteredFormat.numberFormat',
                    },
                  },
                ]
              : [],
          ),
        ]),
    {
      // Всё, что в границах и не в строках, Google очищает: прежних записей ниже не остаётся.
      updateCells: {
        range: { ...area, startRowIndex: 0, endRowIndex: rowCount },
        rows: [
          { values: [cellData(table.cut ? `${CUT_NOTE} ${TABLE_NOTE}` : TABLE_NOTE)] },
          { values: table.columns.map(({ title }) => cellData(title)) },
          ...table.rows.map((row) => ({ values: row.map(cell) })),
        ],
        fields: 'userEnteredValue',
      },
    },
  ];
}

/** Переписать листы. Сбой — `GoogleSheetsError`; ответ мог и потеряться, но повтор безвреден. */
export async function writeTables(
  sheet: SheetAccess,
  tables: readonly Table[],
  again = true,
): Promise<void> {
  const sheets = await sheetsOf(sheet);
  try {
    await request(sheet, ':batchUpdate', {
      requests: tables.flatMap((table) => requestsFor(table, sheets)),
    });
  } catch (error) {
    // Два обновления разом: листы только что создало другое.
    const refused = error instanceof GoogleSheetsError && error.code === 'http_4xx';
    if (!again || !refused || (await sheetsOf(sheet)).length === sheets.length) throw error;
    await writeTables(sheet, tables, false);
  }
}
