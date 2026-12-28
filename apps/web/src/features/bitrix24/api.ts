import { callApi } from '@/features/builder/api';

/** Подключение Bitrix24 (`/api/integrations/bitrix24`, docs/BITRIX24.md). Ссылку сервер не возвращает. */
export interface Bitrix24Status {
  /** `false` — раздел закрыли, а Bitrix24 ещё подключён: можно только отключить. */
  available: boolean;
  connected: boolean;
  status: 'connected' | 'reconnect_required' | null;
  /** Адрес: `firma.bitrix24.ru`. */
  portal: string | null;
  lastErrorCode: string | null;
  tier: {
    active: boolean;
    name: string | null;
    servicesUsed: number;
    servicesLimit: number;
  } | null;
}

const path = '/integrations/bitrix24';

export const bitrix24Api = {
  status: () => callApi<Bitrix24Status>(path),
  /** Сервер сначала проверяет ссылку. */
  connect: (link: string) =>
    callApi<Bitrix24Status>(path, { method: 'POST', body: JSON.stringify({ link }) }),
  disconnect: () => callApi<Bitrix24Status>(path, { method: 'DELETE' }),
};
