/**
 * Адаптер Ketner к внутреннему n8n (docs/N8N_TEMPLATES.md, 4; docs/N8N_DEPLOYMENT.md, 2). n8n доступен
 * только Ketner по частной сети Render; ключ API — с правами только на процессы, учётные данные и
 * запуски. Ошибки — только коды: ни ключ, ни секрет вебхука, ни текст ответа n8n или сервиса в
 * ошибки и логи не попадают.
 */

export interface N8nConfig {
  /** Внутренний адрес n8n без завершающего `/`, например `http://ketner-n8n:5678`. */
  baseUrl: string;
  apiKey: string;
}

/** `N8N_BASE_URL` и `N8N_API_KEY`; без любого из них n8n в Ketner нет (null). */
export function n8nConfigFromEnv(env: NodeJS.ProcessEnv = process.env): N8nConfig | null {
  const baseUrl = env.N8N_BASE_URL?.trim().replace(/\/+$/, '');
  const apiKey = env.N8N_API_KEY?.trim();
  if (!baseUrl || !apiKey || !/^https?:\/\/[^\s/]+$/.test(baseUrl)) return null;
  return { baseUrl, apiKey };
}

export class N8nApiError extends Error {
  constructor(
    /**
     * `unavailable` (n8n не ответил: не запущен, сеть), `unauthorized` (401: ключ неверный или
     * отозван), `forbidden` (403: у ключа нет права), `conflict` (409), `rate_limit` (429),
     * `bad_response`, `http_<статус>`.
     */
    readonly code: string,
  ) {
    super(`n8n API: ${code}`);
    this.name = 'N8nApiError';
  }
}

/**
 * Итог запуска шаблона через вебхук (N8N_TEMPLATES, 4.2–4.4):
 * - `ok` — сервис создал запись; `ref` — её id, если сервис его дал;
 * - `failed` — сервис отказал; `code` решает, повторять ли (4.3);
 * - `not_ready` — вебхук не зарегистрирован (процесс не активен или удалён): ничего не отправлено;
 * - `unavailable` — n8n не принял запрос: ничего не отправлено, повтор безопасен;
 * - `unknown` — n8n принял запрос, а итог неизвестен: вслепую не повторять, сначала сверка (4.4).
 */
export type RunOutcome =
  | { kind: 'ok'; ref: string | null }
  | {
      kind: 'failed';
      code: RunFailureCode;
      status: number | null;
      /** Причина от сервиса (Google: `error.errors[0].reason`), только буквы; иначе нет. */
      reason?: string | null;
    }
  | { kind: 'not_ready' }
  | { kind: 'unavailable' }
  | { kind: 'unknown'; reason: 'timeout' | 'network' | 'n8n_error' | 'bad_response' | 'no_status' };

export type RunFailureCode =
  | 'validation'
  | 'auth'
  | 'not_found'
  | 'rate_limit'
  | 'provider_5xx'
  | 'forbidden'
  | 'provider_other';

/** Коды, при которых Ketner повторяет запуск сам (N8N_TEMPLATES, 4.3). */
export const RETRYABLE_FAILURES: ReadonlySet<RunFailureCode> = new Set([
  'rate_limit',
  'provider_5xx',
]);

/** Ответ сервиса (статус из узла HTTP Request) → код Ketner. */
export function failureCodeForStatus(status: number): RunFailureCode {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'provider_5xx';
  if (status === 400 || status === 409 || status === 422) return 'validation';
  return 'provider_other';
}

/** Запрос к API n8n. */
const API_TIMEOUT_MS = 15_000;
/** Вебхук: n8n принял запрос и не ответил за 60 с — исход неизвестен (N8N_TEMPLATES, 4.4). */
const WEBHOOK_TIMEOUT_MS = 60_000;
/** Снятие с публикации у n8n идёт в фоне: каждый шаг удаления ждёт его до 15 с. */
const UNPUBLISH_ATTEMPTS = 30;
const UNPUBLISH_DELAY_MS = 500;
const REF_FORMAT = /^[A-Za-z0-9_-]{1,128}$/;
/** Ошибки соединения, при которых запрос точно не дошёл до n8n. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

/** Запрос точно не дошёл: соединения не было. */
export function notSent(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' && NOT_SENT.has(cause.code);
}

export function isTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** id записи от сервиса — только в ожидаемой форме. */
export function refOf(id: unknown): string | null {
  return typeof id === 'string' && REF_FORMAT.test(id) ? id : null;
}

/** Кому и от чьего имени: нужно, когда запрос делает сам Ketner (n8n/direct.ts). */
export interface RunTarget {
  templateId: string;
  accessToken: string;
}

/**
 * Кто выполняет шаблоны: сам Ketner (`DirectEngine`, по умолчанию) или сервис n8n (`N8nAdapter`,
 * `AUTOMATION_ENGINE=n8n`). Выбор — n8n/runtime.ts.
 */
export type AutomationEngine = Pick<
  N8nAdapter,
  | 'healthy'
  | 'createCredential'
  | 'updateCredential'
  | 'deleteCredential'
  | 'createWorkflow'
  | 'activateWorkflow'
  | 'removeWorkflow'
  | 'listExecutions'
  | 'deleteExecution'
  | 'runWebhook'
>;

export interface N8nAdapterOptions {
  fetchImpl?: typeof fetch;
  /** Пауза между попытками снять процесс с публикации; в тестах 0. */
  sleep?: (ms: number) => Promise<void>;
  webhookTimeoutMs?: number;
}

export interface N8nExecutionSummary {
  id: string;
  workflowId: string | null;
  status: string | null;
}

export class N8nAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly webhookTimeoutMs: number;

  constructor(
    private readonly config: N8nConfig,
    options: N8nAdapterOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.webhookTimeoutMs = options.webhookTimeoutMs ?? WEBHOOK_TIMEOUT_MS;
  }

  private async api(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: unknown }> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.baseUrl}/api/v1${path}`, {
        method,
        headers: {
          'X-N8N-API-KEY': this.config.apiKey,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      throw new N8nApiError('unavailable');
    }
    const data = (await response.json().catch(() => null)) as unknown;
    return { status: response.status, data };
  }

  private static fail(status: number): never {
    if (status === 401) throw new N8nApiError('unauthorized');
    if (status === 403) throw new N8nApiError('forbidden');
    if (status === 409) throw new N8nApiError('conflict');
    if (status === 429) throw new N8nApiError('rate_limit');
    if (status === 502 || status === 503) throw new N8nApiError('unavailable');
    throw new N8nApiError(`http_${status}`);
  }

  private static id(data: unknown): string {
    const id = (data as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !REF_FORMAT.test(id)) throw new N8nApiError('bad_response');
    return id;
  }

  /**
   * n8n готов принимать запросы (`/healthz/readiness`, без ключа). Простой `/healthz` отвечает 200
   * раньше: несколько секунд после запуска адреса API и вебхуков ещё 404 (проверено на 2.46.6).
   */
  async healthy(): Promise<boolean> {
    try {
      const response = await this.fetchImpl(`${this.config.baseUrl}/healthz/readiness`, {
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Учётные данные клиента в n8n (шифруются ключом n8n). Возвращает id в n8n. */
  async createCredential(input: {
    name: string;
    type: string;
    data: Record<string, unknown>;
  }): Promise<string> {
    const { status, data } = await this.api('POST', '/credentials', input);
    if (status !== 200 && status !== 201) N8nAdapter.fail(status);
    return N8nAdapter.id(data);
  }

  /**
   * Новые данные тех же учётных данных (Notion: свежий access-токен после обновления пары в
   * Ketner). Процессы, которые на них ссылаются, сразу работают с новыми данными.
   */
  async updateCredential(id: string, data: Record<string, unknown>): Promise<void> {
    const { status } = await this.api('PATCH', `/credentials/${encodeURIComponent(id)}`, { data });
    if (status === 200) return;
    if (status === 404) throw new N8nApiError('not_found');
    N8nAdapter.fail(status);
  }

  /** Удаление учётных данных; уже удалённые (404) — тоже успех. */
  async deleteCredential(id: string): Promise<void> {
    const { status } = await this.api('DELETE', `/credentials/${encodeURIComponent(id)}`);
    if (status === 404 || status === 200 || status === 204) return;
    N8nAdapter.fail(status);
  }

  /** Копия процесса (`instantiateTemplate`). Создаётся неактивной. Возвращает id в n8n. */
  async createWorkflow(definition: {
    name: string;
    nodes: unknown[];
    connections: Record<string, unknown>;
    settings?: Record<string, unknown>;
  }): Promise<string> {
    const { name, nodes, connections, settings } = definition;
    const { status, data } = await this.api('POST', '/workflows', {
      name,
      nodes,
      connections,
      settings: settings ?? {},
    });
    if (status !== 200 && status !== 201) N8nAdapter.fail(status);
    return N8nAdapter.id(data);
  }

  async activateWorkflow(id: string): Promise<void> {
    const { status } = await this.api('POST', `/workflows/${encodeURIComponent(id)}/activate`);
    if (status !== 200) N8nAdapter.fail(status);
  }

  /** Есть ли процесс в n8n (для проверок после удаления). */
  async workflowExists(id: string): Promise<boolean> {
    const { status } = await this.api('GET', `/workflows/${encodeURIComponent(id)}`);
    if (status === 404) return false;
    if (status === 200) return true;
    N8nAdapter.fail(status);
  }

  /**
   * Удаление процесса. n8n 2.x не удаляет опубликованный процесс: сначала снять с публикации, затем
   * в архив, затем удалить. Снятие идёт в фоне, и пока оно не закончилось, архив или удаление
   * отвечают 409 «still being unpublished» — шаг повторяется. Все шаги повторяемы (проверено на
   * 2.46.6: снятие и архив уже архивного процесса — 200), поэтому прерванное удаление можно начать
   * заново. Уже удалённый процесс (404 на любом шаге) — успех.
   */
  async removeWorkflow(id: string): Promise<void> {
    const path = `/workflows/${encodeURIComponent(id)}`;
    const steps: [method: string, stepPath: string][] = [
      ['POST', `${path}/deactivate`],
      ['POST', `${path}/archive`],
      ['DELETE', path],
    ];
    for (const [method, stepPath] of steps) {
      for (let attempt = 1; ; attempt += 1) {
        const { status } = await this.api(method, stepPath);
        if (status === 404) return;
        if (status === 200 || status === 204) break;
        if (status !== 409 || attempt >= UNPUBLISH_ATTEMPTS) N8nAdapter.fail(status);
        await this.sleep(UNPUBLISH_DELAY_MS);
      }
    }
  }

  /** Сохранённые запуски процесса (n8n хранит только запуски с ошибкой). */
  async listExecutions(workflowId: string): Promise<N8nExecutionSummary[]> {
    const query = new URLSearchParams({ workflowId, limit: '100' });
    const { status, data } = await this.api('GET', `/executions?${query.toString()}`);
    if (status !== 200) N8nAdapter.fail(status);
    const items = (data as { data?: unknown } | null)?.data;
    if (!Array.isArray(items)) throw new N8nApiError('bad_response');
    return items.map((item: { id?: unknown; workflowId?: unknown; status?: unknown }) => ({
      id: String(item.id),
      workflowId: typeof item.workflowId === 'string' ? item.workflowId : null,
      status: typeof item.status === 'string' ? item.status : null,
    }));
  }

  /** Удаление запуска (данные заявки в запуске с ошибкой); уже удалённый — успех. */
  async deleteExecution(id: string): Promise<void> {
    const { status } = await this.api('DELETE', `/executions/${encodeURIComponent(id)}`);
    if (status === 404 || status === 200 || status === 204) return;
    N8nAdapter.fail(status);
  }

  /**
   * Запуск копии процесса: `POST /webhook/<path>` с секретом развёртывания в заголовке
   * `X-Ketner-Secret`. Не бросает: каждый исход — значение `RunOutcome`.
   */
  async runWebhook(
    webhookPath: string,
    secret: string,
    payload: unknown,
    // Токен у n8n свой — в учётных данных.
    _target?: RunTarget,
  ): Promise<RunOutcome> {
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.config.baseUrl}/webhook/${encodeURIComponent(webhookPath)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Ketner-Secret': secret },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.webhookTimeoutMs),
        },
      );
    } catch (error) {
      if (isTimeout(error)) return { kind: 'unknown', reason: 'timeout' };
      if (notSent(error)) return { kind: 'unavailable' };
      // Соединение оборвалось после отправки: n8n мог успеть запустить процесс.
      return { kind: 'unknown', reason: 'network' };
    }
    if (response.status === 404) return { kind: 'not_ready' };
    if (response.status === 502 || response.status === 503) return { kind: 'unavailable' };
    let body: {
      ok?: unknown;
      status?: unknown;
      ref?: unknown;
      code?: unknown;
      reason?: unknown;
    } | null;
    try {
      body = (await response.json()) as typeof body;
    } catch {
      return { kind: 'unknown', reason: 'bad_response' };
    }
    if (response.status === 403 && body?.code === 'forbidden') {
      return { kind: 'failed', code: 'forbidden', status: null };
    }
    if (response.status !== 200 || !body || typeof body !== 'object') {
      return { kind: 'unknown', reason: 'n8n_error' };
    }
    if (body.ok === true) {
      return { kind: 'ok', ref: refOf(body.ref) };
    }
    const status = typeof body.status === 'number' ? body.status : null;
    // Узел сервиса упал без ответа (сеть, таймаут): сервис мог успеть создать запись.
    if (status === null) return { kind: 'unknown', reason: 'no_status' };
    const reason =
      typeof body.reason === 'string' && /^[A-Za-z]{1,40}$/.test(body.reason) ? body.reason : null;
    return {
      kind: 'failed',
      code: failureCodeForStatus(status),
      status,
      ...(reason ? { reason } : {}),
    };
  }
}
