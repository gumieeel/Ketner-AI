import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FunnelPanel } from '@/pages/admin/funnel-panel';
import { resetPreferences } from './test-utils';

// «Путь нового пользователя» в /admin (очередь D3): анонимная воронка.

const funnel = (period: string) => ({
  period,
  since: '2026-11-16T12:00:00.000Z',
  steps: [
    { step: 'signedUp', count: 10, medianMinutes: null },
    { step: 'createdAgent', count: 8, medianMinutes: 3 },
    { step: 'ranCheck', count: 6, medianMinutes: 7 },
    { step: 'launched', count: 5, medianMinutes: null },
    { step: 'firstConversation', count: 5, medianMinutes: 12 },
    { step: 'firstLead', count: 2, medianMinutes: null },
  ],
  origin: { starter: 5, analysis: 2, other: 1 },
  withinTarget: 4,
  targetMinutes: 15,
  minGroup: 5,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('FunnelPanel', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    resetPreferences();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('шаги с числом, долей и медианой; цель 15 минут; смена периода перезапрашивает', async () => {
    fetchMock.mockImplementation(async (input: string) =>
      json(200, funnel(new URL(input, 'http://x').searchParams.get('period') ?? '30d')),
    );
    render(<FunnelPanel getHeaders={() => ({})} />);
    expect(await screen.findByText('Работающий агент быстрее 15 минут: 4 из 10.')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/funnel?period=30d', expect.anything());

    const row = (name: string) => within(screen.getByRole('rowheader', { name }).closest('tr')!);
    expect(row('Создали агента').getByText('8')).toBeTruthy();
    expect(row('Создали агента').getByText('80%')).toBeTruthy();
    expect(row('Создали агента').getByText('3 мин')).toBeTruthy();
    expect(row('Первый разговор с агентом').getByText('12 мин')).toBeTruthy();
    // Медиана скрыта (меньше пяти) — прочерк.
    expect(row('Первая заявка').getByText('—')).toBeTruthy();
    expect(
      screen.getByText(
        'Первые агенты: из заготовки сферы — 5, по анализу — 2, с нуля или иначе — 1.',
      ),
    ).toBeTruthy();

    await userEvent.click(screen.getByRole('radio', { name: '7 дней' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/admin/funnel?period=7d', expect.anything()),
    );
    expect(screen.getByRole('radio', { name: '7 дней' }).getAttribute('aria-checked')).toBe('true');
  });

  it('ошибка или чужой ответ — «не загрузилась», страница цела', async () => {
    fetchMock.mockResolvedValueOnce(json(503, { error: 'funnel_unavailable' }));
    const { unmount } = render(<FunnelPanel getHeaders={() => ({})} />);
    expect(await screen.findByText('Воронка сейчас не загрузилась.')).toBeTruthy();
    unmount();

    fetchMock.mockResolvedValueOnce(json(200, { steps: [{ step: 'hack', count: 1 }] }));
    render(<FunnelPanel getHeaders={() => ({})} />);
    expect(await screen.findByText('Воронка сейчас не загрузилась.')).toBeTruthy();
  });
});
