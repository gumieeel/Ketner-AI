import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import { installFakeApi } from './fake-api';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const USER = {
  id: 'user-1',
  email: 'anna@example.com',
  name: 'Анна',
  plan: 'free',
  createdAt: '2026-10-01T10:00:00.000Z',
};

/** Вход и тот же пользователь в ответе /api/auth/me (настройки обновляют профиль при открытии). */
function signIn(user: Record<string, unknown>) {
  const base = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init: RequestInit = {}) =>
    String(input) === '/api/auth/me' ? Promise.resolve(Response.json({ user })) : base(input, init),
  );
  useAuth.setState({
    user: user as never,
    token: 'session-token',
    status: 'authenticated',
    error: null,
  });
}

describe('настройки → «Письма»: сводка заявок за неделю', () => {
  beforeEach(() => {
    resetAuth();
    resetPreferences();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('включена по умолчанию; снятая галочка сохраняется на сервере', async () => {
    installFakeApi();
    signIn(USER);
    renderRoute('/settings');
    const section = (await screen.findByRole('heading', { name: 'Письма' })).closest('section')!;
    expect(
      within(section).getByText('Что Ketner присылает на anna@example.com.'),
    ).toBeInTheDocument();
    const toggle = await within(section).findByRole('checkbox', {
      name: /Сводка заявок за неделю/,
    });
    expect(toggle).toBeChecked();
    expect(
      within(section).getByText(/сколько раз агенты ответили клиентам.*письма нет\./),
    ).toBeInTheDocument();

    const put = vi.fn();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (init.method === 'PUT') put(String(input), JSON.parse(String(init.body)));
      return base(input, init);
    });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(put).toHaveBeenCalledWith('/api/billing/notifications', { weeklyLeads: false });
    expect(screen.getByRole('link', { name: 'Письма' })).toHaveAttribute('href', '#emails');
  });

  it('письма о запуске агента: включены по умолчанию, выключаются отдельно от сводки', async () => {
    installFakeApi();
    signIn(USER);
    renderRoute('/settings');
    const section = (await screen.findByRole('heading', { name: 'Письма' })).closest('section')!;
    const toggle = await within(section).findByRole('checkbox', {
      name: /Письма о запуске агента/,
    });
    expect(toggle).toBeChecked();
    expect(within(section).getByText(/не больше трёх писем/)).toBeInTheDocument();
    const put = vi.fn();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (init.method === 'PUT') put(String(input), JSON.parse(String(init.body)));
      return base(input, init);
    });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(put).toHaveBeenCalledWith('/api/billing/notifications', { activation: false });
    expect(
      within(section).getByRole('checkbox', { name: /Сводка заявок за неделю/ }),
    ).toBeChecked();
  });

  it('аккаунт Telegram без почты: раздела нет', async () => {
    installFakeApi();
    signIn({ ...USER, email: 'tg-77@telegram.invalid', telegramChatId: 77 });
    renderRoute('/settings');
    await screen.findByRole('heading', { name: 'Внешний вид' });
    expect(screen.queryByRole('heading', { name: 'Письма' })).not.toBeInTheDocument();
  });

  it('сервер не ответил — пояснение вместо галочки', async () => {
    installFakeApi();
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init: RequestInit = {}) =>
      String(input) === '/api/billing/notifications'
        ? Promise.resolve(Response.json({ error: { code: 'x' } }, { status: 500 }))
        : base(input, init),
    );
    signIn(USER);
    renderRoute('/settings');
    const section = (await screen.findByRole('heading', { name: 'Письма' })).closest('section')!;
    expect(await within(section).findByRole('alert')).toHaveTextContent(
      'Не получилось загрузить или сохранить. Попробуйте позже.',
    );
    expect(within(section).queryByRole('checkbox')).not.toBeInTheDocument();
  });
});
