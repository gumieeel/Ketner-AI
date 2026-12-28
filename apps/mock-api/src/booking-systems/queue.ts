/**
 * Общая очередь запросов к системе записи (docs/ONLINE_BOOKING.md, 3). Предел у Altegio — 5 запросов
 * в секунду и 200 в минуту на адрес сервера, то есть на всех клиентов Ketner сразу. Держимся ниже.
 *
 * Очередь выдаёт время начала запроса. Ждать дольше `maxWaitMs` нет смысла: клиент сидит в разговоре —
 * тогда `false`, и запрос не отправляется вовсе.
 */

export interface RequestQueue {
  /** Дождаться своей очереди; `false` — ждать слишком долго, запрос не отправлять. */
  enter(maxWaitMs?: number): Promise<boolean>;
  /** Система просит подождать: до этого времени никто не идёт. */
  pause(ms: number): void;
}

export const QUEUE_LIMITS = { perSecond: 4, perMinute: 180, maxWaitMs: 5_000 } as const;
/** Дольше по просьбе системы не ждём: ошибочный заголовок остановил бы запись всем. */
export const MAX_PAUSE_MS = 60_000;

export function createRequestQueue(
  options: {
    perSecond?: number;
    perMinute?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): RequestQueue {
  const perSecond = options.perSecond ?? QUEUE_LIMITS.perSecond;
  const perMinute = options.perMinute ?? QUEUE_LIMITS.perMinute;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  /** Время начала последних запросов, включая ещё ждущие; по возрастанию. */
  const starts: number[] = [];
  let pausedUntil = 0;

  return {
    async enter(maxWaitMs = QUEUE_LIMITS.maxWaitMs) {
      const at = now();
      const start = Math.max(
        at,
        pausedUntil,
        starts.at(-1) ?? 0,
        (starts.at(-perSecond) ?? -Infinity) + 1_000,
        (starts.at(-perMinute) ?? -Infinity) + 60_000,
      );
      if (start - at > maxWaitMs) return false;
      starts.push(start);
      if (starts.length > perMinute) starts.shift();
      if (start > at) await sleep(start - at);
      return true;
    },
    pause(ms) {
      pausedUntil = Math.max(pausedUntil, now() + Math.min(Math.max(ms, 0), MAX_PAUSE_MS));
    },
  };
}
