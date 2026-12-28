import { callApi } from '@/features/builder/api';
import { DiscoveryApiError } from '@/features/discovery/api';

/** «Что знает агент» (docs/CORE_V3.md, раздел 4): факты и правила, которые подтвердил владелец. */

export type FactKind = 'fact' | 'rule';

export interface AgentFact {
  id: string;
  kind: FactKind;
  text: string;
  /** `proposed` — ИИ предложил, агент этого ещё не знает. */
  status: 'proposed' | 'active';
  source: 'draft_edit' | 'owner_reply' | 'letter_edit' | 'command' | 'manual';
  /** Факт, который это предложение заменит. */
  replaces: string | null;
  /** За этим следят настройки записи: одного факта мало. */
  settings?: 'price' | 'schedule' | null;
  createdAt: string;
  updatedAt: string;
}

export const FACT_MAX = 300;

/** Аккаунту ещё не открыто. */
export const isClosed = (error: unknown) =>
  error instanceof DiscoveryApiError && error.code === 'feature_unavailable';

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export function factsApi(agentId: string) {
  const call = <T>(path = '', init?: RequestInit) =>
    callApi<T>(`/solutions/${encodeURIComponent(agentId)}/facts${path}`, init);
  const at = (id: string) => `/${encodeURIComponent(id)}`;
  return {
    list: () => call<{ facts: AgentFact[] }>(),
    add: (kind: FactKind, text: string) =>
      call<{ fact: AgentFact }>('', send('POST', { kind, text })),
    edit: (id: string, text: string) => call<{ fact: AgentFact }>(at(id), send('PUT', { text })),
    remove: (id: string) => call<void>(at(id), send('DELETE')),
    remember: (id: string, text?: string) =>
      call<{ fact: AgentFact }>(
        `${at(id)}/decision`,
        send('POST', { remember: true, ...(text === undefined ? {} : { text }) }),
      ),
    dismiss: (id: string) => call<void>(`${at(id)}/decision`, send('POST', { remember: false })),
  };
}
