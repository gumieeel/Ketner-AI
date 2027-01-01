import { create } from 'zustand';
import { storage } from '@/lib/storage';

/**
 * Быстрый обзор кабинета: открыт ли он и видел ли его уже этот человек. «Видел» хранится в браузере,
 * отдельно для каждого аккаунта: на общем компьютере второму сотруднику обзор тоже предложат.
 */
const seenKey = (userId: string) => `tour.${userId}`;

interface TourState {
  open: boolean;
  /** Кому обзор больше не предлагаем в этой вкладке. */
  seen: Record<string, boolean>;
  start: () => void;
  /** Закрыть: прошёл до конца, вышел раньше или отказался — второй раз сами не предлагаем. */
  finish: (userId: string) => void;
}

export const useTour = create<TourState>((set) => ({
  open: false,
  seen: {},
  start: () => set({ open: true }),
  finish: (userId) => {
    storage.set(seenKey(userId), 'seen');
    set((state) => ({ open: false, seen: { ...state.seen, [userId]: true } }));
  },
}));

export const tourSeen = (seen: Record<string, boolean>, userId: string): boolean =>
  seen[userId] === true || storage.get(seenKey(userId)) !== null;
