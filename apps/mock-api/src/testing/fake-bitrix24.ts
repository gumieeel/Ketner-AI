/**
 * Поддельный Bitrix24 для тестов (docs/BITRIX24.md): вебхук в адресе, ответы REST 3.0 и прежнего REST.
 * Без сети.
 */

export const FAKE_BITRIX24_LINK = 'https://firma.bitrix24.kz/rest/7/abc123def456ghi7/';

export interface FakeBitrix24 {
  fetchImpl: typeof fetch;
  requests: Array<{ url: string; method: string; params: Record<string, unknown> }>;
  /** Действующий секрет; `null` — вебхук удалили. */
  code: string | null;
  /** Следующий ответ вместо обычного; `lost` — связь оборвалась. */
  next: { status: number; body: unknown } | 'lost' | null;
}

export function createFakeBitrix24(): FakeBitrix24 {
  const json = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  const fake: FakeBitrix24 = {
    requests: [],
    code: 'abc123def456ghi7',
    next: null,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const [, v3, code, method] =
        /^\/rest\/(api\/)?7\/([^/]+)\/([a-z.]+)$/.exec(url.pathname) ?? [];
      fake.requests.push({
        url: url.toString(),
        method: method ?? '',
        params: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      const { next } = fake;
      fake.next = null;
      if (next === 'lost') throw new TypeError(`fetch failed: ${url.toString()}`);
      if (next) return json(next.status, next.body);
      if (code !== fake.code) {
        return json(401, {
          error: 'INVALID_CREDENTIALS',
          error_description: 'Invalid request credentials',
        });
      }
      if (v3 && method === 'crm.deal.category.list') {
        return json(200, {
          result: { items: [{ id: 0, name: 'Общая', sort: 300, isDefault: true }] },
          time: {},
        });
      }
      return json(404, {
        error: { code: 'BITRIX_REST_V3_EXCEPTION_METHODNOTFOUNDEXCEPTION', message: 'Нет метода' },
      });
    }) as typeof fetch,
  };
  return fake;
}
