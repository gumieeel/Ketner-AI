import { callApi } from '@/features/builder/api';

/** Возврат клиентов и допродажа (`/api/winback`, docs/SKILLS_V4.md, 2.4). */
export const PAIRS_MAX = 10;
export const WINBACK_DAYS_MIN = 14;
export const WINBACK_DAYS_MAX = 150;

/** «После стрижки через 30 дней — окрашивание». */
export interface ServicePair {
  after: string;
  days: number;
  offer: string;
}
export interface Winback {
  enabled: boolean;
  days: number;
  pairs: ServicePair[];
}

export const winbackApi = {
  get: () => callApi<Winback>('/winback'),
  save: (input: Winback & { consent?: true }) =>
    callApi<Winback>('/winback', { method: 'PUT', body: JSON.stringify(input) }),
};
