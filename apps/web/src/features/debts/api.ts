import { callApi } from '@/features/builder/api';
import type { Language } from '@/features/preferences/preferences-store';

/** Клиент «Кто должен» (`/api/debts`, docs/SKILLS_V4.md, 3.3): только после входа и пока умения открыты. */

export interface Debt {
  /** Сделка, а без неё — счёт. */
  key: string;
  customer: string | null;
  title: string | null;
  /** Осталось оплатить. */
  left: number;
  paid: number;
  currency: string;
  /** Номера неоплаченных счетов. */
  invoices: string[];
  /** День, `2027-01-14`. */
  dueOn: string | null;
  /** Сколько из этого просрочено. */
  overdue: number;
  /** Клиент просил не писать. */
  stopped: boolean;
  reminder: { text: string; links: Array<{ app: 'whatsapp' | 'telegram'; url: string }> } | null;
}

export const debtsApi = {
  list: (language: Language) =>
    callApi<{ today: string; debts: Debt[] }>(`/debts?lang=${language === 'en' ? 'en' : 'ru'}`),
  /** `left` — сумма, которую видел владелец: долг изменился — запись не появится. */
  pay: (key: string, input: { left: number; amount: number }) =>
    callApi<unknown>(`/debts/${encodeURIComponent(key)}/paid`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
};
