/**
 * Что предлагает система записи: услуги, сотрудники и свободное время (docs/ONLINE_BOOKING.md, 3).
 * Услуги держатся 10 минут, время — 60 секунд: предел запросов общий на всех владельцев. Перед самой
 * записью время проверяется без кэша (visits.ts).
 */

import {
  AltegioError,
  type AltegioClient,
  type AltegioService,
  type AltegioStaff,
  type AltegioTime,
} from './altegio.js';
import { createAsk, type BookingLink, type RequestDeps } from './request.js';
import type { BookingConnectionStore } from './store.js';

const OFFER_MS = 10 * 60_000;
const TIMES_MS = 60_000;
/** Система не отвечает: столько не спрашиваем снова, чтобы не держать каждый ответ клиенту. */
const FAILURE_MS = 30_000;
const CACHE_MAX = 5_000;

export interface BookingOffer {
  link: BookingLink;
  services: AltegioService[];
  staff: AltegioStaff[];
}

export interface TimesQuery {
  serviceId: number;
  /** 0 — любой сотрудник. */
  staffId: number;
}

export interface BookingCatalogDeps extends RequestDeps {
  client: Pick<AltegioClient, 'services' | 'staff' | 'days' | 'times'>;
  connections: Pick<BookingConnectionStore, 'activeOf' | 'accessOf' | 'noted'>;
  now?: () => number;
}

export type BookingCatalog = ReturnType<typeof createBookingCatalog>;

export function createBookingCatalog(deps: BookingCatalogDeps) {
  const { client, connections, now = Date.now } = deps;
  const ask = createAsk(deps);
  const cache = new Map<string, { until: number; value: unknown }>();
  const cached = async <T>(
    key: string,
    ttl: number,
    load: () => Promise<T | AltegioError>,
  ): Promise<T | AltegioError> => {
    const found = cache.get(key);
    if (found && found.until > now()) return found.value as T | AltegioError;
    const value = await load();
    if (value instanceof AltegioError) ttl = Math.min(ttl, FAILURE_MS);
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(key, { until: now() + ttl, value });
    return value;
  };
  // Другой ключ той же формы — новые ответы: прежний мог показывать другое.
  const keyOf = ({ connection, access }: BookingLink, ...rest: Array<string | number>) =>
    [connection.id, access.key.slice(-12), ...rest].join('|');

  return {
    /** Запись агента идёт в систему бизнеса, даже если ключ сейчас не принимается. */
    connected: async (userId: string, solutionId: string): Promise<boolean> =>
      (await connections.activeOf(userId, solutionId)) !== null,

    /** Услуги и сотрудники. `null` — ключ не принят, система не ответила или услуг в форме нет. */
    async offer(userId: string, solutionId: string): Promise<BookingOffer | null> {
      const link = await connections.accessOf(userId, solutionId);
      if (!link) return null;
      const [services, staff] = await Promise.all([
        cached(keyOf(link, 'services'), OFFER_MS, () => ask(link, (a) => client.services(a))),
        cached(keyOf(link, 'staff'), OFFER_MS, () => ask(link, (a) => client.staff(a))),
      ]);
      if (services instanceof AltegioError || staff instanceof AltegioError) return null;
      return services.length > 0 ? { link, services, staff } : null;
    },

    /** Дни со свободным временем, `ГГГГ-ММ-ДД`. */
    days: (link: BookingLink, query: TimesQuery & { from: string; to: string }) => {
      const { serviceId, staffId, from, to } = query;
      return cached(keyOf(link, 'days', serviceId, staffId, from, to), TIMES_MS, () =>
        ask(link, (a) => client.days(a, { serviceIds: [serviceId], staffId, from, to })),
      );
    },

    times: (
      link: BookingLink,
      { serviceId, staffId, day }: TimesQuery & { day: string },
    ): Promise<AltegioTime[] | AltegioError> =>
      cached(keyOf(link, 'times', serviceId, staffId, day), TIMES_MS, () =>
        ask(link, (a) => client.times(a, { serviceIds: [serviceId], staffId, day })),
      ),

    /** Время только что заняли или освободили: следующий ответ — без кэша. */
    forget({ connection }: BookingLink): void {
      for (const key of cache.keys()) {
        if (key.startsWith(`${connection.id}|`) && /\|(days|times)\|/.test(key)) cache.delete(key);
      }
    },
  };
}
