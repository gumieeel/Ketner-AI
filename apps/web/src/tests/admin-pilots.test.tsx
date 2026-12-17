import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PilotsPanel } from '@/pages/admin/pilots-panel';
import { AdminTierCard, type AdminTierInfo } from '@/pages/admin/tier-card';
import { resetPreferences } from './test-utils';

const info: AdminTierInfo = {
  tier: 'growth',
  used: 0,
  included: 5_000,
  limit: 5_500,
  state: 'ok',
  action: 'answer',
  enforced: true,
  wouldLimit: 0,
  setBy: 'admin_key',
  setAt: '2026-12-01T10:00:00.000Z',
  note: null,
  endsAt: null,
  expired: false,
};

describe('пилоты в /admin (очередь L)', () => {
  beforeEach(() => resetPreferences());
  afterEach(() => vi.unstubAllGlobals());

  it('тариф с датой окончания: дата уходит на сервер; без тарифа поле недоступно', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit = {}) => {
      bodies.push(init.body ? JSON.parse(String(init.body)) : null);
      return Response.json({ tier: info });
    });
    const onChanged = vi.fn(async () => {});
    render(<AdminTierCard userId="u1" info={info} headers={() => ({})} onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Пилот до (необязательно)'), {
      target: { value: '2026-12-31' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить тариф' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(bodies).toEqual([{ tier: 'growth', endsAt: '2026-12-31' }]);

    fireEvent.change(screen.getByLabelText('Назначить тариф'), { target: { value: '' } });
    expect(screen.getByLabelText('Пилот до (необязательно)')).toBeDisabled();
  });

  it('карточка: идёт пилот — «по дату включительно», закончился — видно, что тарифа нет', () => {
    const { rerender } = render(
      <AdminTierCard
        userId="u1"
        info={{ ...info, endsAt: '2026-12-20' }}
        headers={() => ({})}
        onChanged={async () => {}}
      />,
    );
    expect(screen.getByText('Пилот: тариф действует по 20.12.2026 включительно.')).toBeVisible();
    rerender(
      <AdminTierCard
        userId="u1"
        info={{ ...info, tier: null, state: 'no_tier', endsAt: '2026-12-20', expired: true }}
        headers={() => ({})}
        onChanged={async () => {}}
      />,
    );
    expect(screen.getByText(/Пилот закончился 20\.12\.2026: аккаунт без тарифа/)).toBeVisible();
  });

  it('«Пилоты»: ближайшие первыми, «осталось N дн.» и «закончился», «Открыть» — карточка', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      expect(url).toBe('/api/admin/pilots');
      return Response.json({
        pilots: [
          {
            userId: 'u2',
            email: 'old@example.com',
            name: null,
            tier: 'start',
            endsAt: '2026-12-10',
            expired: true,
            daysLeft: 0,
            note: null,
          },
          {
            userId: 'u1',
            email: 'salon@example.com',
            name: 'Салон <b>Роза</b>',
            tier: 'growth',
            endsAt: '2026-12-20',
            expired: false,
            daysLeft: 3,
            note: 'пилот до Нового года',
          },
        ],
      });
    });
    const onOpen = vi.fn();
    render(<PilotsPanel getHeaders={() => ({})} onOpen={onOpen} />);
    const salon = await screen.findByTestId('pilot-u1');
    // Имя из профиля — текстом, не разметкой.
    expect(within(salon).getByText('Салон <b>Роза</b>')).toBeVisible();
    expect(
      within(salon).getByText('salon@example.com · Growth · до 20.12.2026 · пилот до Нового года'),
    ).toBeVisible();
    expect(within(salon).getByText('осталось 3 дн.')).toBeVisible();
    expect(within(screen.getByTestId('pilot-u2')).getByText('закончился')).toBeVisible();
    fireEvent.click(within(salon).getByRole('button', { name: 'Открыть' }));
    expect(onOpen).toHaveBeenCalledWith('u1');
  });

  it('пилотов нет — подсказка, где ставится дата; ошибка — «не загрузился»', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ pilots: [] }));
    const { unmount } = render(<PilotsPanel getHeaders={() => ({})} onOpen={() => {}} />);
    expect(await screen.findByText(/Пилотов нет/)).toBeVisible();
    unmount();
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }));
    render(<PilotsPanel getHeaders={() => ({})} onOpen={() => {}} />);
    expect(await screen.findByText('Список пилотов не загрузился.')).toBeVisible();
  });
});
