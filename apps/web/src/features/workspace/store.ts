import { create } from 'zustand';
import { fetchInbox, type InboxView } from '@/features/builder/api';
import { dealsApi } from '@/features/deals/api';
import { scenariosApi } from '@/features/scenarios/api';

/** Чаще этого число у «Входящих» при переходах не перечитываем. */
const WAITING_TTL_MS = 15_000;

interface WorkspaceState {
  /** «Продажи», «Деньги», «Остатки», «Сотрудники», «Документы» открыты аккаунту. */
  skills: boolean;
  /** «Сценарии» открыты аккаунту. */
  scenarios: boolean;
  /** Сколько карточек ждёт владельца; `null` — ещё не знаем. */
  waiting: number | null;
  /** Чьи разделы загружены: после входа под другим аккаунтом спрашиваем заново. */
  owner: string | null;
  askedAt: number;
  loadSections: (userId: string) => void;
  loadWaiting: () => void;
}

/** Сколько ждёт владельца по всем агентам. */
export function waitingCount(view: InboxView): number {
  return Object.values(view.counts ?? {}).reduce((sum, count) => sum + (count || 0), 0);
}

/**
 * Что показывать в меню кабинета. Раздел, который аккаунту не открыт (или сервер не ответил), в меню
 * не появляется: пустых обещаний нет, а меню от сбоя раздела не зависит.
 */
export const useWorkspace = create<WorkspaceState>((set, get) => ({
  skills: false,
  scenarios: false,
  waiting: null,
  owner: null,
  askedAt: 0,
  loadSections: (userId) => {
    if (get().owner === userId) return;
    set({ owner: userId, skills: false, scenarios: false, waiting: null, askedAt: 0 });
    const mine = () => get().owner === userId;
    dealsApi.board().then(
      (board) => mine() && set({ skills: Array.isArray(board?.deals) }),
      () => undefined,
    );
    scenariosApi.list().then(
      (page) => mine() && set({ scenarios: Array.isArray(page?.scenarios) }),
      () => undefined,
    );
  },
  loadWaiting: () => {
    const now = Date.now();
    if (now - get().askedAt < WAITING_TTL_MS) return;
    set({ askedAt: now });
    fetchInbox().then(
      (view) => set({ waiting: waitingCount(view) }),
      () => undefined,
    );
  },
}));
