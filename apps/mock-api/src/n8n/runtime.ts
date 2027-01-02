/**
 * Общие для сервера объекты шаблонов: кто их выполняет и очередь очистки.
 *
 * По умолчанию шаблоны выполняет сам Ketner (n8n/direct.ts). `AUTOMATION_ENGINE=n8n` вместе с
 * `N8N_BASE_URL` и `N8N_API_KEY` возвращает сервис n8n (docs/N8N_TEMPLATES.md, 2.0).
 *
 * Очередь в памяти, пока db/sync.ts не подключит таблицу `n8n_purge_queue` (миграция 0018).
 */

import { N8nAdapter, n8nConfigFromEnv, type AutomationEngine } from './adapter.js';
import { DirectEngine } from './direct.js';
import { memoryPurgeQueue, processPurgeQueue, type N8nPurgeQueue } from './purge.js';

const direct = new DirectEngine();
let adapter: { key: string; value: N8nAdapter } | null = null;
let purgeQueue: N8nPurgeQueue = memoryPurgeQueue();

/** Выбран сервис n8n, а не сам Ketner. */
export function usesN8n(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTOMATION_ENGINE?.trim().toLowerCase() === 'n8n';
}

/**
 * Кто выполняет шаблоны. `null` — выбран n8n, но он не настроен. Адаптер n8n пересоздаётся при смене
 * настроек.
 */
export function automationEngine(env: NodeJS.ProcessEnv = process.env): AutomationEngine | null {
  if (!usesN8n(env)) return direct;
  const config = n8nConfigFromEnv(env);
  if (!config) {
    adapter = null;
    return null;
  }
  const key = `${config.baseUrl}\n${config.apiKey}`;
  if (adapter?.key !== key) adapter = { key, value: new N8nAdapter(config) };
  return adapter.value;
}

/** Проверка для оповещений: `null` — n8n не используется, проверять нечего. */
export async function n8nHealthy(env: NodeJS.ProcessEnv = process.env): Promise<boolean | null> {
  return usesN8n(env) ? ((await automationEngine(env)?.healthy()) ?? null) : null;
}

export function n8nPurgeQueue(): N8nPurgeQueue {
  return purgeQueue;
}

export function setN8nPurgeQueue(queue: N8nPurgeQueue): void {
  purgeQueue = queue;
}

let sweepTimer: NodeJS.Timeout | null = null;

/**
 * Обход очереди очистки раз в 10 минут — только когда очередь в Postgres (таблицы 0018) и выбран
 * n8n: без него в очереди лежат только его прежние объекты. Тесты вызывают `processPurgeQueue` сами.
 */
export function startN8nPurgeSweep(intervalMs = 10 * 60_000): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const engine = usesN8n() ? automationEngine() : null;
    if (!engine) return;
    processPurgeQueue(engine, purgeQueue).catch((error: unknown) => {
      console.error(
        '[n8n] обход очереди очистки не выполнен:',
        error instanceof Error ? error.message : 'ошибка',
      );
    });
  }, intervalMs);
  sweepTimer.unref();
}
