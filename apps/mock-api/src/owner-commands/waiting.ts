import { randomUUID } from 'node:crypto';

const PENDING_MS = 60 * 60_000;
const PENDING_MAX = 1_000;

/** Ждёт кнопки час. Сервер один; после перезапуска владелец скажет ещё раз. */
export class Waiting<T extends { userId: string }> {
  private readonly items = new Map<string, T & { until: number }>();
  constructor(private readonly now: () => number) {}

  keep(item: T): string {
    const now = this.now();
    for (const [token, { until }] of this.items) if (until <= now) this.items.delete(token);
    // Больше — только при наплыве: самые старые уходят первыми.
    for (const token of this.items.keys()) {
      if (this.items.size < PENDING_MAX) break;
      this.items.delete(token);
    }
    const token = randomUUID();
    this.items.set(token, { ...item, until: now + PENDING_MS });
    return token;
  }

  /** Отдаёт один раз и только своему. */
  take(userId: string, token: string): T | null {
    const item = this.items.get(token);
    if (!item || item.userId !== userId || item.until <= this.now()) return null;
    this.items.delete(token);
    return item;
  }
}
