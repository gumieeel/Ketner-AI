import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import planFacts from '@/features/billing/plan-facts.json';
import type { Trial } from '@/features/billing/trial';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

/**
 * Пробный период: предложение, начало одной кнопкой, сколько осталось, чем закончился и сколько стоит
 * дальше. Гостю — вход; на тарифе, без права на него и при сбое — ничего.
 */

const trial = (over: Partial<Trial>): Trial => ({
  state: 'available',
  days: 7,
  startedAt: null,
  endsAt: null,
  daysLeft: 0,
  ...over,
});
/** Через пять суток без минуты: «осталось 5 дней». */
const soon = () => new Date(Date.now() + 5 * 86_400_000 - 60_000).toISOString();
const running = () => trial({ state: 'active', endsAt: soon(), daysLeft: 5 });

function server(first: Trial | null, options: { sections?: boolean; fail?: boolean } = {}) {
  let current = first;
  const calls: string[] = [];
  const sections = options.sections ?? false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    const method = init.method ?? 'GET';
    if (pathname === '/api/trial') {
      calls.push(method);
      if (!current) return Response.json({ error: { code: 'not_found' } }, { status: 404 });
      if (method === 'POST') {
        if (options.fail)
          return Response.json(
            { error: { code: 'too_many_requests', message: 'Попробуйте завтра.' } },
            { status: 429 },
          );
        current = running();
      }
      return Response.json({ trial: current, sections });
    }
    if (pathname === '/api/payments/subscription')
      return Response.json({
        tier: current?.state === 'active' ? 'start' : null,
        source: current?.state === 'active' ? 'trial' : null,
        subscriptions: [],
        payments: { enabled: false, mode: 'off' },
      });
    if (pathname === '/api/auth/me') return Response.json({ user: OWNER });
    if (pathname === '/api/payments/config') return Response.json({ enabled: false, mode: 'off' });
    if (pathname === '/api/skills/plan')
      return Response.json(
        current?.state === 'active'
          ? { full: true }
          : { full: false, deals: { used: 0, limit: 20 }, ledger: { used: 3, limit: 50 } },
      );
    if (pathname === '/api/stock') return Response.json({ items: [], limit: 300 });
    return Response.json({ error: { code: 'not_found' } }, { status: 404 });
  });
  return calls;
}

const OWNER = { id: 'u1', email: 'owner@example.com', name: 'Ира', plan: 'free' };
const signIn = () =>
  useAuth.setState({ status: 'authenticated', token: 'owner-token', user: OWNER as never });

describe('пробный период', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
  });
  afterEach(() => {
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('«Тарифы»: 7 дней бесплатно, без карты; начало — одной кнопкой, дальше — сколько осталось', async () => {
    const calls = server(trial({}));
    signIn();
    renderRoute('/pricing');
    const panel = await screen.findByTestId('trial-panel');
    expect(within(panel).getByRole('heading', { name: '7 дней бесплатно' })).toBeVisible();
    expect(panel).toHaveTextContent('Карта не нужна');
    expect(panel).toHaveTextContent('списаний не будет');
    // Разделы ещё закрыты — не обещаем их.
    expect(panel).not.toHaveTextContent('остатки');
    expect(screen.getByTestId('tier-start')).not.toHaveTextContent('остатки');

    fireEvent.click(within(panel).getByRole('button', { name: 'Начать 7 дней бесплатно' }));
    expect(await screen.findByText(/^Пробный период до .+, осталось 5 дней$/)).toBeVisible();
    expect(screen.getByTestId('trial-panel')).toHaveTextContent('от $10 в месяц');
    expect(screen.getByRole('link', { name: 'Продолжить на тарифе' })).toHaveAttribute(
      'href',
      '/settings/billing',
    );
    expect(calls).toEqual(['GET', 'POST']);
  });

  it('гостю — вход с возвратом; открытые разделы названы в предложении и в тарифах', async () => {
    server(trial({ state: 'login_required' }), { sections: true });
    useAuth.setState({ status: 'unauthenticated', token: null, user: null });
    renderRoute('/pricing');
    const panel = await screen.findByTestId('trial-panel');
    expect(within(panel).getByRole('link', { name: 'Войти и начать бесплатно' })).toHaveAttribute(
      'href',
      '/login?redirect=%2Fpricing',
    );
    expect(panel).toHaveTextContent('Клиенты, продажи, деньги, документы, остатки, сотрудники');
    for (const tier of planFacts.tiers.items)
      expect(screen.getByTestId(`tier-${tier.id}`)).toHaveTextContent(
        'Клиенты, продажи, деньги, документы, остатки и сотрудники',
      );
  });

  it('отказ сервера — его словами, кнопка остаётся', async () => {
    server(trial({}), { fail: true });
    signIn();
    renderRoute('/pricing');
    fireEvent.click(await screen.findByRole('button', { name: 'Начать 7 дней бесплатно' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Попробуйте завтра.');
    expect(screen.getByRole('button', { name: 'Начать 7 дней бесплатно' })).toBeEnabled();
  });

  it('на тарифе, без права на пробный период и при сбое — ничего', async () => {
    for (const reply of [trial({ state: 'has_plan' }), trial({ state: 'unavailable' }), null]) {
      resetAuth();
      const calls = server(reply);
      signIn();
      const view = renderRoute('/pricing');
      await screen.findByRole('heading', { level: 1, name: 'Тарифы' });
      await waitFor(() => expect(calls.length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.queryByTestId('trial-panel')).toBeNull());
      view.unmount();
    }
  });

  it('«Тариф»: начали — состояние обновилось; закончился — что осталось и как продолжить', async () => {
    server(trial({}));
    signIn();
    const view = renderRoute('/settings/billing');
    expect(await screen.findByText('Без тарифа')).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: 'Начать 7 дней бесплатно' }));
    await waitFor(() =>
      expect(screen.getByTestId('trial-panel')).toHaveTextContent('осталось 5 дней'),
    );
    await waitFor(() => expect(screen.queryByTestId('billing-current')).toBeNull());
    expect(screen.queryByRole('link', { name: 'Продолжить на тарифе' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Написать нам' })).toHaveAttribute(
      'href',
      '/contacts?topic=payment',
    );
    view.unmount();

    resetAuth();
    server(trial({ state: 'ended', endsAt: '2027-01-08T12:00:00.000Z' }));
    signIn();
    renderRoute('/settings/billing');
    expect(await screen.findByText('Пробный период закончился 8 января')).toBeVisible();
    expect(screen.getByTestId('trial-panel')).toHaveTextContent('Всё, что вы внесли, на месте');
  });

  it('в разделе на тарифе: предложение рядом с пределом, начали — строка ушла, в меню — срок', async () => {
    server(trial({}), { sections: true });
    signIn();
    renderRoute('/stock');
    fireEvent.click(await screen.findByRole('button', { name: 'Начать 7 дней бесплатно' }));
    await waitFor(() => expect(screen.queryByText(/Новое здесь — на любом тарифе/)).toBeNull());
    expect(screen.getByTestId('trial-tab')).toHaveTextContent('Бесплатно ещё 5 дней');
  });
});
