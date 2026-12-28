import { callApi } from '@/features/builder/api';

/** Система записи агента (`/api/solutions/:id/booking-system`, docs/ONLINE_BOOKING.md). Ключ сервер не возвращает. */
export interface BookingSystemStatus {
  /** `false` — раздел закрыли или нет тарифа, а система ещё подключена: можно только отключить. */
  available: boolean;
  connected: boolean;
  system: 'altegio' | null;
  status: 'connected' | 'reconnect_required' | null;
  /** Номер формы: её адрес — `n<номер>.alteg.io`. */
  formId: number | null;
  lastErrorCode: string | null;
  /** Только в ответе на подключение: что прочитали в форме. */
  services?: number;
  staff?: number;
  phoneConfirmation?: boolean;
}

export function bookingSystemApi(agentId: string) {
  const path = `/solutions/${encodeURIComponent(agentId)}/booking-system`;
  return {
    status: () => callApi<BookingSystemStatus>(path),
    /** Сервер сначала проверяет ключ у Altegio. */
    connect: (key: string, form: string) =>
      callApi<BookingSystemStatus>(path, { method: 'POST', body: JSON.stringify({ key, form }) }),
    disconnect: () => callApi<BookingSystemStatus>(path, { method: 'DELETE' }),
  };
}
