import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthPanel, type OpsHealth } from '@/pages/admin/health-panel';
import { resetPreferences } from './test-utils';

// «Состояние» на странице администратора (docs/OPS_ALERTS.md, A2).

function health(overrides: Partial<OpsHealth> = {}): OpsHealth {
  return {
    alertsEnabled: true,
    signals: [
      {
        kind: 'migrations',
        state: 'ok',
        summary: 'миграции: ok',
        at: '2026-12-16T10:00:00Z',
        lastAlertAt: null,
      },
      {
        kind: 'n8n',
        state: 'alert',
        summary: 'n8n не отвечает (проверок подряд: 2)',
        at: '2026-12-16T10:05:00Z',
        lastAlertAt: '2026-12-16T10:05:00Z',
      },
      { kind: 'openrouter', state: 'unknown', summary: '', at: null, lastAlertAt: null },
    ],
    ...overrides,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('HealthPanel', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    resetPreferences();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('сигналы: состояние, описание, время оповещения; «Проверить сейчас» обновляет', async () => {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input === '/api/admin/health/check' && init?.method === 'POST') {
        return json(
          200,
          health({
            signals: [
              {
                kind: 'n8n',
                state: 'ok',
                summary: 'n8n доступен',
                at: '2026-12-16T10:10:00Z',
                lastAlertAt: '2026-12-16T10:05:00Z',
              },
            ],
          }),
        );
      }
      return json(200, health());
    });
    render(<HealthPanel getHeaders={() => ({ 'x-admin-key': 'k' })} />);
    const panel = await screen.findByTestId('admin-health');
    expect(within(panel).getByText('Сигналов о поломках: 1.')).toBeVisible();
    const n8n = within(panel).getByTestId('health-n8n');
    expect(within(n8n).getByText('поломка')).toBeVisible();
    expect(within(n8n).getByText('n8n не отвечает (проверок подряд: 2)')).toBeVisible();
    expect(within(n8n).getByText(/оповещение:/)).toBeVisible();
    const unknown = within(panel).getByTestId('health-openrouter');
    expect(within(unknown).getByText('нет данных')).toBeVisible();
    expect(within(unknown).getByText('Замера ещё не было.')).toBeVisible();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/admin/health');
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).headers).toEqual({ 'x-admin-key': 'k' });

    await userEvent.click(within(panel).getByRole('button', { name: 'Проверить сейчас' }));
    expect(
      await within(panel).findByText('Проверено: n8n, журнал доставок, остаток OpenRouter.'),
    ).toBeVisible();
    expect(within(panel).getByText('Сигналов о поломках нет.')).toBeVisible();
    expect(within(panel).queryByTestId('health-migrations')).toBeNull();
  });

  it('расход за сутки по источникам; у старого сервера раздела нет', async () => {
    fetchMock.mockResolvedValueOnce(
      json(
        200,
        health({
          spend: [
            { source: 'agents', usd: 1.254, requests: 40 },
            { source: 'demo', usd: 0, requests: 12 },
            { source: 'mail', usd: 0.0021, requests: 3 },
          ],
        }),
      ),
    );
    const { unmount } = render(<HealthPanel getHeaders={() => ({})} />);
    const spend = await screen.findByTestId('health-spend');
    expect(
      within(spend)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual([
      'Агенты клиентов$1.25 · вызовов 40',
      'Демо-агенты$0.00 · вызовов 12',
      'Почта$0.0021 · вызовов 3',
    ]);
    unmount();

    fetchMock.mockResolvedValueOnce(json(200, health()));
    render(<HealthPanel getHeaders={() => ({})} />);
    await screen.findByTestId('admin-health');
    expect(screen.queryByTestId('health-spend')).toBeNull();
  });

  it('пробное оповещение: успех; отказ сервера — его текст', async () => {
    let alerts = 0;
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input === '/api/admin/health/test-alert' && init?.method === 'POST') {
        alerts += 1;
        return alerts === 1
          ? json(200, { sent: true })
          : json(429, {
              error: {
                code: 'too_soon',
                message: 'Пробное оповещение уже отправлено меньше минуты назад.',
              },
            });
      }
      return json(200, health());
    });
    render(<HealthPanel getHeaders={() => ({})} />);
    const button = await screen.findByRole('button', { name: 'Пробное оповещение' });
    await userEvent.click(button);
    expect(
      await screen.findByText('Пробное оповещение отправлено — проверьте Telegram.'),
    ).toBeVisible();
    await userEvent.click(button);
    expect(
      await screen.findByText('Пробное оповещение уже отправлено меньше минуты назад.'),
    ).toBeVisible();
    expect(screen.getByRole('alert')).toBeVisible();
  });

  it('оповещения выключены: предупреждение, пробное оповещение недоступно; ошибка загрузки — строка', async () => {
    fetchMock.mockImplementation(async () => json(200, health({ alertsEnabled: false })));
    const { unmount } = render(<HealthPanel getHeaders={() => ({})} />);
    expect(await screen.findByText(/Оповещения выключены/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Пробное оповещение' })).toBeDisabled();
    unmount();

    fetchMock.mockImplementation(async () => json(403, { error: { code: 'admin_access_denied' } }));
    const denied = render(<HealthPanel getHeaders={() => ({})} />);
    await waitFor(() => expect(screen.getByText('Состояние сервиса недоступно.')).toBeVisible());
    denied.unmount();

    // Ответ не того вида (старый сервер): строка «недоступно», страница не падает.
    fetchMock.mockImplementation(async () => json(200, {}));
    render(<HealthPanel getHeaders={() => ({})} />);
    await waitFor(() => expect(screen.getByText('Состояние сервиса недоступно.')).toBeVisible());
  });
});
