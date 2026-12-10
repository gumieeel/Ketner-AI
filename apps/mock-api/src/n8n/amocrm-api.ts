/**
 * Прямые запросы Ketner к amoCRM (docs/N8N_AMOCRM.md, 4): воронки и этапы для выбора владельцем и
 * поиск сделки заявки при неясном исходе. Сделку создаёт n8n (шаблон `lead_to_amocrm`), не Ketner.
 *
 * Формат — по документации amoCRM на 10.12.2026 (leads_pipelines, leads-api). Ошибки — только коды;
 * ответ amoCRM в логи не попадает.
 */

const TIMEOUT_MS = 15_000;
/** Закрытые этапы каждой воронки: «Успешно реализовано» и «Закрыто и не реализовано». */
const CLOSED_STATUSES = new Set([142, 143]);

export type AmocrmApiErrorCode =
  | 'unauthorized'
  | 'payment_required'
  | 'forbidden'
  | 'rate_limited'
  | 'unavailable'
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
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`https://${host}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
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

/** Ссылка на сделку в интерфейсе amoCRM. */
export function amocrmLeadUrl(host: string, leadId: string): string | null {
  return /^[0-9]{1,20}$/.test(leadId) ? `https://${host}/leads/detail/${leadId}` : null;
}
