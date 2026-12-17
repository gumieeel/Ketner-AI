import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import {
  navigation,
  RETURN_POLL,
  type PaymentSubscriptionState,
  type PaymentSubscriptionView,
} from '@/features/billing/payments';
import { BillingPage, BillingReturnPage } from '@/pages/billing-page';
import { resetAuth, resetPreferences } from './test-utils';

/**
 * «Тариф» и возврат с оплаты (docs/PAYMENTS_CORE.md, раздел 9): тариф и откуда он, подписка,
 * оплата и кабинет Dodo только при включённой оплате, ошибки сервера — понятным текстом, возврат —
 * только опрос состояния (параметрам адреса не доверяем).
 */

const sub = (over: Partial<PaymentSubscriptionView> = {}): PaymentSubscriptionView => ({
  tier: 'growth',
  status: 'active',
  mode: 'live',
  currentPeriodEnd: '2027-01-17T10:00:00.000Z',
  graceUntil: null,
  access: true,
  ...over,
});

const state = (over: Partial<PaymentSubscriptionState> = {}): PaymentSubscriptionState => ({
  tier: null,
  source: null,
  subscriptions: [],
  payments: { enabled: false, mode: 'off' },
  ...over,
});

type Reply = { status?: number; body: unknown };

function stubApi(routes: Record<string, Reply | (() => Reply)>) {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = String(url).replace(/^.*\/api/, '');
    calls.push({
      path,
      method: init.method ?? 'GET',
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    const route = routes[`${init.method ?? 'GET'} ${path}`];
    const reply = typeof route === 'function' ? route() : route;
    if (!reply) return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    return Response.json(reply.body, { status: reply.status ?? 200 });
  });
  return calls;
}

const owner = () =>
  useAuth.setState({
    status: 'authenticated',
    token: 'owner-token',
    user: { id: 'u1', email: 'owner@example.com', name: 'Ира' } as never,
  });

const renderPage = (element: React.ReactElement) => render(<MemoryRouter>{element}</MemoryRouter>);

describe('страница «Тариф»', () => {
  beforeEach(() => {
    resetAuth();
    resetPreferences();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('гость — предложение войти, без запросов', () => {
    const calls = stubApi({});
    renderPage(<BillingPage />);
    expect(screen.getByText('Войдите, чтобы увидеть тариф и подписку.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Войти' })).toHaveAttribute(
      'href',
      '/login?redirect=%2Fsettings%2Fbilling',
    );
    expect(calls).toEqual([]);
  });

  it('оплата выключена: тариф от администратора, кнопок оплаты нет, как подключить сейчас', async () => {
    owner();
    stubApi({ 'GET /payments/subscription': { body: state({ tier: 'start', source: 'admin' }) } });
    renderPage(<BillingPage />);
    expect(await screen.findByText('Тариф Start')).toBeInTheDocument();
    expect(
      screen.getByText('Тариф подключён вручную (пилот или особые условия).'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('billing-off')).toBeInTheDocument();
    expect(screen.queryByTestId('billing-choose')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Подключить' })).toBeNull();
  });

  it('оплата включена, подписки нет: выбор тарифа → ссылка Dodo; ошибки сервера — текстом', async () => {
    owner();
    const assign = vi.spyOn(navigation, 'assign').mockImplementation(() => undefined);
    let checkout: Reply = {
      status: 403,
      body: { error: { code: 'sandbox_only', message: 'sandbox' } },
    };
    const calls = stubApi({
      'GET /payments/subscription': {
        body: state({ payments: { enabled: true, mode: 'sandbox' } }),
      },
      'POST /payments/checkout': () => checkout,
    });
    renderPage(<BillingPage />);
    expect(await screen.findByText('Без тарифа')).toBeInTheDocument();
    expect(
      screen.getByText('Оплата в тестовом режиме: настоящие деньги не списываются.'),
    ).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Подключить' });
    expect(buttons).toHaveLength(4);

    fireEvent.click(buttons[1]!);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Оплата пока в тестовом режиме и открыта не всем.',
    );
    expect(assign).not.toHaveBeenCalled();

    // Сервер вернул не https — в адресную строку не идёт.
    checkout = { body: { url: 'javascript:alert(1)' } };
    fireEvent.click(screen.getAllByRole('button', { name: 'Подключить' })[1]!);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Не получилось открыть страницу оплаты. Попробуйте ещё раз.',
      ),
    );
    expect(assign).not.toHaveBeenCalled();

    checkout = { body: { url: 'https://test.checkout.dodopayments.com/session/cks_1' } };
    fireEvent.click(screen.getAllByRole('button', { name: 'Подключить' })[1]!);
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://test.checkout.dodopayments.com/session/cks_1'),
    );
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([
      { tier: 'growth' },
      { tier: 'growth' },
      { tier: 'growth' },
    ]);
  });

  it('подписка в льготном периоде: предупреждение с датой и кабинет Dodo; выбора тарифа нет', async () => {
    owner();
    const assign = vi.spyOn(navigation, 'assign').mockImplementation(() => undefined);
    stubApi({
      'GET /payments/subscription': {
        body: state({
          tier: 'growth',
          source: 'subscription',
          payments: { enabled: true, mode: 'live' },
          subscriptions: [sub({ status: 'on_hold', graceUntil: '2026-12-24T10:00:00.000Z' })],
        }),
      },
      'POST /payments/portal': { body: { url: 'https://test.customer.dodopayments.com/p/1' } },
    });
    renderPage(<BillingPage />);
    expect(await screen.findByText('Тариф Growth')).toBeInTheDocument();
    expect(screen.getByText('Тариф по оплаченной подписке.')).toBeInTheDocument();
    expect(screen.getByTestId('billing-subscription')).toHaveTextContent('Оплата не прошла');
    expect(screen.getByTestId('billing-subscription')).toHaveTextContent(
      'Тариф работает до 24 декабря 2026 г. — обновите карту.',
    );
    expect(screen.queryByTestId('billing-choose')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Карта, чеки и отмена' }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://test.customer.dodopayments.com/p/1'),
    );
  });

  it('тариф от администратора поверх подписки — сказано, что подписка подождёт', async () => {
    owner();
    stubApi({
      'GET /payments/subscription': {
        body: state({
          tier: 'scale',
          source: 'admin',
          payments: { enabled: true, mode: 'live' },
          subscriptions: [sub({ tier: 'business', mode: 'test' })],
        }),
      },
    });
    renderPage(<BillingPage />);
    expect(await screen.findByText('Тариф Scale')).toBeInTheDocument();
    expect(screen.getByText(/Оплаченная подписка Business начнёт действовать/)).toBeInTheDocument();
    expect(screen.getByTestId('billing-subscription')).toHaveTextContent('тестовая');
    expect(screen.getByTestId('billing-subscription')).toHaveTextContent(
      'Следующее списание — 17 января 2027 г.',
    );
  });
});

describe('возврат с оплаты /billing/return', () => {
  beforeEach(() => {
    resetAuth();
    resetPreferences();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('опрашивает состояние, пока подписка не даст тариф', async () => {
    owner();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let paid = false;
    const calls = stubApi({
      'GET /payments/subscription': () => ({
        body: state(paid ? { tier: 'growth', source: 'subscription', subscriptions: [sub()] } : {}),
      }),
    });
    renderPage(<BillingReturnPage />);
    expect(screen.getByRole('heading', { name: 'Оплата обрабатывается' })).toBeInTheDocument();
    await waitFor(() => expect(calls.length).toBe(1));
    paid = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETURN_POLL.intervalMs);
    });
    expect(
      await screen.findByRole('heading', { name: 'Тариф Growth подключён' }),
    ).toBeInTheDocument();
    const count = calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETURN_POLL.intervalMs * 3);
    });
    expect(calls.length).toBe(count);
  });

  it('подтверждение не пришло — честный текст после всех попыток, опрос остановлен', async () => {
    owner();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = stubApi({ 'GET /payments/subscription': { body: state() } });
    renderPage(<BillingReturnPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETURN_POLL.intervalMs * (RETURN_POLL.attempts + 2));
    });
    expect(await screen.findByText(/Подтверждение ещё не пришло/)).toBeInTheDocument();
    expect(calls.length).toBe(RETURN_POLL.attempts);
  });
});
