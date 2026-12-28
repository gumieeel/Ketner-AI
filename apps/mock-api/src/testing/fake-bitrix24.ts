/**
 * Поддельный Bitrix24 для тестов (docs/BITRIX24.md): вебхук в адресе, ответы REST 3.0 и прежнего REST.
 * Без сети.
 */

export const FAKE_BITRIX24_LINK = 'https://firma.bitrix24.kz/rest/7/abc123def456ghi7/';

export interface FakeBitrix24Deal {
  id: number;
  title: string;
  opportunity: number;
  categoryId: number;
  stageId: string;
  stageSemanticId: 'P' | 'S' | 'F';
  comments?: string;
  contactsId?: number[];
  originatorId?: string;
  originId?: string;
}

export interface FakeBitrix24Contact {
  id: number;
  name: string;
  phone?: Array<{ valueTypeId: string; value: string }>;
  email?: Array<{ valueTypeId: string; value: string }>;
}

export interface FakeBitrix24 {
  fetchImpl: typeof fetch;
  requests: Array<{ url: string; method: string; params: Record<string, unknown> }>;
  /** Действующий секрет; `null` — вебхук удалили. */
  code: string | null;
  /** Следующий ответ вместо обычного; `lost` — связь оборвалась. */
  next: { status: number; body: unknown } | 'lost' | null;
  /** Ответ на вызов этого метода, пока не снимут; `lost_after` — выполнено, но ответ не дошёл (один раз). */
  on: Map<string, { status: number; body: unknown } | 'lost_after'>;
  deals: Map<number, FakeBitrix24Deal>;
  contacts: Map<number, FakeBitrix24Contact>;
  /** Комментарии в ленте сделки. */
  timeline: Array<{ deal: number; text: string }>;
}

type Params = Record<string, unknown>;

const STAGES = [
  { stageId: 'NEW', name: 'Новая', semantics: 'process', sort: 10 },
  { stageId: 'PREPARATION', name: 'Подготовка документов', semantics: 'process', sort: 20 },
  { stageId: 'EXECUTING', name: 'В работе', semantics: 'process', sort: 30 },
  { stageId: 'WON', name: 'Сделка успешна', semantics: 'success', sort: 40 },
  { stageId: 'LOSE', name: 'Сделка провалена', semantics: 'failure', sort: 50 },
];
const semanticOf = (stage: unknown) =>
  /(^|:)WON$/.test(String(stage)) ? 'S' : /(^|:)LOSE$/.test(String(stage)) ? 'F' : 'P';
const sameFunnel = (stage: string, prefix: string) =>
  prefix ? stage.startsWith(prefix) : !stage.includes(':');

export function createFakeBitrix24(): FakeBitrix24 {
  const json = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  const missing = () =>
    json(400, { error: { code: 'BITRIX_REST_V3_EXCEPTION_ENTITYNOTFOUNDEXCEPTION', message: '' } });
  const answer = (v3: boolean, method: string, params: Params): Response | null => {
    const fields = (params.fields ?? {}) as Params;
    const deal = fake.deals.get(Number(params.id));
    if (!v3) {
      if (method === 'crm.timeline.comment.add') {
        fake.timeline.push({ deal: Number(fields.ENTITY_ID), text: String(fields.COMMENT) });
        return json(200, { result: fake.timeline.length });
      }
      if (method !== 'crm.duplicate.findbycomm') return null;
      const kind = params.type === 'EMAIL' ? 'email' : 'phone';
      const ids = [...fake.contacts.values()]
        .filter((contact) =>
          contact[kind]?.some(({ value }) => (params.values as string[]).includes(value)),
        )
        .map(({ id }) => id);
      return json(200, { result: ids.length > 0 ? { CONTACT: ids } : [] });
    }
    switch (method) {
      case 'crm.deal.category.list':
        return json(200, {
          result: {
            items: [
              { id: 0, name: 'Общая', sort: 300, isDefault: true },
              { id: 5, name: 'Опт', sort: 400, isDefault: false },
            ],
          },
          time: {},
        });
      case 'crm.deal.category.stage.list': {
        const [, , category] = params.filter as [string, string, number];
        return json(200, {
          result: {
            items: STAGES.map((stage) => ({
              ...stage,
              stageId: `${category ? `C${category}:` : ''}${stage.stageId}`,
            })),
          },
        });
      }
      case 'crm.deal.list': {
        const filter = params.filter as Array<[string, string, unknown]>;
        const items = [...fake.deals.values()].filter((item) =>
          filter.every(([field, , value]) => (item as unknown as Params)[field] === value),
        );
        return json(200, { result: { items } });
      }
      case 'crm.deal.get':
        return deal ? json(200, { result: { item: deal } }) : missing();
      case 'crm.deal.add': {
        const id = 501 + fake.deals.size;
        fake.deals.set(id, {
          title: '',
          opportunity: 0,
          categoryId: 0,
          stageId: 'NEW',
          ...fields,
          id,
          stageSemanticId: semanticOf(fields.stageId),
        });
        return json(200, { result: { id } });
      }
      case 'crm.deal.update':
        if (!deal) return missing();
        // Стадию другой воронки без самой воронки Bitrix24 молча не меняет.
        if (fields.stageId !== undefined && fields.categoryId === undefined) {
          const own = deal.categoryId ? `C${deal.categoryId}:` : '';
          if (!sameFunnel(String(fields.stageId), own)) delete fields.stageId;
        }
        Object.assign(deal, fields);
        deal.stageSemanticId = semanticOf(deal.stageId);
        return json(200, { result: { result: true } });
      case 'crm.contact.add': {
        const id = 901 + fake.contacts.size;
        fake.contacts.set(id, { name: '', ...fields, id });
        return json(200, { result: { id } });
      }
      default:
        return null;
    }
  };
  const fake: FakeBitrix24 = {
    requests: [],
    code: 'abc123def456ghi7',
    next: null,
    on: new Map(),
    deals: new Map(),
    contacts: new Map(),
    timeline: [],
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
      const forced = fake.on.get(method ?? '');
      if (forced && forced !== 'lost_after') return json(forced.status, forced.body);
      const done = answer(v3 !== undefined, method ?? '', fake.requests.at(-1)!.params);
      if (forced) {
        fake.on.delete(method!);
        throw new TypeError(`fetch failed: ${url.toString()}`);
      }
      if (done) return done;
      return json(404, {
        error: { code: 'BITRIX_REST_V3_EXCEPTION_METHODNOTFOUNDEXCEPTION', message: 'Нет метода' },
      });
    }) as typeof fetch,
  };
  return fake;
}
