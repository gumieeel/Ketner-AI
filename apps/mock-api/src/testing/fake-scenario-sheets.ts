/** Google Таблицы в памяти — только то, чем пользуются google/scenario-sheet.ts и table-sheet.ts. */

type Cell = string | number;
export interface FakeTab {
  title: string;
  rows: Cell[][];
  /** Размер листа: запись за его границы Google не примет. */
  size?: number;
}

interface CellData {
  userEnteredValue?: { stringValue?: string; numberValue?: number };
}
interface BatchRequest {
  addSheet?: {
    properties: { sheetId: number; title: string; gridProperties?: { rowCount: number } };
  };
  updateSheetProperties?: {
    properties: { sheetId: number; gridProperties: { rowCount: number } };
  };
  updateCells?: {
    start?: { sheetId: number; rowIndex: number; columnIndex: number };
    range?: { sheetId: number; endRowIndex: number; endColumnIndex: number };
    rows: Array<{ values: CellData[] }>;
  };
  appendCells?: { sheetId: number; rows: Array<{ values: CellData[] }> };
  deleteDimension?: { range: { sheetId: number; startIndex: number; endIndex: number } };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export function createFakeScenarioSheets() {
  const tabs = new Map<number, FakeTab>([[0, { title: 'Заявки', rows: [['Дата', 'Бот']] }]]);
  const state = {
    tabs,
    /** Сколько раз приходила запись. */
    writes: 0,
    /** Ответить этим статусом на следующую запись; `lost` — применить и оборвать связь. */
    nextWrite: null as number | 'lost' | 'lost_before' | null,
    /** Запись доходит не сразу: два запроса успевают прочитать одно и то же. */
    writeDelayMs: 0,
    /** Статус на любое чтение. */
    readStatus: 200,
  };

  const apply = (requests: BatchRequest[]) => {
    const copy = new Map(
      [...tabs].map(([id, tab]) => [id, { ...tab, rows: tab.rows.map((row) => [...row]) }]),
    );
    const cell = (data: CellData): Cell =>
      data.userEnteredValue?.stringValue ?? data.userEnteredValue?.numberValue ?? '';
    for (const request of requests) {
      if (request.addSheet) {
        const { sheetId, title, gridProperties } = request.addSheet.properties;
        if (copy.has(sheetId) || [...copy.values()].some((tab) => tab.title === title))
          return false;
        copy.set(sheetId, { title, rows: [], size: gridProperties?.rowCount ?? 1_000 });
      } else if (request.updateSheetProperties) {
        const { sheetId, gridProperties } = request.updateSheetProperties.properties;
        copy.get(sheetId)!.size = gridProperties.rowCount;
      } else if (request.updateCells?.range) {
        const { rows } = request.updateCells;
        const { sheetId, endRowIndex, endColumnIndex } = request.updateCells.range;
        const tab = copy.get(sheetId)!;
        if (rows.length > endRowIndex || endRowIndex > (tab.size ?? 1_000)) return false;
        for (let at = 0; at < Math.max(rows.length, tab.rows.length); at += 1) {
          const kept = tab.rows[at]?.slice(endColumnIndex) ?? [];
          const values = Array.from({ length: endColumnIndex }, (_, column) =>
            cell(rows[at]?.values[column] ?? {}),
          );
          tab.rows[at] = [...values, ...kept];
        }
      } else if (request.updateCells) {
        const { sheetId, rowIndex, columnIndex } = request.updateCells.start!;
        const row = (copy.get(sheetId)!.rows[rowIndex] ??= []);
        while (row.length < columnIndex) row.push('');
        request.updateCells.rows[0]!.values.forEach((data: CellData, index: number) => {
          row[columnIndex + index] = cell(data);
        });
      } else if (request.appendCells) {
        const tab = copy.get(request.appendCells.sheetId);
        if (!tab) return false;
        tab.rows.push(request.appendCells.rows[0]!.values.map(cell));
      } else if (request.deleteDimension) {
        const { sheetId, startIndex, endIndex } = request.deleteDimension.range;
        copy.get(sheetId)!.rows.splice(startIndex, endIndex - startIndex);
      }
    }
    tabs.clear();
    for (const [id, tab] of copy) tabs.set(id, tab);
    return true;
  };

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.endsWith(':batchUpdate')) {
      state.writes += 1;
      if (state.writeDelayMs > 0) await new Promise((done) => setTimeout(done, state.writeDelayMs));
      const mode = state.nextWrite;
      state.nextWrite = null;
      if (typeof mode === 'number') return json(mode, {});
      if (mode === 'lost_before') throw new Error('обрыв');
      const ok = apply(body.requests);
      if (mode === 'lost') throw new Error('обрыв');
      return json(ok ? 200 : 400, {});
    }
    if (state.readStatus !== 200) return json(state.readStatus, {});
    if (url.includes('/values:batchGetByDataFilter')) {
      const range = body.dataFilters[0].gridRange;
      const tab = tabs.get(range.sheetId);
      if (!tab) return json(400, {});
      const rows = tab.rows
        .slice(range.startRowIndex ?? 0, range.endRowIndex ?? undefined)
        .map((row) => row.slice(range.startColumnIndex ?? 0, range.endColumnIndex ?? undefined));
      return json(200, { valueRanges: [{ valueRange: rows.length > 0 ? { values: rows } : {} }] });
    }
    return json(200, {
      sheets: [...tabs].map(([sheetId, tab]) => ({
        properties: {
          ...(sheetId === 0 ? {} : { sheetId }),
          title: tab.title,
          gridProperties: { rowCount: tab.size ?? 1_000, columnCount: 26 },
        },
      })),
    });
  }) as typeof fetch;

  return { ...state, state, fetchImpl };
}
