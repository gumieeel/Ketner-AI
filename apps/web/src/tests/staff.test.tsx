import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { StaffBoard, StaffTask } from '@/features/staff/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';
const LINK = 'https://t.me/ketner_test_bot?start=staff_abc';

const task = (id: string, change: Partial<StaffTask> = {}): StaffTask => ({
  id,
  staffId: 'sf1',
  staff: 'Асель',
  text: `Дело ${id}`,
  dueAt: null,
  status: 'open',
  late: false,
  trouble: false,
  delivered: true,
  finishedAt: null,
  ...change,
});

function stubServer(options: { closed?: boolean; board?: StaffBoard } = {}) {
  const calls: Array<{ key: string; body: Record<string, unknown> | null }> = [];
  const board = options.board ?? {
    members: [
      { id: 'sf1', name: 'Асель', joined: true },
      { id: 'sf2', name: HOSTILE, joined: false },
    ],
    open: [
      task('st1', { late: true, dueAt: '2027-01-12T10:00:00.000Z' }),
      task('st2', { text: HOSTILE, trouble: true, delivered: false }),
    ],
    done: [task('st3', { status: 'done', finishedAt: '2027-01-12T09:00:00.000Z' })],
    evening: true,
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    const key = `${(init.method ?? 'GET').toUpperCase()} ${pathname.replace(/^\/api/, '')}`;
    calls.push({ key, body: init.body ? JSON.parse(String(init.body)) : null });
    if (options.closed) {
      return json(503, { error: { code: 'feature_unavailable', message: 'Закрыто.' } });
    }
    if (key === 'GET /staff') return json(200, board);
    if (key === 'POST /staff') return json(201, { member: board.members[1], link: LINK });
    if (key === 'POST /staff/sf2/invite') {
      return json(200, { member: board.members[1], link: LINK });
    }
    if (key === 'POST /staff/sf1/remove') {
      board.members.shift();
      return json(200, { removed: true });
    }
    if (key === 'POST /staff/tasks') return json(201, { task: task('st4') });
    if (key === 'PATCH /staff/settings') {
      board.evening = false;
      return json(200, { evening: false });
    }
    if (key === 'PATCH /staff/tasks/st1') {
      board.open.shift();
      return json(200, { task: task('st1', { status: 'done' }) });
    }
    return json(404, { error: { code: 'not_found', message: key } });
  });
  return (key: string) => calls.filter((call) => call.key === key).map(({ body }) => body);
}

beforeEach(() => {
  resetPreferences();
  setSiteFeatures({ discovery: true });
  useAuth.setState({
    status: 'authenticated',
    token: 'mock-token',
    user: { id: 'u1', email: 'owner@example.com', name: 'Owner', plan: 'credits' } as never,
  });
});
afterEach(() => {
  setSiteFeatures(null);
  resetAuth();
  vi.unstubAllGlobals();
});

describe('Сотрудники', () => {
  it('аккаунту не открыты — честная строка', async () => {
    stubServer({ closed: true });
    renderRoute('/staff');
    expect(await screen.findByText('«Сотрудники» пока недоступны.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Поручить' })).toBeNull();
  });

  it('список: просрочено, не успевает, не передано; чужой текст — текстом', async () => {
    const bodies = stubServer();
    renderRoute('/staff');
    const list = await screen.findByRole('list', { name: 'Не сделано' });
    const [late, trouble] = within(list).getAllByRole('listitem');
    expect(late).toHaveTextContent('Срок прошёл');
    expect(trouble).toHaveTextContent('Не успевает');
    expect(trouble).toHaveTextContent('не передано');
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(screen.getByRole('list', { name: 'Сделано за неделю' })).toHaveTextContent('Дело st3');
    fireEvent.click(within(late!).getByRole('button', { name: 'Сделано' }));
    await waitFor(() => expect(screen.queryByText('Дело st1')).toBeNull());
    expect(bodies('PATCH /staff/tasks/st1')).toEqual([{ status: 'done' }]);
    const evening = screen.getByRole('checkbox', { name: /итог дня/ });
    expect(evening).toBeChecked();
    fireEvent.click(evening);
    await waitFor(() => expect(evening).not.toBeChecked());
    expect(bodies('PATCH /staff/settings')).toEqual([{ evening: false }]);
  });

  it('поручение: прошедший срок не уходит, срок — по часам владельца', async () => {
    const bodies = stubServer();
    renderRoute('/staff');
    fireEvent.click(await screen.findByRole('button', { name: 'Поручить' }));
    const dialog = await screen.findByRole('dialog');
    const send = () => within(dialog).getByRole('button', { name: 'Поручить' });
    const type = (label: string | RegExp, value: string) =>
      fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
    expect(send()).toBeDisabled();
    type('Что сделать', ' Отчёт ');
    type(/До какого времени/, '2020-01-01T10:00');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('уже прошёл');
    expect(send()).toBeDisabled();
    type(/До какого времени/, '2099-01-01T10:00');
    fireEvent.click(send());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodies('POST /staff/tasks')).toEqual([
      {
        staffId: 'sf1',
        text: 'Отчёт',
        dueAt: new Date('2099-01-01T10:00').toISOString(),
        key: expect.any(String),
      },
    ]);
  });

  it('сотрудник: ссылка один раз, убрать — со второго нажатия', async () => {
    const bodies = stubServer();
    renderRoute('/staff');
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить сотрудника' }));
    fireEvent.change(screen.getByLabelText('Имя'), { target: { value: ' Дина ' } });
    const adding = within(screen.getByRole('dialog'));
    fireEvent.click(adding.getByRole('button', { name: 'Добавить сотрудника' }));
    expect(await screen.findByLabelText('Ссылка для сотрудника')).toHaveValue(LINK);
    expect(bodies('POST /staff')).toEqual([{ name: 'Дина' }]);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /Ещё не в боте/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Получить ссылку' }));
    expect(await screen.findByLabelText('Ссылка для сотрудника')).toHaveValue(LINK);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /Асель\s*В боте/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Убрать сотрудника' }));
    expect(bodies('POST /staff/sf1/remove')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Точно убрать?' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodies('POST /staff/sf1/remove')).toHaveLength(1);
  });
});
