import { callApi } from '@/features/builder/api';
import type { Currency } from '@/features/deals/api';
import type { EXPENSE_CATEGORIES } from '@/features/ledger/api';

/** Клиент документов (`/api/papers`, docs/SKILLS_V4.md, 4.1): чеки, счета, накладные, акты, договоры. */

export const PAPER_KINDS = ['receipt', 'invoice', 'waybill', 'act', 'contract', 'other'] as const;
export type PaperKind = (typeof PAPER_KINDS)[number];
export type PaperField = 'amount' | 'date' | 'due' | 'number' | 'counterparty';

export interface PaperFields {
  kind: PaperKind;
  counterparty: string | null;
  number: string | null;
  /** День, `2027-01-14`. */
  docDate: string | null;
  dueOn: string | null;
  amount: number | null;
  currency: Currency;
  category: (typeof EXPENSE_CATEGORIES)[number];
}

export interface Paper extends Omit<PaperFields, 'currency'> {
  id: string;
  currency: string | null;
  items: Array<{ name: string; sum: number | null }>;
  /** ИИ прочитал неуверенно: сверить с листом. */
  unsure: PaperField[];
  source: 'telegram' | 'web';
  deal: string | null;
  /** Расход по документу записан. */
  recorded: boolean;
  dismissed: boolean;
  /** Похожий документ уже записан: возможно, второй снимок. */
  twin: boolean;
  createdAt: string;
}

export interface PaperList {
  currency: Currency;
  today: string;
  papers: Paper[];
}

/** Страницы одного документа картинками или текст из PDF. */
export type PaperUpload = { images: string[] } | { text: string; cut: boolean };

const send = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});
const at = (id: string) => `/papers/${encodeURIComponent(id)}`;

export const papersApi = {
  list: () => callApi<PaperList>('/papers'),
  upload: (input: PaperUpload) => callApi<{ paper: Paper }>('/papers', send('POST', input)),
  fill: (id: string, fields: PaperFields) =>
    callApi<{ paper: Paper }>(at(id), send('PATCH', { fields })),
  dismiss: (id: string, dismissed: boolean) =>
    callApi<{ paper: Paper }>(at(id), send('PATCH', { dismissed })),
  spend: (id: string) => callApi<{ paper: Paper }>(`${at(id)}/expense`, send('POST', {})),
};
