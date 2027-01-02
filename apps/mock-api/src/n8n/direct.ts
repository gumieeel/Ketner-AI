/**
 * Шаблоны без n8n (docs/N8N_TEMPLATES.md, 2.0): Ketner сам делает тот же запрос, который делала копия
 * процесса, — каждый шаблон каталога это один POST в сервис клиента (amoCRM — ещё примечание к
 * сделке). Отдельный сервис n8n и его база для этого не нужны (решение 02.01.2027: они стоили
 * ≈ $13 в месяц при нуле клиентов).
 *
 * Интерфейс тот же, что у `N8nAdapter`, поэтому журнал, повторы, сверка неясного исхода и карточки не
 * меняются. Токен — из подключения Ketner в момент отправки; «учётные данные» и «процессы» здесь —
 * только id для строк в базе (миграция 0018 требует их у включённых).
 *
 * Как и в n8n: адреса сервисов заданы здесь, переадресации не выполняются, повторов внутри нет, в
 * ошибки и логи не попадают ни токен, ни ответ сервиса.
 */

import { randomUUID } from 'node:crypto';
import {
  N8nApiError,
  failureCodeForStatus,
  isTimeout,
  notSent,
  refOf,
  type AutomationEngine,
  type RunOutcome,
  type RunTarget,
} from './adapter.js';
import { isAmocrmHost } from './amocrm-oauth.js';
import { googleErrorReason } from './google-calendar-api.js';
import { NOTION_VERSION } from './notion-api.js';

/** Сколько ждать сервис: как `timeout` узлов HTTP Request в шаблонах. */
const TIMEOUT_MS = 20_000;

interface ServiceRequest {
  url: string;
  headers?: Record<string, string>;
  body: unknown;
}

type Payload = Record<string, unknown>;

/** Запрос шаблона; `null` — в данных нет того, без чего запрос не собрать. */
function requestOf(templateId: string, payload: Payload): ServiceRequest | null {
  switch (templateId) {
    case 'lead_to_notion':
      return payload.page
        ? {
            url: 'https://api.notion.com/v1/pages',
            headers: { 'Notion-Version': NOTION_VERSION },
            body: payload.page,
          }
        : null;
    case 'lead_to_google_calendar':
      return typeof payload.calendarId === 'string' && payload.event
        ? {
            url: `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(payload.calendarId)}/events`,
            body: payload.event,
          }
        : null;
    case 'lead_to_gmail_confirmation':
      return typeof payload.raw === 'string'
        ? {
            url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
            body: { raw: payload.raw },
          }
        : null;
    case 'lead_to_amocrm':
      return isAmocrmHost(payload.host) && payload.lead
        ? { url: `https://${payload.host}/api/v4/leads/complex`, body: [payload.lead] }
        : null;
    default:
      return null;
  }
}

const ID_PREFIX = 'direct-';
const newId = () => `${ID_PREFIX}${randomUUID()}`;

/**
 * Объекты с другими id остались в базе n8n с прежних времён, отсюда их не удалить: ошибка оставляет
 * их в очереди очистки (n8n/purge.ts), пока n8n не вернут или не удалят вместе с базой.
 */
function ownOnly(id: string): void {
  if (!id.startsWith(ID_PREFIX)) throw new N8nApiError('unavailable');
}

export class DirectEngine implements AutomationEngine {
  constructor(
    private readonly options: {
      fetchImpl?: typeof fetch;
      timeoutMs?: number;
      log?: (message: string) => void;
    } = {},
  ) {}

  async healthy(): Promise<boolean> {
    return true;
  }

  async createCredential(): Promise<string> {
    return newId();
  }

  /** Копии токена нет: свежий берётся из подключения Ketner при отправке. */
  async updateCredential(): Promise<void> {}

  async deleteCredential(id: string): Promise<void> {
    ownOnly(id);
  }

  async createWorkflow(): Promise<string> {
    return newId();
  }

  async activateWorkflow(): Promise<void> {}

  async removeWorkflow(id: string): Promise<void> {
    ownOnly(id);
  }

  async listExecutions(): Promise<[]> {
    return [];
  }

  async deleteExecution(id: string): Promise<void> {
    ownOnly(id);
  }

  private post(request: ServiceRequest, accessToken: string): Promise<Response> {
    return (this.options.fetchImpl ?? fetch)(request.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...request.headers,
      },
      body: JSON.stringify(request.body),
      // Токен клиента уходит только на адрес из кода.
      redirect: 'manual',
      signal: AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS),
    });
  }

  /** Адрес и секрет вебхука нужны только n8n. Не бросает: каждый исход — значение `RunOutcome`. */
  async runWebhook(
    _path: string,
    _secret: string,
    payload: unknown,
    target?: RunTarget,
  ): Promise<RunOutcome> {
    const data = (payload ?? {}) as Payload;
    const request = target ? requestOf(target.templateId, data) : null;
    if (!target || !request) return { kind: 'failed', code: 'forbidden', status: null };
    let response: Response;
    try {
      response = await this.post(request, target.accessToken);
    } catch (error) {
      if (isTimeout(error)) return { kind: 'unknown', reason: 'timeout' };
      if (notSent(error)) return { kind: 'unavailable' };
      // Соединение оборвалось после отправки: сервис мог успеть создать запись.
      return { kind: 'unknown', reason: 'network' };
    }
    const body = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      const reason = googleErrorReason(body);
      return {
        kind: 'failed',
        code: failureCodeForStatus(response.status),
        status: response.status,
        ...(reason ? { reason } : {}),
      };
    }
    if (target.templateId !== 'lead_to_amocrm') {
      return { kind: 'ok', ref: refOf((body as { id?: unknown } | null)?.id) };
    }
    const dealId = Array.isArray(body) ? (body[0] as { id?: unknown } | undefined)?.id : null;
    // Принято, но без id сделки: вслепую не повторять — Ketner найдёт её по метке в названии.
    if (typeof dealId !== 'number') return { kind: 'unknown', reason: 'bad_response' };
    await this.addNote(data, dealId, target.accessToken);
    return { kind: 'ok', ref: String(dealId) };
  }

  /** Примечание к сделке. Сделка уже создана: сбой примечания заявку не повторяет. */
  private async addNote(data: Payload, dealId: number, accessToken: string): Promise<void> {
    if (typeof data.note !== 'string' || !data.note) return;
    let failed: string | null = null;
    try {
      const response = await this.post(
        {
          url: `https://${String(data.host)}/api/v4/leads/notes`,
          body: [{ entity_id: dealId, note_type: 'common', params: { text: data.note } }],
        },
        accessToken,
      );
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) failed = String(response.status);
    } catch {
      failed = 'нет ответа';
    }
    if (failed) {
      (this.options.log ?? console.warn)(
        `[шаблоны] amoCRM: сделка создана, примечание не добавлено (${failed})`,
      );
    }
  }
}
