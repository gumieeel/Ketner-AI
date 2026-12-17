import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import { TIERS } from '@/features/billing/tiers';
import nicheFacts from '@/features/content/niche-facts.json';
import { NICHE_IDS } from '@/features/content/niches';
import seoPages from '../../../mock-api/src/seo/seo-pages.json';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const DEMO = {
  id: 'beauty',
  label: 'Салон красоты или барбершоп',
  name: 'Салон «Лаванда» (демо)',
  greeting: 'Здравствуйте! Подскажу цены и запишу вас.',
  quickReplies: ['Цены'],
};

/** Демо выключено или сервер недоступен — каталог не пришёл. */
function stubDemo(available: boolean) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    calls.push(url.pathname + url.search);
    if (url.pathname === '/api/demo/agents') {
      return available
        ? json(200, { agents: [DEMO] })
        : json(503, { error: { code: 'demo_unavailable', message: '' } });
    }
    return json(404, { error: { code: 'not_found', message: '' } });
  });
  return calls;
}

const beauty = nicheFacts.ru.find((item) => item.id === 'beauty')!;
const signupToStarter = (id: string) =>
  `/signup?redirect=${encodeURIComponent(`/solutions/new?starter=${id}`)}`;

describe('страницы ниш /for/<id> (очередь K)', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('у каждой ниши из заготовок есть страница и запись для поисковиков', () => {
    expect(NICHE_IDS).toEqual(['beauty', 'clinic', 'fitness', 'repair', 'education', 'shop']);
    const paths = seoPages.pages
      .map((page) => page.path)
      .filter((path) => path.startsWith('/for/'));
    expect(paths).toEqual(NICHE_IDS.map((id) => `/for/${id}`));
  });

  it('салон: что делает агент — из заготовки, тарифы — из plan-facts, кнопка ведёт к заготовке', async () => {
    stubDemo(false);
    renderRoute('/for/beauty');

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'ИИ-администратор для салона красоты и барбершопа',
      }),
    ).toBeVisible();
    expect(screen.getByText(beauty.purpose)).toBeVisible();
    for (const item of [...beauty.handoff, ...beauty.restrictions, ...beauty.critical]) {
      expect(screen.getByText(item)).toBeVisible();
    }
    expect(screen.getByRole('heading', { name: 'Записывает клиентов' })).toBeVisible();
    expect(
      screen.getByText(/Женская стрижка, Мужская стрижка, Окрашивание и Маникюр/),
    ).toBeVisible();
    expect(screen.getByText(/Клиент может начать с кнопок: «Цены», «Записаться»/)).toBeVisible();

    // Тарифы — те же, что на странице «Тарифы».
    for (const tier of TIERS) {
      const card = screen.getByTestId(`niche-tier-${tier.id}`);
      expect(within(card).getByText(tier.name)).toBeVisible();
      expect(within(card).getByText(`$${tier.priceUsd}`)).toBeVisible();
    }
    expect(screen.getByRole('link', { name: 'Все тарифы' })).toHaveAttribute('href', '/pricing');

    // Гость: регистрация и сразу к заготовке салона.
    const ctas = screen.getAllByRole('link', { name: 'Создать агента из заготовки' });
    expect(ctas.length).toBeGreaterThanOrEqual(2);
    for (const link of ctas) expect(link).toHaveAttribute('href', signupToStarter('beauty'));

    // Другие сферы — ссылками; отзывов и клиентов нет.
    const other = screen.getByRole('navigation', { name: 'Агенты для других сфер' });
    expect(within(other).getByRole('link', { name: 'Доставка или магазин' })).toHaveAttribute(
      'href',
      '/for/shop',
    );
    expect(within(other).queryByRole('link', { name: beauty.label })).toBeNull();
    expect(document.body.textContent).not.toMatch(/отзыв|наши клиенты|нам доверяют/i);
  });

  it('магазин: записи в заготовке нет — вместо неё заявки', async () => {
    stubDemo(false);
    renderRoute('/for/shop');
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'ИИ-консультант для магазина и доставки',
      }),
    ).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Записывает клиентов' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Принимает заявки' })).toBeVisible();
  });

  it('демо этой ниши: чат без вкладок, кнопка под ним — к заготовке; вошедший — сразу в мастер', async () => {
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'owner@example.com', name: 'Owner' } as never,
    });
    const calls = stubDemo(true);
    renderRoute('/for/beauty');

    const demo = await screen.findByRole('region', { name: 'Поговорите с демо' });
    expect(calls).toContain('/api/demo/agents?language=ru');
    expect(within(demo).getByRole('heading', { name: 'Салон «Лаванда» (демо)' })).toBeVisible();
    expect(within(demo).queryByRole('tab')).toBeNull();
    expect(within(demo).getByRole('link', { name: 'Создать агента из заготовки' })).toHaveAttribute(
      'href',
      '/solutions/new?starter=beauty',
    );
  });

  it('демо выключено — раздела нет, остальная страница на месте', async () => {
    const calls = stubDemo(false);
    renderRoute('/for/clinic');
    expect(await screen.findByRole('heading', { name: 'Что делает агент' })).toBeVisible();
    await vi.waitFor(() => expect(calls).toContain('/api/demo/agents?language=ru'));
    expect(screen.queryByRole('region', { name: 'Поговорите с демо' })).toBeNull();
  });

  it('чужая ниша — «страница не найдена»', async () => {
    stubDemo(false);
    renderRoute('/for/casino');
    expect(await screen.findByText(/Страница не найдена/)).toBeVisible();
  });
});
