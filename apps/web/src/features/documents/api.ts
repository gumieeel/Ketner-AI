import { callApi } from '@/features/builder/api';
import { downloadFile } from '@/features/exports/api';
import type { ExtractedDocument } from '@/features/study/extract';

/** Клиент своих документов (`/api/document-templates`, docs/SKILLS_V4.md, 4.3). */

export type TemplateKind = 'invoice' | 'act' | 'contract';
export interface BusinessCard {
  name: string;
  details: string;
}
export interface DocumentTemplate {
  kind: TemplateKind;
  /** `null` — стандартный текст; у договора его нет. */
  body: string | null;
  fields: string[];
}
export interface TemplateList {
  business: BusinessCard | null;
  /** Поля, которые заполняет сам Ketner. */
  ownFields: string[];
  templates: DocumentTemplate[];
}
/** Место в тексте, которое меняется от клиента к клиенту. */
export interface FoundField {
  from: number;
  to: number;
  field: string;
}

export interface DocumentLine {
  title: string;
  qty: number;
  unit: string | null;
  price: number | null;
  /** Скидка на позицию, %. */
  discount: number;
}
/** КП, счёт, акт или договор для клиента. */
export interface OwnerDocument {
  id: string;
  kind: TemplateKind | 'offer';
  number: string;
  customer: string | null;
  ready: boolean;
  lines: Array<DocumentLine & { total: number | null }>;
  amount: number | null;
  currency: string;
  day: string | null;
  dueOn: string | null;
  /** Текст — из шаблона владельца. */
  own: boolean;
  fields: Array<{ key: string; name: string; value: string }>;
  link: string | null;
  linkUntil: string | null;
  viewedAt: string | null;
  createdAt: string;
}
export interface DocumentPatch {
  customer: string;
  lines: DocumentLine[];
  fields: Record<string, string>;
}

/** Документ бизнеса, по которому отвечает бот. */
export interface BusinessFile {
  id: string;
  name: string;
  /** Агенты отвечают по нему клиентам. */
  forCustomers: boolean;
  createdAt: string;
}
export interface BusinessFiles {
  files: BusinessFile[];
}

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export const documentsApi = {
  templates: () => callApi<TemplateList>('/document-templates'),
  find: (text: string) =>
    callApi<{ text: string; found: FoundField[]; cut: boolean }>(
      '/document-templates/fields',
      send('POST', { text }),
    ),
  save: (kind: TemplateKind, body: string) =>
    callApi<TemplateList>(`/document-templates/${kind}`, send('PUT', { body })),
  drop: (kind: TemplateKind) =>
    callApi<TemplateList>(`/document-templates/${kind}`, send('DELETE')),
  business: (card: BusinessCard) => callApi<TemplateList>('/business-card', send('PUT', card)),
};

type One = { document: OwnerDocument };
const at = (id: string, path = '') => `/documents/${encodeURIComponent(id)}${path}`;
export const outgoingApi = {
  list: () => callApi<{ documents: OwnerDocument[] }>('/documents'),
  edit: (id: string, patch: DocumentPatch) => callApi<One>(at(id), send('PATCH', patch)),
  remove: (id: string) => callApi<{ ok: true }>(at(id), send('DELETE')),
  erase: (id: string) => callApi<{ ok: true }>(at(id, '/customer'), send('DELETE')),
  approve: (id: string) => callApi<One>(at(id, '/approve'), send('POST')),
  pdf: (id: string) => downloadFile(at(id, '/pdf'), 'document.pdf'),
  openLink: (id: string) => callApi<One>(at(id, '/link'), send('POST')),
  closeLink: (id: string) => callApi<One>(at(id, '/link'), send('DELETE')),
};

export const filesApi = {
  list: () => callApi<BusinessFiles>('/business-files'),
  add: (document: ExtractedDocument) =>
    callApi<{ file: BusinessFile; duplicate: boolean }>('/business-files', send('POST', document)),
  open: (id: string, forCustomers: boolean) =>
    callApi<{ file: BusinessFile }>(
      `/business-files/${encodeURIComponent(id)}`,
      send('PATCH', { forCustomers }),
    ),
  remove: (id: string) =>
    callApi<{ ok: true }>(`/business-files/${encodeURIComponent(id)}`, send('DELETE')),
};

/** Текст, где найденные места стали полями `{{…}}`. */
export function withFields(text: string, found: readonly FoundField[]): string {
  let result = '';
  let at = 0;
  for (const { from, to, field } of found) {
    result += `${text.slice(at, from)}{{${field}}}`;
    at = to;
  }
  return result + text.slice(at);
}

/** Имена полей в тексте, без повторов. */
export function fieldNames(body: string): string[] {
  const names = [...body.matchAll(/\{\{\s*([^{}\n]{1,80}?)\s*\}\}/gu)].map((mark) =>
    mark[1] === 'lines' ? 'позиции' : mark[1]!.replace(/\s+/gu, ' '),
  );
  return [...new Map(names.map((name) => [name.toLowerCase(), name])).values()];
}
