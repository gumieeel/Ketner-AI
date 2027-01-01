import { callApi } from '@/features/builder/api';

/** Клиент «Продаж» (`/api/deals`, docs/SKILLS_V4.md, 2.1): только после входа и пока они открыты. */

export const DEAL_STAGES = ['new', 'talking', 'offered', 'agreed', 'won', 'lost'] as const;
export type DealStage = (typeof DEAL_STAGES)[number];
/** Что владелец выбирает сам; остальные причины ставит сервер. */
export const LOST_REASONS = [
  'price',
  'timing',
  'competitor',
  'not_available',
  'no_reply',
  'other',
] as const;
export type LostReason = (typeof LOST_REASONS)[number] | 'opt_out' | 'not_a_deal';
export const CURRENCIES = ['KZT', 'RUB', 'USD', 'EUR', 'KGS', 'UZS', 'BYN', 'UAH'] as const;
export type Currency = (typeof CURRENCIES)[number];

export type CrmKind = 'amocrm' | 'bitrix24';
export const CRM_STAGES = ['new', 'talking', 'offered', 'agreed'] as const;
export type CrmStage = (typeof CRM_STAGES)[number];

export interface CrmView {
  /** Подключённая CRM; `null` — никакой. */
  crm: CrmKind | null;
  account: string | null;
  enabled: boolean;
  /** Код, почему сделки сейчас не уходят. */
  problem: string | null;
}

export interface CrmStages {
  pipelines: Array<{
    id: number;
    name: string;
    stages: Array<{ id: string; name: string }>;
    suggested: Record<CrmStage, string>;
  }>;
  pipelineId: number;
  stages: Record<CrmStage, string>;
}

export interface Deal {
  id: string;
  agentId: string | null;
  conversationId: string | null;
  source: 'web' | 'telegram' | 'telegram_personal' | 'whatsapp' | 'form' | 'mail' | 'manual';
  title: string;
  customerName: string | null;
  customerContact: string | null;
  /** Карточка в «Клиентах». */
  customerId: string | null;
  stage: DealStage;
  stageBy: 'code' | 'ai' | 'owner';
  stageAt: string;
  amount: number | null;
  currency: Currency | null;
  nextStep: string | null;
  /** День, `2027-01-14`. */
  nextStepOn: string | null;
  lostReason: LostReason | null;
  /** Та же сделка в CRM владельца. */
  crm: { name: CrmKind; url: string | null } | null;
  /** Правка по устаревшей версии не проходит. */
  version: number;
  createdAt: string;
}

export interface Board {
  enabled: boolean;
  /** Утром в Telegram — кому написать сегодня. */
  digest: boolean;
  currency: Currency;
  /** Прошлые 30 дней уже разложены по этапам. */
  ready: boolean;
  deals: Deal[];
  totals: Array<{ stage: DealStage; currency: Currency | null; count: number; amount: number }>;
}

export const TOTAL_PERIODS = ['week', 'last_week', 'month', 'last_month'] as const;
export type TotalPeriod = (typeof TOTAL_PERIODS)[number];
interface PaidTotals {
  count: number;
  /** Оплачены без суммы: в сумму и средний чек не входят. */
  unpriced: number;
  sums: Array<{ currency: Currency; amount: number; average: number }>;
}
export interface SalesTotals {
  from: string;
  to: string;
  today: string;
  /** Заявки периода и докуда они дошли. */
  leads: number;
  offered: number;
  agreed: number;
  won: number;
  /** Доля оплаченных; `null` — заявок мало, доля ничего не значит. */
  percent: number | null;
  paid: PaidTotals;
  sources: Array<{ source: Deal['source']; count: number }>;
  lost: {
    after: Exclude<DealStage, 'lost'>;
    count: number;
    of: number;
    reason: { code: LostReason; count: number } | null;
  } | null;
  /** Такой же отрезок перед этим. */
  before: { leads: number; paid: PaidTotals };
}

export interface DealFields {
  title: string;
  customerName: string | null;
  customerContact: string | null;
  amount: number | null;
  currency: Currency;
  nextStep: string | null;
  nextStepOn: string | null;
}
export type DealChange = Partial<DealFields> & {
  version: number;
  stage?: DealStage;
  lostReason?: LostReason;
  /** Вместе с «Оплачено» — записать приход в «Деньги». */
  income?: true;
};

const send = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});
const at = (id: string) => `/deals/${encodeURIComponent(id)}`;

export const dealsApi = {
  board: () => callApi<Board>('/deals'),
  settings: (input: { enabled?: boolean; digest?: boolean; currency?: Currency }) =>
    callApi<Board>('/deals/settings', send('PUT', input)),
  create: (
    input: Partial<DealFields> & { title: string; stage?: DealStage; customerId?: string },
  ) => callApi<{ deal: Deal }>('/deals', send('POST', input)),
  get: (id: string) =>
    callApi<{ deal: Deal; history: Array<{ stage: DealStage; at: string; ai: boolean }> }>(at(id)),
  change: (id: string, input: DealChange) => callApi<{ deal: Deal }>(at(id), send('PATCH', input)),
  /** Стереть клиента во всех сделках с этим контактом. */
  erase: (id: string) => callApi<unknown>(`${at(id)}/customer`, { method: 'DELETE' }),
  totals: (period: TotalPeriod) => callApi<SalesTotals>(`/deals/totals?period=${period}`),
  crm: () => callApi<CrmView>('/deals/crm'),
  crmStages: () => callApi<CrmStages>('/deals/crm/stages'),
  saveCrm: (
    input:
      { enabled: false } | { enabled: true; pipelineId: number; stages: Record<CrmStage, string> },
  ) => callApi<CrmView>('/deals/crm', send('PUT', input)),
};
