import { callApi } from '@/features/builder/api';
import type { Currency, Deal } from '@/features/deals/api';

/** Клиент «Клиентов» (`/api/customers`, docs/SKILLS_V4.md, 2.7): своя база вместо CRM. */

export const CUSTOMER_FILTERS = ['all', 'open', 'debt', 'quiet'] as const;
export type CustomerFilter = (typeof CUSTOMER_FILTERS)[number];

export interface Sum {
  currency: Currency;
  amount: number;
}
export interface CustomerFields {
  name: string | null;
  phone: string | null;
  email: string | null;
  note: string | null;
  tags: string[];
}
export interface Customer extends CustomerFields {
  id: string;
  /** Откуда карточка: из сделки, руками или из файла. */
  source: 'deal' | 'manual' | 'import';
  version: number;
  createdAt: string;
}
export interface CustomerRow extends Omit<CustomerFields, 'note'> {
  id: string;
  deals: number;
  openDeals: number;
  bought: Sum[];
  owes: Sum[];
  lastAt: string;
}
export interface CustomerPage {
  customers: CustomerRow[];
  /** Подходит под поиск и фильтр. */
  total: number;
  /** Всего в базе. */
  all: number;
  pageSize: number;
  /** Заявки сами становятся сделками и клиентами: «Продажи» включены. */
  auto: boolean;
}
export interface CustomerCard {
  customer: Customer;
  bought: Sum[];
  owes: Sum[];
  links: Array<{ app: 'whatsapp' | 'telegram'; url: string }>;
  deals: Deal[];
  documents: Array<{
    id: string;
    kind: 'offer' | 'invoice' | 'act' | 'contract';
    number: string;
    status: 'draft' | 'approved';
    amount: number | null;
    currency: Currency | null;
    createdAt: string;
  }>;
  payments: Array<Sum & { id: string; note: string | null; occurredOn: string }>;
  visits: Array<{
    id: string;
    service: string;
    startsAt: string;
    status: 'awaiting_owner' | 'confirmed' | 'cancelled';
  }>;
}
export type ImportRow = Partial<CustomerFields>;
export interface ImportResult {
  added: number;
  updated: number;
  same: number;
  empty: number;
  over: number;
}

const send = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});
const at = (id: string) => `/customers/${encodeURIComponent(id)}`;

export const customersApi = {
  list: (query: { q?: string; filter?: CustomerFilter; page?: number } = {}) => {
    const params = new URLSearchParams({
      ...(query.q ? { q: query.q } : {}),
      ...(query.filter && query.filter !== 'all' ? { filter: query.filter } : {}),
      ...(query.page ? { page: String(query.page) } : {}),
    });
    const text = params.toString();
    return callApi<CustomerPage>(`/customers${text ? `?${text}` : ''}`);
  },
  get: (id: string) => callApi<CustomerCard>(at(id)),
  create: (input: Partial<CustomerFields>) =>
    callApi<{ customer: Customer }>('/customers', send('POST', input)),
  change: (id: string, input: Partial<CustomerFields> & { version: number }) =>
    callApi<{ customer: Customer }>(at(id), send('PATCH', input)),
  erase: (id: string) => callApi<unknown>(at(id), { method: 'DELETE' }),
  import: (rows: ImportRow[]) => callApi<ImportResult>('/customers/import', send('POST', { rows })),
};
