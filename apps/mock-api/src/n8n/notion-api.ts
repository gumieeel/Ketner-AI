/**
 * Запросы Ketner к API Notion напрямую, без n8n (docs/N8N_TEMPLATES.md, 4.4): список баз, к которым
 * владелец дал доступ, проверка свойств выбранной базы и сверка неясного исхода по свойству
 * «ID заявки». Запись заявки идёт только через копию процесса в n8n.
 *
 * Токен — access-токен подключения (Ketner — единственный держатель пары, 3.3). Ошибки — только
 * коды: ни токен, ни текст ответа Notion в ошибки и логи не попадают.
 */

/** Та же версия API, что в шаблоне `lead_to_notion.v1.json`. */
export const NOTION_VERSION = '2022-06-28';
const NOTION_API = 'https://api.notion.com/v1';
const TIMEOUT_MS = 15_000;

export class NotionApiError extends Error {
  constructor(
    /** `unauthorized` (401), `not_found` (404), `rate_limit`, `unavailable`, `bad_response`, `http_<статус>`. */
    readonly code: string,
  ) {
    super(`Notion API: ${code}`);
    this.name = 'NotionApiError';
  }
}

export type NotionPropertyType = string;

export interface NotionDatabaseSummary {
  id: string;
  title: string;
  /** Название свойства → тип (`title`, `rich_text`, `url`, …). */
  properties: Record<string, NotionPropertyType>;
}

async function call(
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`${NOTION_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': NOTION_VERSION,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new NotionApiError('unavailable');
  }
  if (response.status === 401) throw new NotionApiError('unauthorized');
  if (response.status === 404) throw new NotionApiError('not_found');
  if (response.status === 429) throw new NotionApiError('rate_limit');
  if (response.status >= 500) throw new NotionApiError('unavailable');
  if (response.status !== 200) throw new NotionApiError(`http_${response.status}`);
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new NotionApiError('bad_response');
  }
}

function plainTitle(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value
    .map((part: { plain_text?: unknown }) =>
      typeof part?.plain_text === 'string' ? part.plain_text : '',
    )
    .join('')
    .slice(0, 200);
}

function summary(data: unknown): NotionDatabaseSummary {
  const db = data as { id?: unknown; title?: unknown; properties?: unknown } | null;
  if (!db || typeof db.id !== 'string' || !db.properties || typeof db.properties !== 'object') {
    throw new NotionApiError('bad_response');
  }
  const properties: Record<string, NotionPropertyType> = {};
  for (const [name, property] of Object.entries(db.properties as Record<string, unknown>)) {
    const type = (property as { type?: unknown } | null)?.type;
    if (typeof type === 'string') properties[name] = type;
  }
  return { id: db.id, title: plainTitle(db.title), properties };
}

/** Базы, к которым владелец дал доступ подключению (до 100, новые первыми). */
export async function searchNotionDatabases(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<NotionDatabaseSummary[]> {
  const data = (await call(
    token,
    'POST',
    '/search',
    {
      filter: { property: 'object', value: 'database' },
      sort: { direction: 'descending', timestamp: 'last_edited_time' },
      page_size: 100,
    },
    fetchImpl,
  )) as { results?: unknown } | null;
  if (!Array.isArray(data?.results)) throw new NotionApiError('bad_response');
  const out: NotionDatabaseSummary[] = [];
  for (const item of data.results) {
    try {
      out.push(summary(item));
    } catch {
      // Не база или неполный ответ — пропускаем.
    }
  }
  return out;
}

export async function retrieveNotionDatabase(
  token: string,
  databaseId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<NotionDatabaseSummary> {
  return summary(
    await call(token, 'GET', `/databases/${encodeURIComponent(databaseId)}`, undefined, fetchImpl),
  );
}

/**
 * Страница заявки в базе по свойству «ID заявки» (тип text): id страницы или `null`. Удалённые в
 * корзину страницы Notion в запросе к базе не возвращает — такая заявка считается не записанной.
 */
export async function findNotionLeadPage(
  token: string,
  databaseId: string,
  leadIdProperty: string,
  leadId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const data = (await call(
    token,
    'POST',
    `/databases/${encodeURIComponent(databaseId)}/query`,
    { filter: { property: leadIdProperty, rich_text: { equals: leadId } }, page_size: 1 },
    fetchImpl,
  )) as { results?: unknown } | null;
  if (!Array.isArray(data?.results)) throw new NotionApiError('bad_response');
  const first = data.results[0] as { id?: unknown } | undefined;
  return typeof first?.id === 'string' ? first.id : null;
}

/** Ссылка на страницу Notion по её id (кабинет: «отправлено в Notion»). */
export function notionPageUrl(pageId: string): string | null {
  const compact = pageId.replace(/-/g, '');
  return /^[0-9a-f]{32}$/i.test(compact) ? `https://www.notion.so/${compact}` : null;
}
