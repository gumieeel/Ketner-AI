import { callApi } from '@/features/builder/api';

/** Умения и тариф (`/api/skills/plan`): без тарифа — воронка и учёт с пределами. */
export type SkillsPlan =
  | { full: true }
  | {
      full: false;
      deals: { used: number; limit: number };
      ledger: { used: number; limit: number };
    };

export const planApi = { get: () => callApi<SkillsPlan>('/skills/plan') };
