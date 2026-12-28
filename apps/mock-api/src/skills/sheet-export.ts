/**
 * Листы «Сделки», «Деньги» и «Остатки» в Google Таблице владельца (docs/SKILLS_V4.md, 3.5): раз в сутки и по
 * кнопке. Включает владелец. Обратно Ketner ничего не читает.
 */

import type { SheetsDelivery } from '../google/delivery.js';
import { tableTabUrl, writeTables } from '../google/table-sheet.js';
import { digestPeriod } from '../mail/digest.js';
import type { DealStore } from './deal-store.js';
import { EXPORT_ROWS, dealsTable, ledgerTable, stockTable, type Table } from './export.js';
import type { ExportStore } from './export-store.js';
import type { LedgerStore } from './ledger-store.js';
import type { StockStore } from './stock-store.js';

/** Раньше утреннего списка: к началу дня таблица свежая. */
export const SHEET_HOUR = 6;
const CHECK_EVERY = 10 * 60_000;
const ACCOUNTS = 1_000;
/** Такой сбой пройдёт сам: попробуем в этот же день ещё раз. */
const PASSING = new Set(['unavailable', 'http_5xx', 'quota']);
/** Все записи: раньше 2000 года учёт не ведут. */
const ALL_DAYS = { from: '2000-01-01', to: '2999-12-31' };

export interface SheetExportDeps {
  enabledFor: (userId: string) => boolean;
  store: () => ExportStore | null;
  deals: () => Pick<DealStore, 'settings' | 'all'> | null;
  ledger: () => Pick<LedgerStore, 'list'> | null;
  stock: () => Pick<StockStore, 'items' | 'used'> | null;
  sheets: Pick<SheetsDelivery, 'withSheet' | 'available'>;
  connection: (userId: string) => { status: string; spreadsheetId: string | null } | undefined;
  timeZoneOf: (userId: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface SheetView {
  /** `false` — Google Таблицы аккаунту не открыты. */
  available: boolean;
  connected: boolean;
  enabled: boolean;
  at: string | null;
  error: string | null;
  url: string | null;
}

export class SheetExport {
  private readonly now: () => number;
  private checkedAt = 0;
  private busy = false;

  constructor(private readonly deps: SheetExportDeps) {
    this.now = deps.now ?? Date.now;
  }

  async view(userId: string): Promise<SheetView> {
    const settings = await this.deps.store()!.settings(userId);
    const connection = this.deps.connection(userId);
    return {
      ...settings,
      available: this.deps.sheets.available(userId),
      connected: connection?.status === 'connected',
      url:
        settings.at && connection?.spreadsheetId
          ? tableTabUrl(connection.spreadsheetId, 'ledger')
          : null,
    };
  }

  save(userId: string, enabled: boolean): Promise<void> {
    return this.deps.store()!.save(userId, { enabled });
  }

  /** Обновить листы сейчас; `null` — получилось, иначе код сбоя. */
  async run(userId: string): Promise<string | null> {
    const store = this.deps.store()!;
    const result = await this.deps.sheets.withSheet(userId, async (sheet) =>
      writeTables(
        { ...sheet, ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}) },
        await this.tables(userId),
      ),
    );
    const at = new Date(this.now()).toISOString();
    await store.save(userId, result.ok ? { at, error: null } : { error: result.code });
    return result.ok ? null : result.code;
  }

  private async tables(userId: string): Promise<Table[]> {
    const deals = this.deps.deals()!;
    const { enabled } = await deals.settings(userId);
    const stock = this.deps.stock()!;
    const [entries, found, items, stocked, timeZone] = await Promise.all([
      this.deps.ledger()!.list(userId, ALL_DAYS, EXPORT_ROWS, false),
      enabled ? deals.all(userId, EXPORT_ROWS) : [],
      stock.items(userId),
      stock.used(userId),
      this.deps.timeZoneOf(userId),
    ]);
    return [
      ledgerTable(entries, entries.length === EXPORT_ROWS),
      ...(enabled ? [dealsTable(found, timeZone, found.length === EXPORT_ROWS)] : []),
      ...(stocked ? [stockTable(items)] : []),
    ];
  }

  /** Сколько таблиц обновлено. */
  async sweep(): Promise<number> {
    const store = this.deps.store();
    const now = this.now();
    if (!store || this.busy || now - this.checkedAt < CHECK_EVERY) return 0;
    this.busy = true;
    this.checkedAt = now;
    let written = 0;
    try {
      for (const { userId, day } of await store.accounts(ACCOUNTS)) {
        if (!this.deps.enabledFor(userId)) continue;
        try {
          const today = digestPeriod(now, SHEET_HOUR, await this.deps.timeZoneOf(userId))?.today;
          if (!today || day === today || !(await store.claimDay(userId, today))) continue;
          const failure = await this.run(userId);
          if (!failure) written += 1;
          else if (PASSING.has(failure)) await store.releaseDay(userId, today);
        } catch (error) {
          console.error(
            `[skills] таблица не обновлена: ${error instanceof Error ? error.name : 'unknown'}`,
          );
        }
      }
    } finally {
      this.busy = false;
    }
    return written;
  }
}
