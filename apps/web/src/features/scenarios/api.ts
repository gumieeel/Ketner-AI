import { callApi } from '@/features/builder/api';
import { DiscoveryApiError } from '@/features/discovery/api';
import type { Language } from '@/features/preferences/preferences-store';

/** Клиент сценариев (`/api/scenarios`, docs/CORE_V3.md): только после входа и пока они открыты. */

/** Описание задачи — как на сервере (scenarios/build.ts). */
export const REQUEST_MAX = 2_000;

export type ScenarioStatus = 'draft' | 'active' | 'paused';
export type ConnectionId =
  'site_form' | 'customer_chat' | 'mailbox' | 'booking' | 'google_sheet' | 'crm' | 'owner_notice';

export interface ScenarioSummary {
  id: string;
  agentId: string;
  name: string;
  status: ScenarioStatus;
  pausedReason: 'owner' | 'tier' | 'connection' | 'failures' | null;
  currentVersion: number;
  activeVersion: number | null;
  /** Версия строки: правка по устаревшей не проходит. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** Сценарий словами. `spec` сайт не разбирает: отдаёт серверу обратно, как получил. */
export interface ScenarioView {
  spec: unknown;
  described: {
    name: string;
    event: string;
    steps: Array<{ key: string; kind: string; text: string; asksOwner: boolean }>;
  };
  connections: ConnectionId[];
  eventFields: Array<{ key: string; type: string; label: string }>;
}

export interface ScenarioDetail {
  scenario: ScenarioSummary;
  current:
    | (ScenarioView & {
        number: number;
        request: string | null;
        trialPassed: boolean;
        blockers: {
          unsupportedSteps: string[];
          unsupportedConnections: ConnectionId[];
          connect: ConnectionId[];
        };
      })
    | null;
}

export interface ScenarioDraft {
  scenario: ScenarioView | null;
  cannot: Array<{ asked: string; instead: string | null }>;
  question: { text: string; options: string[] } | null;
}

/** Строка списка: сценарий и что он сделал за неделю. */
export interface ScenarioListItem extends ScenarioSummary {
  week: { runs: number; done: number; failed: number };
}

export type ActionStatus =
  | 'waiting_owner'
  | 'scheduled'
  | 'running'
  | 'done'
  | 'failed'
  | 'unknown'
  | 'declined'
  | 'expired'
  | 'undone';

export interface ScenarioAction {
  id: string;
  scenarioId: string | null;
  action: string;
  trial: boolean;
  status: ActionStatus;
  details: Record<string, unknown>;
  targetUrl: string | null;
  decisionUntil: string | null;
  undo: { until: string | null } | null;
  errorCode: string | null;
  createdAt: string;
}

export interface TrialResult {
  passed: boolean;
  status: string | null;
  errorCode: string | null;
  actions: ScenarioAction[];
}

/** Адрес для заявок с формы сайта. Сам адрес сервер показывает один раз — при создании и замене. */
export interface SiteForm {
  id: string;
  agentId: string;
  status: 'waiting' | 'connected' | 'disabled';
  lastOkAt: string | null;
  /** Ссылка для страницы «Спасибо»; `null` — Telegram-бот к агенту не подключён. */
  continueUrl: string | null;
}

/** Сценарии аккаунту не открыты (переключатель SCENARIOS). */
export const isClosed = (error: unknown) =>
  error instanceof DiscoveryApiError && error.code === 'feature_unavailable';

const enc = encodeURIComponent;
const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const call = <T>(path: string, init?: RequestInit) => callApi<T>(`/scenarios${path}`, init);

export const scenariosApi = {
  list: () =>
    call<{
      scenarios: ScenarioListItem[];
      active: { count: number; limit: number };
      /** Действия за месяц; `null` — предела нет. */
      month: { used: number; limit: number } | null;
    }>(''),
  starters: (language: Language) =>
    call<{ starters: Array<ScenarioView & { id: string }> }>(`/starters?language=${language}`),
  /** Что поручить по анализу: последнему готовому или указанному. */
  suggested: (language: Language, analysis?: string) =>
    call<{ suggested: Array<ScenarioView & { id: string }> }>(
      `/suggested?${new URLSearchParams({ language, ...(analysis ? { analysis } : {}) })}`,
    ),
  /** Собрать по описанию; с `current` — изменить готовый. */
  draft: (input: { request: string; language: Language; agentId?: string; current?: unknown }) =>
    call<ScenarioDraft>('/draft', send('POST', input)),
  create: (
    input: {
      agentId: string;
      spec: unknown;
      request?: string;
      source: 'described' | 'analysis' | 'starter';
    },
    language: Language,
  ) => call<ScenarioDetail>(`?language=${language}`, send('POST', input)),
  get: (id: string, language: Language) => call<ScenarioDetail>(`/${enc(id)}?language=${language}`),
  change: (
    id: string,
    input: { version: number; spec: unknown; request: string },
    language: Language,
  ) => call<ScenarioDetail>(`/${enc(id)}?language=${language}`, send('PUT', input)),
  remove: (id: string) => call<null>(`/${enc(id)}`, send('DELETE')),
  trial: (id: string, input: { number: number; example: Record<string, string> }) =>
    call<TrialResult>(`/${enc(id)}/trial`, send('POST', input)),
  enable: (id: string, input: { version: number; number: number }) =>
    call<{ scenario: ScenarioSummary }>(`/${enc(id)}/enable`, send('POST', input)),
  pause: (id: string) => call<{ scenario: ScenarioSummary }>(`/${enc(id)}/pause`, send('POST')),
  /** Журнал, новые первыми. `next` — что передать в `before` за следующей страницей. */
  journal: (query: { scenario?: string; waiting?: boolean; before?: string }) => {
    const params = new URLSearchParams({
      ...(query.scenario ? { scenario: query.scenario } : {}),
      ...(query.waiting ? { waiting: '1' } : {}),
      ...(query.before ? { before: query.before } : {}),
    });
    return call<{ actions: ScenarioAction[]; next: string | null }>(`/actions?${params}`);
  },
  decide: (actionId: string, approve: boolean) =>
    call<{ action: ScenarioAction }>(
      `/actions/${enc(actionId)}/decision`,
      send('POST', { approve }),
    ),
  undo: (actionId: string) =>
    call<{ action: ScenarioAction }>(`/actions/${enc(actionId)}/undo`, send('POST')),
  forms: () => call<{ forms: SiteForm[] }>('/forms'),
  createForm: (agentId: string) =>
    call<{ form: SiteForm; address: string }>('/forms', send('POST', { agentId, kind: 'tilda' })),
  rotateForm: (id: string) =>
    call<{ form: SiteForm; address: string }>(`/forms/${enc(id)}/rotate`, send('POST')),
  /** Последняя заявка: что пришло и как мы её поняли. Хранится полчаса. */
  formSample: (id: string) =>
    call<{ form: SiteForm; sample: { event: Record<string, string> } | null }>(
      `/forms/${enc(id)}/sample`,
    ),
};
