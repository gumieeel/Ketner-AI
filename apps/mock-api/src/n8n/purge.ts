/**
 * Очередь очистки n8n (docs/N8N_TEMPLATES.md, 2.2 и 3.4; таблица `n8n_purge_queue` из 0018):
 * объекты n8n, которые нужно удалить, а сразу не получилось (n8n недоступен) или строка Ketner уже
 * удалена (стирание аккаунта, удаление агента — триггеры 0018). Только непрозрачные id объектов
 * n8n, без данных аккаунта. Обход удаляет объект в n8n и строку очереди; 404 от n8n — тоже успех.
 */

import { N8nApiError, type AutomationEngine } from './adapter.js';

export type N8nObjectKind = 'workflow' | 'credential' | 'execution';
export type N8nPurgeReason =
  'solution_deleted' | 'connection_deleted' | 'account_erased' | 'n8n_unavailable';

export interface N8nPurgeItem {
  kind: N8nObjectKind;
  n8nId: string;
  attempts: number;
}

export interface N8nPurgeQueue {
  enqueue(kind: N8nObjectKind, n8nId: string, reason: N8nPurgeReason): Promise<void>;
  list(limit: number): Promise<N8nPurgeItem[]>;
  done(kind: N8nObjectKind, n8nId: string): Promise<void>;
  failed(kind: N8nObjectKind, n8nId: string, code: string): Promise<void>;
  size(): Promise<number>;
}

/** Очередь в памяти — для тестов и пока нет базы. */
export function memoryPurgeQueue(): N8nPurgeQueue & { items: Map<string, N8nPurgeItem> } {
  const items = new Map<string, N8nPurgeItem>();
  const key = (kind: string, id: string) => `${kind}:${id}`;
  return {
    items,
    async enqueue(kind, n8nId) {
      if (!items.has(key(kind, n8nId))) items.set(key(kind, n8nId), { kind, n8nId, attempts: 0 });
    },
    async list(limit) {
      return [...items.values()].slice(0, limit).map((item) => ({ ...item }));
    },
    async done(kind, n8nId) {
      items.delete(key(kind, n8nId));
    },
    async failed(kind, n8nId) {
      const item = items.get(key(kind, n8nId));
      if (item) item.attempts += 1;
    },
    async size() {
      return items.size;
    },
  };
}

/** Сколько раз подряд перечитать запуски процесса (по 100 за раз), прежде чем отложить удаление. */
const EXECUTION_PAGES = 20;

/**
 * Удаляет сохранённые запуски процесса. n8n хранит только запуски с ошибкой
 * (`EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`), а в них — данные заявки, поэтому они удаляются явно, до
 * самого процесса, а не ждут 7 дней (`EXECUTIONS_DATA_MAX_AGE=168`) или каскада в базе n8n.
 * Возвращает, сколько удалено. Не уложились в `EXECUTION_PAGES` страниц — `executions_left`:
 * процесс остаётся в очереди очистки, следующий обход дочистит.
 */
export async function deleteWorkflowExecutions(
  n8n: AutomationEngine,
  workflowId: string,
): Promise<number> {
  let deleted = 0;
  for (let page = 0; page < EXECUTION_PAGES; page += 1) {
    let executions;
    try {
      executions = await n8n.listExecutions(workflowId);
    } catch (error) {
      // Процесса уже нет (повтор из очереди очистки) — и его запусков тоже.
      if (error instanceof N8nApiError && error.code === 'http_404') return deleted;
      throw error;
    }
    if (executions.length === 0) return deleted;
    for (const execution of executions) {
      await n8n.deleteExecution(execution.id);
      deleted += 1;
    }
  }
  throw new N8nApiError('executions_left');
}

/**
 * Удаляет объект n8n по виду; уже удалённый — успех (адаптер считает 404 успехом). У процесса
 * сначала удаляются его запуски с ошибкой (`deleteWorkflowExecutions`), затем сам процесс — так и
 * при выключении шаблона, и при удалении агента или аккаунта, и в очереди очистки.
 */
export async function deleteN8nObject(
  n8n: AutomationEngine,
  kind: N8nObjectKind,
  n8nId: string,
): Promise<void> {
  if (kind === 'workflow') {
    await deleteWorkflowExecutions(n8n, n8nId);
    await n8n.removeWorkflow(n8nId);
  } else if (kind === 'credential') await n8n.deleteCredential(n8nId);
  else await n8n.deleteExecution(n8nId);
}

/**
 * Удалить объект сейчас, а не вышло — в очередь. Возвращает, удалён ли объект сразу. Не бросает:
 * сбой очереди (база) пишется в лог, объект останется в n8n до ручного разбора.
 */
export async function deleteOrQueue(
  n8n: AutomationEngine | null,
  queue: N8nPurgeQueue,
  kind: N8nObjectKind,
  n8nId: string,
  reason: N8nPurgeReason,
  log: (message: string) => void,
): Promise<boolean> {
  if (n8n) {
    try {
      await deleteN8nObject(n8n, kind, n8nId);
      return true;
    } catch (error) {
      log(
        `[n8n] ${kind} не удалён сразу (${error instanceof N8nApiError ? error.code : 'error'}) — в очередь очистки`,
      );
    }
  }
  try {
    await queue.enqueue(kind, n8nId, n8n ? 'n8n_unavailable' : reason);
  } catch {
    log(`[n8n] ${kind} не поставлен в очередь очистки — разобрать вручную`);
  }
  return false;
}

/** Один обход очереди: до `limit` объектов. Возвращает, сколько удалено и сколько осталось. */
export async function processPurgeQueue(
  n8n: AutomationEngine,
  queue: N8nPurgeQueue,
  options: { limit?: number; log?: (message: string) => void } = {},
): Promise<{ deleted: number; failed: number }> {
  const log = options.log ?? ((message: string) => console.warn(message));
  let deleted = 0;
  let failed = 0;
  for (const item of await queue.list(options.limit ?? 50)) {
    try {
      await deleteN8nObject(n8n, item.kind, item.n8nId);
      await queue.done(item.kind, item.n8nId);
      deleted += 1;
    } catch (error) {
      const code =
        error instanceof N8nApiError
          ? error.code.slice(0, 40).replace(/[^a-z0-9_]/g, '_')
          : 'error';
      await queue.failed(item.kind, item.n8nId, code).catch(() => {});
      failed += 1;
      // n8n недоступен — дальше по списку нет смысла.
      if (code === 'unavailable') break;
    }
  }
  if (deleted || failed) log(`[n8n] очистка: удалено ${deleted}, не удалось ${failed}`);
  return { deleted, failed };
}
