/**
 * Поддельные Notion (OAuth: token и revoke; API: базы, поиск, запрос к базе — на подменённом
 * `fetch`) и n8n (учётные данные, процессы и запуски вебхуков в памяти) для тестов шагов 5a и 5b,
 * без сети.
 */

import { N8nApiError, type AutomationEngine, type RunOutcome } from '../n8n/adapter.js';

export const FAKE_NOTION_SETTINGS = {
  clientId: 'notion-client-id',
  clientSecret: 'notion-client-secret',
  redirectUri: 'https://ketner.org/api/integrations/notion/callback',
};

export interface FakeNotion {
  fetchImpl: typeof fetch;
  /** Ответ на обмен кода: рабочее пространство и токены (по умолчанию ws-1). */
  grant: { workspaceId: string; workspaceName: string; accessToken: string; refreshToken: string };
  /** Действующий refresh-токен: обновление принимает только его и выдаёт новую пару. */
  validRefresh: Set<string>;
  revoked: string[];
  calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }>;
  /** Следующий ответ token endpoint — сбой. */
  failNext: null | 'unavailable' | 'invalid_grant';
  refreshCount: number;
  /** Базы, к которым дан доступ: id → название и свойства (имя → тип). */
  databases: Map<string, { title: string; properties: Record<string, string> }>;
  /** Страницы заявок в базах (для сверки по «ID заявки»). */
  pages: Array<{ id: string; databaseId: string; leadId: string }>;
  /** Access-токены, на которые API Notion отвечает 401 (истекли или отозваны). */
  expiredAccess: Set<string>;
}

export const FAKE_DATABASE_ID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

export function createFakeNotion(): FakeNotion {
  const fake: FakeNotion = {
    grant: {
      workspaceId: 'ws-1',
      workspaceName: 'Студия',
      accessToken: 'ntn_access_00000001',
      refreshToken: 'ntn_refresh_0000001',
    },
    validRefresh: new Set(),
    revoked: [],
    calls: [],
    failNext: null,
    refreshCount: 0,
    databases: new Map([
      [
        FAKE_DATABASE_ID,
        {
          title: 'Заявки',
          properties: {
            Имя: 'title',
            'ID заявки': 'rich_text',
            Контакт: 'rich_text',
            Вопрос: 'rich_text',
            Ссылка: 'url',
          },
        },
      ],
    ]),
    pages: [],
    expiredAccess: new Set(),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>),
      );
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      fake.calls.push({ url, body, headers });
      const json = (status: number, data: unknown) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url === 'https://api.notion.com/v1/oauth/revoke') {
        fake.revoked.push(String(body.token));
        return json(200, {});
      }
      if (url.startsWith('https://api.notion.com/v1/') && !url.includes('/oauth/')) {
        const token = (headers.Authorization ?? '').replace(/^Bearer /, '');
        if (!token || fake.expiredAccess.has(token)) return json(401, { code: 'unauthorized' });
        const path = url.slice('https://api.notion.com/v1'.length);
        const dbView = (id: string, db: { title: string; properties: Record<string, string> }) => ({
          object: 'database',
          id,
          title: [{ plain_text: db.title }],
          properties: Object.fromEntries(
            Object.entries(db.properties).map(([name, type]) => [name, { id: name, type }]),
          ),
        });
        if (path === '/search') {
          return json(200, {
            results: [...fake.databases.entries()].map(([id, db]) => dbView(id, db)),
          });
        }
        const query = /^\/databases\/([^/]+)\/query$/.exec(path);
        if (query) {
          const id = decodeURIComponent(query[1]!);
          if (!fake.databases.has(id)) return json(404, { code: 'object_not_found' });
          const filter = body.filter as { rich_text?: { equals?: string } } | undefined;
          const leadId = filter?.rich_text?.equals;
          return json(200, {
            results: fake.pages
              .filter((page) => page.databaseId === id && page.leadId === leadId)
              .map((page) => ({ object: 'page', id: page.id })),
          });
        }
        const one = /^\/databases\/([^/]+)$/.exec(path);
        if (one) {
          const id = decodeURIComponent(one[1]!);
          const db = fake.databases.get(id);
          return db ? json(200, dbView(id, db)) : json(404, { code: 'object_not_found' });
        }
        return json(404, {});
      }
      if (url !== 'https://api.notion.com/v1/oauth/token') return json(404, {});
      if (fake.failNext) {
        const failure = fake.failNext;
        fake.failNext = null;
        return failure === 'unavailable'
          ? json(503, { error: 'service_unavailable' })
          : json(400, { error: 'invalid_grant' });
      }
      if (body.grant_type === 'authorization_code') {
        fake.validRefresh.add(fake.grant.refreshToken);
        return json(200, {
          access_token: fake.grant.accessToken,
          refresh_token: fake.grant.refreshToken,
          token_type: 'bearer',
          bot_id: 'bot-1',
          workspace_id: fake.grant.workspaceId,
          workspace_name: fake.grant.workspaceName,
          owner: { type: 'user' },
        });
      }
      if (body.grant_type === 'refresh_token') {
        const token = String(body.refresh_token);
        if (!fake.validRefresh.has(token)) return json(400, { error: 'invalid_grant' });
        // Ротация: прежний refresh-токен больше не действует.
        fake.validRefresh.delete(token);
        fake.refreshCount += 1;
        const next = `ntn_refresh_r${String(fake.refreshCount).padStart(6, '0')}`;
        fake.validRefresh.add(next);
        return json(200, {
          access_token: `ntn_access_r${String(fake.refreshCount).padStart(6, '0')}`,
          refresh_token: next,
          workspace_id: fake.grant.workspaceId,
        });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }) as typeof fetch,
  };
  return fake;
}

export interface FakeN8n {
  adapter: AutomationEngine;
  credentials: Map<string, { name: string; type: string; data: Record<string, unknown> }>;
  /** Процессы: id → определение и включён ли. */
  workflows: Map<string, { definition: Record<string, unknown>; active: boolean }>;
  /** Следующие вызовы API падают с этим кодом (`unavailable`, `forbidden`...). */
  down: string | null;
  /** Включение процесса падает с этим кодом. */
  failActivate: string | null;
  /** Сохранённые запуски с ошибкой: id → id процесса. Удаление процесса их не трогает. */
  executions: Map<string, string>;
  /** `/healthz/readiness`. */
  healthy: boolean;
  /** Итоги следующих запусков по порядку; пусто — `ok` с новым id страницы. */
  outcomes: RunOutcome[];
  /** Запуски вебхуков: адрес, секрет, тело. */
  runs: Array<{ path: string; secret: string; payload: unknown }>;
  calls: string[];
}

export function createFakeN8n(): FakeN8n {
  let next = 0;
  let pages = 0;
  const fake: FakeN8n = {
    credentials: new Map(),
    workflows: new Map(),
    down: null,
    failActivate: null,
    executions: new Map(),
    healthy: true,
    outcomes: [],
    runs: [],
    calls: [],
    adapter: {
      async createCredential(input: { name: string; type: string; data: Record<string, unknown> }) {
        fake.calls.push(`create ${input.name}`);
        if (fake.down) throw new N8nApiError(fake.down);
        next += 1;
        const id = `cred${next}`;
        fake.credentials.set(id, { ...input });
        return id;
      },
      async updateCredential(id: string, data: Record<string, unknown>) {
        fake.calls.push(`update ${id}`);
        if (fake.down) throw new N8nApiError(fake.down);
        const credential = fake.credentials.get(id);
        if (!credential) throw new N8nApiError('not_found');
        credential.data = { ...data };
      },
      async deleteCredential(id: string) {
        fake.calls.push(`delete ${id}`);
        if (fake.down) throw new N8nApiError(fake.down);
        fake.credentials.delete(id);
      },
      async createWorkflow(definition: Record<string, unknown>) {
        fake.calls.push(`createWorkflow ${String(definition.name)}`);
        if (fake.down) throw new N8nApiError(fake.down);
        next += 1;
        const id = `wf${next}`;
        fake.workflows.set(id, { definition, active: false });
        return id;
      },
      async activateWorkflow(id: string) {
        fake.calls.push(`activate ${id}`);
        if (fake.down) throw new N8nApiError(fake.down);
        if (fake.failActivate) throw new N8nApiError(fake.failActivate);
        const workflow = fake.workflows.get(id);
        if (!workflow) throw new N8nApiError('http_404');
        workflow.active = true;
      },
      async removeWorkflow(id: string) {
        fake.calls.push(`removeWorkflow ${id}`);
        if (fake.down) throw new N8nApiError(fake.down);
        fake.workflows.delete(id);
      },
      async listExecutions(workflowId: string) {
        fake.calls.push(`listExecutions ${workflowId}`);
        if (fake.down) throw new N8nApiError(fake.down);
        return [...fake.executions]
          .filter(([, owner]) => owner === workflowId)
          .slice(0, 100)
          .map(([id]) => ({ id, workflowId, status: 'error' }));
      },
      async deleteExecution(id: string) {
        fake.calls.push(`deleteExecution ${id}`);
        if (fake.down) throw new N8nApiError(fake.down);
        fake.executions.delete(id);
      },
      async healthy() {
        return fake.healthy && !fake.down;
      },
      async runWebhook(path: string, secret: string, payload: unknown): Promise<RunOutcome> {
        fake.calls.push('run');
        if (fake.down) return { kind: 'unavailable' };
        const workflow = [...fake.workflows.values()].find(
          (item) =>
            (item.definition.nodes as Array<{ parameters?: { path?: string } }>)[0]?.parameters
              ?.path === path,
        );
        if (!workflow?.active) return { kind: 'not_ready' };
        // Копия сверяет секрет в узле «Секрет совпал»: чужой секрет — 403 `forbidden`.
        if (!JSON.stringify(workflow.definition).includes(`"${secret}"`)) {
          return { kind: 'failed', code: 'forbidden', status: null };
        }
        fake.runs.push({ path, secret, payload });
        const outcome = fake.outcomes.shift();
        if (outcome) return outcome;
        pages += 1;
        return { kind: 'ok', ref: `${String(pages).padStart(8, '0')}-0000-4000-8000-000000000000` };
      },
    } as unknown as AutomationEngine,
  };
  return fake;
}
