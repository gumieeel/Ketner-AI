import { callApi } from '@/features/builder/api';

/** Клиент «Остатков» (`/api/stock`, docs/SKILLS_V4.md, 3.4): только после входа и пока они открыты. */

export const STOCK_UNITS = ['pcs', 'kg', 'g', 'l', 'ml', 'm', 'm2', 'pack'] as const;
export type StockUnit = (typeof STOCK_UNITS)[number];
/** `recount` — владелец пересчитал: в запросе — сколько стало, в журнале — разница. */
export const STOCK_REASONS = ['in', 'sold', 'used', 'lost', 'recount'] as const;
export type StockReason = (typeof STOCK_REASONS)[number];

export interface StockItem {
  id: string;
  name: string;
  unit: StockUnit;
  left: number;
  /** Предупредить, когда осталось столько или меньше. */
  lowAt: number | null;
  low: boolean;
}

export interface StockMove {
  id: string;
  quantity: number;
  reason: StockReason;
  /** Отменено: видно, но в остаток не входит. */
  voided: boolean;
  createdAt: string;
}

const send = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});
const at = (id: string) => `/stock/${encodeURIComponent(id)}`;

export const stockApi = {
  list: () => callApi<{ items: StockItem[]; limit: number }>('/stock'),
  get: (id: string) => callApi<{ item: StockItem; moves: StockMove[] }>(at(id)),
  create: (input: { name: string; unit: StockUnit; left: number; lowAt: number | null }) =>
    callApi<{ item: StockItem }>('/stock', send('POST', input)),
  change: (id: string, input: { name?: string; lowAt?: number | null; archived?: true }) =>
    callApi<{ item: StockItem }>(at(id), send('PATCH', input)),
  /** `key` — одно нажатие, одна запись. */
  move: (id: string, input: { reason: StockReason; quantity: number; key: string }) =>
    callApi<{ item: StockItem; move: StockMove | null }>(`${at(id)}/moves`, send('POST', input)),
  undo: (moveId: string, voided: boolean) =>
    callApi<{ item: StockItem; move: StockMove }>(
      `/stock/moves/${encodeURIComponent(moveId)}`,
      send('PATCH', { voided }),
    ),
};
