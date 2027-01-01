import { useEffect } from 'react';
import { create } from 'zustand';
import { useAuth } from '@/features/auth/auth-store';
import { callApi } from '@/features/builder/api';
import planFacts from './plan-facts.json';

/** Сколько дней пробного периода (сервер: services/tiers.ts, сверяет plan-facts.test.ts). */
export const TRIAL_DAYS = planFacts.tiers.trialDays;

export type TrialState =
  /** Гость: сначала вход. */
  'login_required' | 'available' | 'active' | 'ended' | 'has_plan' | 'unavailable';

export interface Trial {
  state: TrialState;
  days: number;
  startedAt: string | null;
  endsAt: string | null;
  daysLeft: number;
}

interface TrialReply {
  trial: Trial;
  /** «Клиенты», «Деньги», «Документы» и другие разделы открыты тому, кто смотрит. */
  sections: boolean;
}

interface TrialStore {
  reply: TrialReply | null;
  /** Чей ответ: id аккаунта, `guest` или `null` — ещё не спрашивали. */
  owner: string | null;
  load: (owner: string) => void;
  start: () => Promise<void>;
}

const known = (reply: TrialReply | undefined): TrialReply | null =>
  reply?.trial?.state ? reply : null;

export const useTrialStore = create<TrialStore>((set, get) => ({
  reply: null,
  owner: null,
  load: (owner) => {
    if (get().owner === owner) return;
    set({ owner, reply: null });
    callApi<TrialReply>('/trial').then(
      (reply) => get().owner === owner && set({ reply: known(reply) }),
      // Не ответил — о пробном периоде молчим; при следующем показе спросим снова.
      () => get().owner === owner && set({ owner: null }),
    );
  },
  start: async () => {
    const reply = known(await callApi<TrialReply>('/trial', { method: 'POST' }));
    if (reply) set({ reply });
  },
}));

/** Пробный период того, кто смотрит; `null` — пока не знаем. */
export function useTrial(): TrialReply | null {
  const status = useAuth((state) => state.status);
  const userId = useAuth((state) => state.user?.id);
  const reply = useTrialStore((state) => state.reply);
  const load = useTrialStore((state) => state.load);
  // Пока вход восстанавливается, не спрашиваем: иначе вошедший на миг увидит предложение гостю.
  const owner =
    status === 'authenticated' ? (userId ?? null) : status === 'unauthenticated' ? 'guest' : null;
  useEffect(() => {
    if (owner) load(owner);
  }, [owner, load]);
  return reply;
}

/** Можно начать: сразу или после входа. */
export const trialOnOffer = (reply: TrialReply | null): boolean =>
  reply?.trial.state === 'available' || reply?.trial.state === 'login_required';
