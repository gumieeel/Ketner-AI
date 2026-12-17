import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivationPanel } from '@/pages/admin/activation-panel';
import { resetPreferences } from './test-utils';

// «Письма активации» в /admin (очередь J): выключатель, по умолчанию выключен.

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('ActivationPanel', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    resetPreferences();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('выключены → включить: PUT enabled=true, показывает «Включены с …»', async () => {
    fetchMock.mockImplementation(async (_input: string, init: RequestInit = {}) =>
      init.method === 'PUT'
        ? json(200, { enabled: true, enabledAt: '2026-12-17T10:00:00.000Z' })
        : json(200, { enabled: false, enabledAt: null }),
    );
    render(<ActivationPanel getHeaders={() => ({ 'x-admin-key': 'k' })} />);
    const toggle = await screen.findByTestId('activation-emails-switch');
    expect(toggle).not.toBeChecked();
    expect(screen.getByText('Выключены: писем нет.')).toBeVisible();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(screen.getByText(/^Включены с /)).toBeVisible();
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!;
    expect(put[0]).toBe('/api/admin/activation-emails');
    expect(JSON.parse(String(put[1].body))).toEqual({ enabled: true });
  });

  it('сервер не ответил — сообщение вместо переключателя', async () => {
    fetchMock.mockResolvedValue(json(503, { error: { code: 'x' } }));
    render(<ActivationPanel getHeaders={() => ({})} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Не получилось загрузить или сохранить.',
    );
    expect(screen.queryByTestId('activation-emails-switch')).not.toBeInTheDocument();
  });
});
