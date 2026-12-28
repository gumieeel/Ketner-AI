/**
 * Запрос к системе записи ключом владельца: отметить, принят ли ключ, а отказ вернуть значением —
 * его разбирает вызывающий. Чужие ошибки — как есть.
 */

import { AltegioError, type AltegioAccess } from './altegio.js';
import type { BookingConnection, BookingConnectionStore } from './store.js';

/** Подключение агента и чем по нему обращаться. */
export interface BookingLink {
  connection: BookingConnection;
  access: AltegioAccess;
}

export interface RequestDeps {
  connections: Pick<BookingConnectionStore, 'noted'>;
  /** Ключ только что перестали принимать: владельцу — одно уведомление. */
  onRejected?: (connection: BookingConnection) => void;
}

export type Ask = <T>(
  link: BookingLink,
  run: (access: AltegioAccess) => Promise<T>,
) => Promise<T | AltegioError>;

export function createAsk({ connections, onRejected }: RequestDeps): Ask {
  return async (link, run) => {
    try {
      return await run(link.access);
    } catch (error) {
      if (!(error instanceof AltegioError)) throw error;
      if (await connections.noted(link.connection, link.access.key, error.code)) {
        onRejected?.(link.connection);
      }
      return error;
    }
  };
}
