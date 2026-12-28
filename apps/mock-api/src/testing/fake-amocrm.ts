/**
 * Поддельная amoCRM для тестов (docs/N8N_AMOCRM.md): обмен кода и обновление пары токенов
 * (`/oauth2/access_token`, refresh-токен одноразовый), аккаунт, воронки и поиск сделок. Без сети.
 */

import type { AmocrmOAuthSettings } from '../n8n/amocrm-oauth.js';

export const FAKE_AMOCRM_SETTINGS: AmocrmOAuthSettings = {
  clientId: 'amo-client-id',
  clientSecret: 'amo-client-secret-value',
  redirectUri: 'https://ketner.org/api/integrations/amocrm/callback',
};

export const FAKE_AMOCRM_HOST = 'studio.amocrm.ru';
export const FAKE_PIPELINE = 7001;
export const FAKE_STAGE = 8001;

export interface FakeAmocrm {
  fetchImpl: typeof fetch;
  /** Адрес и тело каждого запроса (тела — только для `/oauth2/access_token`). */
  requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
  account: { id: number; name: string; subdomain: string };
  /** Действующий refresh-токен; после обмена — новый, прежний больше не принимается. */
  refreshToken: string;
  accessToken: string;
  issued: number;
  /** Следующий ответ на `/oauth2/access_token` — с этим статусом. */
  tokenStatus: number | null;
  /** Ответ на запросы API с этим статусом (401, 402, 403...). */
  apiStatus: number | null;
  /** Сделки: id → название (поиск `query`). */
  leads: Map<number, string>;
  /** Сделки сценариев: создание, список по дате, правка. */
  deals: Map<number, FakeDeal>;
  /** Следующее создание: `lost` — сделка есть, а ответа нет; число — отказ с этим статусом. */
  nextCreate: 'lost' | number | null;
  /** Ответ на примечания с этим статусом. */
  noteStatus: number | null;
  now: () => number;
}

export interface FakeDeal {
  id: number;
  name: string;
  price: number;
  pipeline_id: number;
  status_id: number;
  created_at: number;
  is_deleted: boolean;
  contacts: unknown[];
  notes: string[];
}

export function createFakeAmocrm(): FakeAmocrm {
  const fake: FakeAmocrm = {
    requests: [],
    account: { id: 31234567, name: 'Студия', subdomain: 'studio' },
    refreshToken: 'amo_refresh_000001',
    accessToken: 'amo_access_0000001',
    issued: 1,
    tokenStatus: null,
    apiStatus: null,
    leads: new Map(),
    deals: new Map(),
    nextCreate: null,
    noteStatus: null,
    now: Date.now,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      const json = (status: number, data: unknown) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url.pathname === '/oauth2/access_token') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        fake.requests.push({ url: url.toString(), method, body });
        if (fake.tokenStatus) {
          const status = fake.tokenStatus;
          fake.tokenStatus = null;
          return json(status, { title: 'error', status });
        }
        if (
          body.client_id !== FAKE_AMOCRM_SETTINGS.clientId ||
          body.client_secret !== FAKE_AMOCRM_SETTINGS.clientSecret
        ) {
          return json(401, { title: 'Unauthorized' });
        }
        if (body.grant_type === 'refresh_token' && body.refresh_token !== fake.refreshToken) {
          return json(400, { title: 'Bad request', hint: 'Token has been revoked' });
        }
        if (body.grant_type === 'authorization_code' && body.code !== 'amo-code') {
          return json(400, { title: 'Bad request' });
        }
        fake.issued += 1;
        fake.accessToken = `amo_access_${String(fake.issued).padStart(7, '0')}`;
        fake.refreshToken = `amo_refresh_${String(fake.issued).padStart(6, '0')}`;
        return json(200, {
          token_type: 'Bearer',
          expires_in: 86_400,
          access_token: fake.accessToken,
          refresh_token: fake.refreshToken,
        });
      }
      fake.requests.push({ url: url.toString(), method, body: null });
      if (fake.apiStatus) return json(fake.apiStatus, { title: 'error' });
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth !== `Bearer ${fake.accessToken}`) return json(401, { title: 'Unauthorized' });
      if (url.pathname === '/api/v4/account') {
        return json(200, { ...fake.account, country: 'RU' });
      }
      if (url.pathname === '/api/v4/leads/pipelines') {
        return json(200, {
          _embedded: {
            pipelines: [
              {
                id: 7002,
                name: 'Партнёры',
                is_main: false,
                _embedded: { statuses: [{ id: 8101, name: 'Новые', sort: 10, type: 0 }] },
              },
              {
                id: FAKE_PIPELINE,
                name: 'Воронка',
                is_main: true,
                _embedded: {
                  statuses: [
                    { id: 8000, name: 'Неразобранное', sort: 10, type: 1 },
                    { id: FAKE_STAGE, name: 'Первичный контакт', sort: 20, type: 0 },
                    { id: 8002, name: 'Переговоры', sort: 30, type: 0 },
                    { id: 142, name: 'Успешно реализовано', sort: 10000, type: 0 },
                    { id: 143, name: 'Закрыто и не реализовано', sort: 11000, type: 0 },
                  ],
                },
              },
            ],
          },
        });
      }
      const sent = init?.body ? (JSON.parse(String(init.body)) as unknown) : null;
      if (url.pathname === '/api/v4/leads/complex' && method === 'POST') {
        const next = fake.nextCreate;
        fake.nextCreate = null;
        if (typeof next === 'number') return json(next, { title: 'error' });
        const [body] = sent as [Record<string, unknown>];
        const embedded = body._embedded as { contacts?: unknown[] };
        const id = 9001 + fake.deals.size;
        fake.deals.set(id, {
          id,
          name: String(body.name),
          price: Number(body.price ?? 0),
          pipeline_id: Number(body.pipeline_id),
          status_id: Number(body.status_id),
          created_at: Math.floor(fake.now() / 1000),
          is_deleted: false,
          contacts: embedded.contacts ?? [],
          notes: [],
        });
        if (next === 'lost') throw new TypeError('fetch failed');
        return json(200, [{ id, contact_id: 1, company_id: null, merged: false }]);
      }
      const one = /^\/api\/v4\/leads\/(\d+)(\/notes)?$/.exec(url.pathname);
      if (one) {
        const deal = fake.deals.get(Number(one[1]));
        if (!deal) return new Response(null, { status: 204 });
        if (one[2]) {
          if (fake.noteStatus) return json(fake.noteStatus, { title: 'error' });
          const [note] = sent as [{ params: { text: string } }];
          deal.notes.push(note.params.text);
          return json(200, {});
        }
        if (method === 'PATCH') Object.assign(deal, sent);
        return json(200, deal);
      }
      const from = url.searchParams.get('filter[created_at][from]');
      if (url.pathname === '/api/v4/leads' && from !== null) {
        const found = [...fake.deals.values()].filter((deal) => deal.created_at >= Number(from));
        const limit = Number(url.searchParams.get('limit') ?? 50);
        const start = (Number(url.searchParams.get('page') ?? 1) - 1) * limit;
        const leads = found.slice(start, start + limit);
        if (!leads.length) return new Response(null, { status: 204 });
        return json(200, { _embedded: { leads } });
      }
      if (url.pathname === '/api/v4/leads') {
        const query = url.searchParams.get('query') ?? '';
        const found = [...fake.leads].filter(([, name]) => name.includes(query));
        if (!found.length) return new Response(null, { status: 204 });
        return json(200, { _embedded: { leads: found.map(([id, name]) => ({ id, name })) } });
      }
      return json(404, { title: 'Not found' });
    }) as typeof fetch,
  };
  return fake;
}
