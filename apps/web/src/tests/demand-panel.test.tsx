import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemandPanel } from '@/pages/admin/demand-panel';
import { resetPreferences } from './test-utils';

describe('админка: раздел «Спрос»', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('счётчики по возможностям и последние отметки с почтой и отраслью', async () => {
    resetPreferences();
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            demand: [
              { capability: 'crm', total: 3, last30Days: 2, last7Days: 1 },
              { capability: 'auto_posting', total: 1, last30Days: 1, last7Days: 1 },
            ],
            recent: [
              {
                capability: 'auto_posting',
                email: 'owner@example.com',
                industry: 'beauty',
                createdAt: '2026-11-28T10:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<DemandPanel getHeaders={() => ({ Authorization: 'Bearer t' })} />);
    const crm = (await screen.findByRole('rowheader', { name: 'CRM (amoCRM, Битрикс24)' })).closest(
      'tr',
    )!;
    expect(
      within(crm)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(['3', '2', '1']);
    expect(screen.getByText('owner@example.com')).toBeVisible();
    expect(screen.getByText('Салон красоты')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/waitlist', expect.anything());
  });

  it('ошибка загрузки — короткая строка, без таблиц', async () => {
    resetPreferences();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 403 })),
    );
    render(<DemandPanel getHeaders={() => ({})} />);
    expect(await screen.findByText('Спрос сейчас не загрузился.')).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
