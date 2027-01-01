import { getAuthToken } from '@/features/auth/auth-store';
import { callApi } from '@/features/builder/api';
import { checkSessionInvalid } from '@/features/chat/api';
import { DiscoveryApiError } from '@/features/discovery/api';
import { API_BASE } from '@/lib/api-config';

/** Выгрузка (`/api/exports`, docs/SKILLS_V4.md, 3.5): файл CSV и листы в Google Таблице. */

export interface SheetExport {
  /** `false` — Google Таблицы аккаунту не открыты. */
  available: boolean;
  /** Google подключён и таблица на месте. */
  connected: boolean;
  enabled: boolean;
  /** Когда листы обновились в последний раз. */
  at: string | null;
  /** Код последнего сбоя. */
  error: string | null;
  url: string | null;
}

/** Файл под входом: обычная ссылка не передала бы сессию. */
export async function downloadFile(path: string, fallback: string): Promise<void> {
  const token = getAuthToken();
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'include',
    });
  } catch {
    throw new DiscoveryApiError('network_error', '', 0);
  }
  checkSessionInvalid(response);
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    throw new DiscoveryApiError(
      body?.error?.code ?? 'unknown_error',
      body?.error?.message ?? '',
      response.status,
    );
  }
  const name = /filename="([\w.-]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1];
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name ?? fallback;
  link.click();
  URL.revokeObjectURL(url);
}

export const exportsApi = {
  ledger: (period: string, language: string) =>
    downloadFile(
      `/exports/ledger.csv?period=${encodeURIComponent(period)}&lang=${language}`,
      'ketner-dengi.csv',
    ),
  deals: (language: string) =>
    downloadFile(`/exports/deals.csv?lang=${language}`, 'ketner-sdelki.csv'),
  stock: (language: string) =>
    downloadFile(`/exports/stock.csv?lang=${language}`, 'ketner-ostatki.csv'),
  customers: (language: string) =>
    downloadFile(`/exports/customers.csv?lang=${language}`, 'ketner-klienty.csv'),
  sheet: () => callApi<SheetExport>('/exports/sheet'),
  switchSheet: (enabled: boolean) =>
    callApi<SheetExport>('/exports/sheet', { method: 'PUT', body: JSON.stringify({ enabled }) }),
  refreshSheet: () => callApi<SheetExport>('/exports/sheet', { method: 'POST' }),
};
