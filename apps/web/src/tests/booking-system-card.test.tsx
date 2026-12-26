import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookingSystemStatus } from '@/features/booking-system/api';
import { BookingSystemCard } from '@/pages/solutions/booking-system-card';
import { resetPreferences } from './test-utils';

const KEY = 'ag_bk_pub_test_key_1';
const OFF: BookingSystemStatus = {
  available: true,
  connected: false,
  system: null,
  status: null,
  formId: null,
  lastErrorCode: null,
};
const ON: BookingSystemStatus = {
  ...OFF,
  connected: true,
  system: 'altegio',
  status: 'connected',
  formId: 123,
};

function stub(state: { view: BookingSystemStatus | null; refuse?: string; found?: object }) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: String(input), body });
    if (method === 'POST' && state.refuse) {
      return json(422, { error: { code: 'booking_key_rejected', message: state.refuse } });
    }
    if (method === 'POST') return json(201, { ...ON, ...state.found });
    if (method === 'DELETE') return json(200, OFF);
    return state.view
      ? json(200, state.view)
      : json(503, { error: { code: 'feature_unavailable', message: 'Закрыто.' } });
  });
  return calls;
}
const show = () =>
  render(
    <MemoryRouter>
      <BookingSystemCard agentId="b1" />
    </MemoryRouter>,
  );
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

describe('Altegio в «Записи клиентов»', () => {
  beforeEach(resetPreferences);
  afterEach(() => vi.unstubAllGlobals());

  it('подключение: отказ словами, ввод остаётся; удача — что нашли, ключа на странице нет', async () => {
    const state = { view: OFF, refuse: 'Altegio не принял ключ.' as string | undefined };
    const calls = stub({
      ...state,
      get refuse() {
        return state.refuse;
      },
      found: { services: 14, staff: 3, phoneConfirmation: true },
    } as Parameters<typeof stub>[0]);
    show();
    await click('Подключить Altegio');
    const key = screen.getByRole('textbox', { name: 'Ключ формы' });
    fireEvent.change(key, { target: { value: ` ${KEY} ` } });
    expect(screen.getByRole('button', { name: 'Подключить Altegio' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Ссылка на форму' }), {
      target: { value: 'n123.alteg.io' },
    });
    await click('Подключить Altegio');
    expect(await screen.findByRole('alert')).toHaveTextContent('не принял ключ');
    expect(key).toHaveValue(` ${KEY} `);

    state.refuse = undefined;
    await click('Подключить Altegio');
    expect(await screen.findByText('Услуг: 14, сотрудников: 3.')).toBeInTheDocument();
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      path: expect.stringContaining('/solutions/b1/booking-system'),
      body: { key: KEY, form: 'n123.alteg.io' },
    });
    expect(screen.getByText('Форма n123.alteg.io')).toBeInTheDocument();
    expect(screen.getByText(/кодом из SMS/)).toBeInTheDocument();
    // Агент туда ещё не записывает — это сказано прямо.
    expect(screen.getByText(/Агент записывает клиентов в Altegio/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await click('Заменить ключ или форму');
    expect(screen.getByRole('textbox', { name: 'Ключ формы' })).toHaveValue('');
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('отключение — после подтверждения', async () => {
    const calls = stub({ view: ON });
    show();
    await click('Отключить Altegio');
    expect(calls.every(({ method }) => method === 'GET')).toBe(true);
    expect(screen.getByText(/не сможет их переносить/)).toBeInTheDocument();
    await click('Отключить Altegio');
    expect(await screen.findByRole('button', { name: 'Подключить Altegio' })).toBeInTheDocument();
    expect(calls.at(-1)?.method).toBe('DELETE');
  });

  it('ключ больше не принимают; доступ закрыли — остаётся отключить', async () => {
    stub({ view: { ...ON, status: 'reconnect_required', lastErrorCode: 'unauthorized' } });
    const page = show();
    expect(await screen.findByText(/больше не принимает ключ/)).toBeInTheDocument();
    page.unmount();
    stub({ view: { ...ON, available: false } });
    show();
    expect(await screen.findByText(/недоступна вашему аккаунту/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Заменить ключ или форму' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Отключить Altegio' })).toBeInTheDocument();
  });

  it('раздел закрыт или нет тарифа — карточки нет', async () => {
    for (const view of [null, { ...OFF, available: false }]) {
      const calls = stub({ view });
      const { container, unmount } = show();
      await waitFor(() => expect(calls.length).toBe(1));
      await waitFor(() => expect(container.innerHTML).toBe(''));
      unmount();
    }
  });
});
