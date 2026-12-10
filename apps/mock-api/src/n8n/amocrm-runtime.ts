/**
 * Суточный обход подключений amoCRM (docs/N8N_AMOCRM.md, 3): пары токенов старше 30 дней
 * обновляются, чтобы refresh-токен (живёт 3 месяца) не истёк у владельца без заявок.
 */

import type { AmocrmConnections } from './amocrm-connections.js';

const DAY_MS = 24 * 60 * 60_000;
let timer: NodeJS.Timeout | null = null;

export function startAmocrmRefreshSweep(
  connections: Pick<AmocrmConnections, 'refreshStale'>,
  intervalMs = DAY_MS,
): void {
  if (timer) return;
  timer = setInterval(() => {
    connections
      .refreshStale()
      .then((count) => {
        if (count) console.warn(`[n8n] amoCRM: обновлено пар токенов: ${count}`);
      })
      .catch((error: unknown) => {
        console.error(
          '[n8n] amoCRM: суточное обновление токенов не выполнено:',
          error instanceof Error ? error.name : 'ошибка',
        );
      });
  }, intervalMs);
  timer.unref();
}
