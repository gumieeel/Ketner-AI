/**
 * Общие для сервера объекты n8n: адаптер (по `N8N_BASE_URL` и `N8N_API_KEY`) и очередь очистки.
 * Очередь в памяти, пока db/sync.ts не подключит таблицу `n8n_purge_queue` (миграция 0018).
 */

import { N8nAdapter, n8nConfigFromEnv } from './adapter.js';
import { memoryPurgeQueue, processPurgeQueue, type N8nPurgeQueue } from './purge.js';

let adapter: { key: string; value: N8nAdapter } | null = null;
let purgeQueue: N8nPurgeQueue = memoryPurgeQueue();

/** Адаптер n8n или `null`, если n8n не настроен. Пересоздаётся при смене настроек. */
export function n8nAdapter(env: NodeJS.ProcessEnv = process.env): N8nAdapter | null {
  const config = n8nConfigFromEnv(env);
  if (!config) {
    adapter = null;
    return null;
  }
  const key = `${config.baseUrl}\n${config.apiKey}`;
  if (adapter?.key !== key) adapter = { key, value: new N8nAdapter(config) };
  return adapter.value;
}

export function n8nPurgeQueue(): N8nPurgeQueue {
  return purgeQueue;
}

export function setN8nPurgeQueue(queue: N8nPurgeQueue): void {
  purgeQueue = queue;
}

let sweepTimer: NodeJS.Timeout | null = null;

/**
 * Обход очереди очистки раз в 10 минут — только когда очередь в Postgres (таблицы 0018) и n8n
 * настроен. Тесты вызывают `processPurgeQueue` сами.
 */
export function startN8nPurgeSweep(intervalMs = 10 * 60_000): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const n8n = n8nAdapter();
    if (!n8n) return;
    processPurgeQueue(n8n, purgeQueue).catch((error: unknown) => {
      console.error(
        '[n8n] обход очереди очистки не выполнен:',
        error instanceof Error ? error.message : 'ошибка',
      );
    });
  }, intervalMs);
  sweepTimer.unref();
}
