/**
 * Прямые запросы Ketner к amoCRM (docs/N8N_AMOCRM.md, 4): воронки и этапы для выбора владельцем,
 * поиск сделки заявки при неясном исходе и сделки сценариев (`scenarios/crm-deal.ts`). Сделку шаблона
 * `lead_to_amocrm` создаёт n8n.
 *
 * Формат — по документации amoCRM на 10.12.2026 и 24.12.2026 (leads_pipelines, leads-api,
 * filters-api). Ошибки — только коды; ответ amoCRM в логи не попадает.
 */

const TIMEOUT_MS = 15_000;
/** «Закрыто и не реализовано»: этот этап есть в каждой воронке. */
export const AMOCRM_LOST = 143;
/** «Успешно реализовано»: тоже есть в каждой. */
export const AMOCRM_WON = 142;
const CLOSED_STATUSES = new Set([AMOCRM_WON, AMOCRM_LOST]);

export type AmocrmApiErrorCode =
  | 'unauthorized'
  | 'payment_required'
  | 'forbidden'
  | 'rate_limited'
  | 'unavailable'
  /** Запись не принята: amoCRM ничего не изменила. */
  | 'rejected'
  | 'bad_response';

export class AmocrmApiError extends Error {
  constructor(readonly code: AmocrmApiErrorCode) {
    super(`amoCRM API: ${code}`);
    this.name = 'AmocrmApiError';
  }
}

export interface AmocrmStage {
  id: number;
  name: string;
}

export interface AmocrmPipeline {
  id: number;
  name: string;
  isMain: boolean;
  /** Этапы, куда можно положить новую сделку: без «Неразобранного» и закрытых. */
  stages: AmocrmStage[];
}

async function call(
  host: string,
  token: string,
  path: string,
  fetchImpl: typeof fetch,
  write?: { method: 'POST' | 'PATCH'; body: unknown },
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`https://${host}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(write ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(write ? { method: write.method, body: JSON.stringify(write.body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new AmocrmApiError('unavailable');
  }
  if (response.status === 204) return null;
  if (response.status === 401) throw new AmocrmApiError('unauthorized');
  if (response.status === 402) throw new AmocrmApiError('payment_required');
  if (response.status === 403) throw new AmocrmApiError('forbidden');
  if (response.status === 429) throw new AmocrmApiError('rate_limited');
  if (write && response.status >= 400 && response.status < 500) {
    throw new AmocrmApiError('rejected');
  }
  if (!response.ok) throw new AmocrmApiError('unavailable');
  const data = (await response.json().catch(() => undefined)) as unknown;
  if (data === undefined) throw new AmocrmApiError('bad_response');
  return data;
}

const id = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
const label = (value: unknown): string =>
  typeof value === 'string' ? value.trim().slice(0, 100) : '';

/** Воронки и этапы аккаунта (`GET /api/v4/leads/pipelines`). */
export async function listAmocrmPipelines(
  host: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AmocrmPipeline[]> {
  const data = (await call(host, token, '/api/v4/leads/pipelines', fetchImpl)) as {
    _embedded?: { pipelines?: unknown[] };
  } | null;
  const out: AmocrmPipeline[] = [];
  for (const raw of data?._embedded?.pipelines ?? []) {
    const pipeline = raw as Record<string, unknown>;
    const pipelineId = id(pipeline.id);
    if (!pipelineId) continue;
    const statuses = ((pipeline._embedded as { statuses?: unknown[] } | undefined)?.statuses ??
      []) as Record<string, unknown>[];
    const stages = statuses
      .filter((status) => id(status.id) && !CLOSED_STATUSES.has(status.id as number))
      // type 1 — «Неразобранное»: туда сделку кладёт только сама amoCRM.
      .filter((status) => status.type !== 1)
      .sort((a, b) => Number(a.sort ?? 0) - Number(b.sort ?? 0))
      .map((status) => ({ id: status.id as number, name: label(status.name) }));
    out.push({
      id: pipelineId,
      name: label(pipeline.name),
      isMain: pipeline.is_main === true,
      stages,
    });
  }
  return out.sort((a, b) => Number(b.isMain) - Number(a.isMain));
}

/**
 * Сделка заявки по метке `K-<id>` в названии (`GET /api/v4/leads?query=`). `null` — не найдена.
 * Ищет только среди сделок с этой меткой: название сделки Ketner задаёт сам.
 */
export async function findAmocrmLead(
  host: string,
  token: string,
  mark: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const data = (await call(
    host,
    token,
    `/api/v4/leads?query=${encodeURIComponent(mark)}&limit=50`,
    fetchImpl,
  )) as { _embedded?: { leads?: unknown[] } } | null;
  for (const raw of data?._embedded?.leads ?? []) {
    const lead = raw as Record<string, unknown>;
    if (id(lead.id) && typeof lead.name === 'string' && lead.name.includes(mark)) {
      return String(lead.id);
    }
  }
  return null;
}

export interface NewAmocrmDeal {
  name: string;
  price: number | null;
  pipelineId: number;
  statusId: number;
  /** Имя и, если это телефон или почта, контакт в своём поле. */
  contact: { name: string; kind: 'PHONE' | 'EMAIL' | null; value: string } | null;
}

/**
 * Сделка с контактом одним запросом (`POST /api/v4/leads/complex`). Коды `unavailable` и
 * `bad_response` значат «не знаем, создана ли»: повторять, не поискав, нельзя.
 */
export async function createAmocrmDeal(
  host: string,
  token: string,
  deal: NewAmocrmDeal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const { contact } = deal;
  const person = contact && {
    name: contact.name,
    ...(contact.kind
      ? {
          custom_fields_values: [
            { field_code: contact.kind, values: [{ enum_code: 'WORK', value: contact.value }] },
          ],
        }
      : {}),
  };
  const data = (await call(host, token, '/api/v4/leads/complex', fetchImpl, {
    method: 'POST',
    body: [
      {
        name: deal.name,
        ...(deal.price === null ? {} : { price: deal.price }),
        pipeline_id: deal.pipelineId,
        status_id: deal.statusId,
        _embedded: { tags: [{ name: 'Ketner' }], ...(person ? { contacts: [person] } : {}) },
      },
    ],
  })) as Array<{ id?: unknown }> | null;
  const created = id(Array.isArray(data) ? data[0]?.id : null);
  if (!created) throw new AmocrmApiError('bad_response');
  return String(created);
}

/** Обычное примечание к сделке. */
export async function addAmocrmNote(
  host: string,
  token: string,
  leadId: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await call(host, token, `/api/v4/leads/${encodeURIComponent(leadId)}/notes`, fetchImpl, {
    method: 'POST',
    body: [{ note_type: 'common', params: { text } }],
  });
}

export interface AmocrmDeal {
  id: string;
  name: string;
  price: number;
  pipelineId: number;
  statusId: number;
}

function dealOf(raw: unknown): AmocrmDeal | null {
  const lead = (raw ?? {}) as Record<string, unknown>;
  const [leadId, pipelineId, statusId] = [id(lead.id), id(lead.pipeline_id), id(lead.status_id)];
  if (!leadId || !pipelineId || !statusId || lead.is_deleted === true) return null;
  return {
    id: String(leadId),
    name: typeof lead.name === 'string' ? lead.name : '',
    price: typeof lead.price === 'number' ? lead.price : 0,
    pipelineId,
    statusId,
  };
}

/** Сделка по id; `null` — её нет или она удалена. */
export async function getAmocrmDeal(
  host: string,
  token: string,
  leadId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AmocrmDeal | null> {
  return dealOf(await call(host, token, `/api/v4/leads/${encodeURIComponent(leadId)}`, fetchImpl));
}

const PAGE = 250;
/** Столько страниц новых сделок просматриваем: тысяча за один повтор — уже не обычный аккаунт. */
const PAGES = 4;

/**
 * Сделка с меткой в названии среди созданных после `since` — по списку, а не поиском `query`:
 * сразу ли он видит новую сделку, amoCRM не обещает. `null` — такой точно нет.
 */
export async function findNewAmocrmDeal(
  host: string,
  token: string,
  mark: string,
  since: number,
  fetchImpl: typeof fetch = fetch,
): Promise<AmocrmDeal | null> {
  for (let page = 1; page <= PAGES; page += 1) {
    const query = new URLSearchParams({
      'filter[created_at][from]': String(Math.floor(since / 1000)),
      'order[created_at]': 'asc',
      limit: String(PAGE),
      page: String(page),
    });
    const data = (await call(host, token, `/api/v4/leads?${query}`, fetchImpl)) as {
      _embedded?: { leads?: unknown[] };
    } | null;
    const leads = data?._embedded?.leads ?? [];
    const found = leads.map(dealOf).find((deal) => deal?.name.endsWith(mark));
    if (found) return found;
    if (leads.length < PAGE) return null;
  }
  // Просмотрели не всё: сказать «точно нет» нельзя.
  throw new AmocrmApiError('bad_response');
}

/** Этап и сумма сделки; чего нет в `change`, то не меняется. */
export async function updateAmocrmDeal(
  host: string,
  token: string,
  leadId: string,
  change: { place?: { pipelineId: number; statusId: number }; price?: number },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await call(host, token, `/api/v4/leads/${encodeURIComponent(leadId)}`, fetchImpl, {
    method: 'PATCH',
    body: {
      ...(change.place
        ? { pipeline_id: change.place.pipelineId, status_id: change.place.statusId }
        : {}),
      ...(change.price === undefined ? {} : { price: change.price }),
    },
  });
}

/** «Закрыто и не реализовано» в той же воронке. */
export const closeAmocrmDeal = (
  host: string,
  token: string,
  { id: leadId, pipelineId }: Pick<AmocrmDeal, 'id' | 'pipelineId'>,
  fetchImpl: typeof fetch = fetch,
): Promise<void> =>
  updateAmocrmDeal(
    host,
    token,
    leadId,
    { place: { pipelineId, statusId: AMOCRM_LOST } },
    fetchImpl,
  );

/** Ссылка на сделку в интерфейсе amoCRM. */
export function amocrmLeadUrl(host: string, leadId: string): string | null {
  return /^[0-9]{1,20}$/.test(leadId) ? `https://${host}/leads/detail/${leadId}` : null;
}
