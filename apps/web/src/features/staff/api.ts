import { callApi } from '@/features/builder/api';

/** Клиент «Сотрудников» (`/api/staff`, docs/SKILLS_V4.md, раздел 5): только пока они открыты. */

export interface StaffMember {
  id: string;
  name: string;
  /** Открыл ссылку и получает поручения в Telegram. */
  joined: boolean;
}

export interface StaffTask {
  id: string;
  staffId: string;
  staff: string;
  text: string;
  dueAt: string | null;
  status: 'open' | 'done' | 'cancelled';
  late: boolean;
  /** Нажал «Не успеваю». */
  trouble: boolean;
  /** Сообщение дошло до сотрудника. */
  delivered: boolean;
  finishedAt: string | null;
}

export interface StaffBoard {
  members: StaffMember[];
  open: StaffTask[];
  /** Сделанные за неделю. */
  done: StaffTask[];
  /** Присылать ли в бот итог дня. */
  evening: boolean;
}

const send = (method: string, body: unknown = {}): RequestInit => ({
  method,
  body: JSON.stringify(body),
});
const at = (id: string) => `/staff/${encodeURIComponent(id)}`;

export const staffApi = {
  board: () => callApi<StaffBoard>('/staff'),
  /** `link` приходит один раз: сервер её не хранит. */
  add: (name: string) =>
    callApi<{ member: StaffMember; link: string }>('/staff', send('POST', { name })),
  invite: (id: string) =>
    callApi<{ member: StaffMember; link: string }>(`${at(id)}/invite`, send('POST')),
  rename: (id: string, name: string) =>
    callApi<{ member: StaffMember }>(at(id), send('PATCH', { name })),
  remove: (id: string) => callApi<{ removed: true }>(`${at(id)}/remove`, send('POST')),
  /** `key` — одно нажатие, одно поручение. */
  give: (input: { staffId: string; text: string; dueAt: string | null; key: string }) =>
    callApi<{ task: StaffTask }>('/staff/tasks', send('POST', input)),
  setEvening: (evening: boolean) =>
    callApi<{ evening: boolean }>('/staff/settings', send('PATCH', { evening })),
  close: (id: string, status: 'done' | 'cancelled') =>
    callApi<{ task: StaffTask }>(
      `/staff/tasks/${encodeURIComponent(id)}`,
      send('PATCH', { status }),
    ),
};
