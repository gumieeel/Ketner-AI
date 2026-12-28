import { callApi } from '@/features/builder/api';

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
