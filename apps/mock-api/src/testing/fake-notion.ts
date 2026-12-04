/**
 * Поддельные Notion (OAuth: token и revoke на подменённом `fetch`) и n8n (учётные данные в памяти)
 * для тестов подключения Notion (шаг 5a), без сети.
 */

import { N8nApiError, type N8nAdapter } from '../n8n/adapter.js';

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
}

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
  adapter: N8nAdapter;
  credentials: Map<string, { name: string; type: string; data: Record<string, unknown> }>;
  /** Следующие вызовы падают с этим кодом (`unavailable`, `forbidden`...). */
  down: string | null;
  calls: string[];
}

export function createFakeN8n(): FakeN8n {
  let next = 0;
  const fake: FakeN8n = {
    credentials: new Map(),
    down: null,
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
    } as unknown as N8nAdapter,
  };
  return fake;
}
