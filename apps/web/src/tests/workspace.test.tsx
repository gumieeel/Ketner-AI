import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageIndex, usePageIndex } from '@/components/ui/page-index';
import { useAuth } from '@/features/auth/auth-store';
import { DEFAULT_DAY, EXAMPLE_DAYS, dayForNiche } from '@/features/discovery/example-days';
import { useWorkspace } from '@/features/workspace/store';
import { setSiteFeatures } from '@/lib/features';
import { today } from '@/pages/sales/format';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';

const LEAD = {
  kind: 'lead',
  id: 'l1',
  solutionId: 's1',
  solutionName: 'Барбершоп',
  at: new Date().toISOString(),
  conversationId: null,
  name: 'Айгерим',
  contact: '+7 700 000 00 00',
  question: HOSTILE,
  createdAt: new Date().toISOString(),
};
const AGENT = {
  id: 's1',
  name: 'Барбершоп',
  kind: 'bot',
  type: 'customer_bot',
  status: 'active',
  today: { replies: 2, newLeads: 1 },
};
const DEAL = {
  id: 'd1',
  title: 'Корпоратив',
  customerName: 'Марат',
  stage: 'offer',
  amount: 120_000,
  currency: 'KZT',
  nextStep: 'Спросить про решение',
};

/** Языки, на которых кабинет просил ответы. */
const asked = new Set<string | undefined>();

/** Сервер кабинета: раздела нет в `answers` — он аккаунту не открыт (404). */
function stubServer(answers: Record<string, unknown>) {
  asked.clear();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/api/solutions'))
      asked.add((init?.headers as Record<string, string> | undefined)?.['Accept-Language']);
    const { pathname } = new URL(String(input), 'http://localhost');
    const found = answers[pathname];
    return new Response(
      JSON.stringify(found ?? { error: { code: 'not_found', message: 'Нет такого' } }),
      { status: found ? 200 : 404, headers: { 'Content-Type': 'application/json' } },
    );
  });
}

const signIn = (isAdmin = false) =>
  useAuth.setState({
    user: {
      id: 'u1',
      email: 'demo@ketner.ai',
      name: 'Демо',
      plan: 'free',
      isAdmin,
      createdAt: new Date().toISOString(),
    },
    token: 'fake.jwt.token',
    status: 'authenticated',
  });

const tabs = () => screen.getByRole('navigation', { name: 'Разделы кабинета' });

describe('кабинет: «Сегодня» и меню', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
    useWorkspace.setState({
      owner: null,
      skills: false,
      scenarios: false,
      waiting: null,
      askedAt: 0,
    });
  });
  afterEach(() => {
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('что ждёт, кому написать, деньги и что сделал агент — на одном экране', async () => {
    signIn();
    stubServer({
      '/api/solutions/inbox': { items: [LEAD], counts: { lead: 1 } },
      '/api/solutions': { solutions: [AGENT] },
      '/api/deals': {
        enabled: true,
        deals: [
          { ...DEAL, nextStepOn: '2026-01-02' },
          { ...DEAL, id: 'd2', customerName: 'Ерлан', nextStepOn: today() },
          { ...DEAL, id: 'd3', customerName: 'Позже', nextStepOn: '2999-01-01' },
          { ...DEAL, id: 'd4', customerName: 'Оплачено', stage: 'won', nextStepOn: '2026-01-02' },
        ],
      },
      '/api/ledger': {
        entries: [],
        currency: 'KZT',
        totals: [{ currency: 'KZT', income: 10_000, expense: 25_000, profit: -15_000 }],
      },
    });
    renderRoute('/today');

    const waiting = await screen.findByRole('region', { name: 'Ждёт вас: 1' });
    // Слова клиента — только текстом.
    expect(within(waiting).getByText(HOSTILE)).toBeVisible();
    expect(document.querySelector('img[src="x"]')).toBeNull();

    const write = await screen.findByRole('region', { name: 'Кому написать' });
    expect(within(write).getAllByRole('listitem')).toHaveLength(2);
    expect(within(write).getByText(/^просрочено/)).toBeVisible();
    expect(within(write).queryByText('Позже')).toBeNull();
    expect(within(write).queryByText('Оплачено')).toBeNull();

    const money = await screen.findByRole('region', { name: 'Деньги за месяц' });
    expect(money).toHaveTextContent(/−15\s000/);

    const done = await screen.findByRole('complementary', { name: 'Сделал Ketner' });
    expect(within(done).getByText('2 ответа клиентам')).toBeVisible();
    expect(within(done).getByText('1 новая заявка')).toBeVisible();
  });

  it('агентов нет — три шага и одна главная кнопка; закрытые разделы не мешают', async () => {
    signIn();
    stubServer({
      '/api/solutions/inbox': { items: [], counts: {} },
      '/api/solutions': { solutions: [] },
    });
    renderRoute('/today');
    const start = await screen.findByRole('link', { name: 'Рассказать о бизнесе' });
    expect(start).toHaveAttribute('href', '/');
    expect(screen.queryByRole('region', { name: 'Кому написать' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Деньги за месяц' })).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Сделал Ketner' })).toBeNull();
  });

  it('на телефоне четыре раздела и «Ещё»: остальное открывается листом и закрывается по Escape', async () => {
    signIn(true);
    stubServer({
      '/api/solutions/inbox': { items: [LEAD], counts: { lead: 1, draft: 2 } },
      '/api/solutions': { solutions: [AGENT] },
      '/api/deals': { enabled: true, deals: [] },
      '/api/scenarios': { scenarios: [] },
    });
    renderRoute('/today');
    await waitFor(() => expect(within(tabs()).getByText('Продажи')).toBeInTheDocument());
    expect(within(tabs()).getAllByRole('link')).toHaveLength(4);
    await waitFor(() => expect(within(tabs()).getByText('3')).toBeInTheDocument());

    fireEvent.click(within(tabs()).getByRole('button', { name: 'Ещё' }));
    const more = screen.getByRole('dialog', { name: 'Ещё' });
    for (const name of ['Остатки', 'Документы', 'Мои автоматизации', 'Сценарии', 'Настройки'])
      expect(within(more).getByRole('link', { name })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ещё' })).toBeNull());
  });

  it('раздел, который аккаунту не открыт, в меню не появляется', async () => {
    signIn();
    stubServer({
      '/api/solutions/inbox': { items: [], counts: {} },
      '/api/solutions': { solutions: [AGENT] },
    });
    renderRoute('/today');
    await screen.findByRole('region', { name: 'Ждёт вас' });
    for (const name of ['Продажи', 'Деньги', 'Остатки', 'Сотрудники', 'Документы', 'Сценарии'])
      expect(screen.queryByRole('link', { name })).toBeNull();
    expect(screen.getAllByRole('link', { name: 'Мои автоматизации' }).length).toBeGreaterThan(0);
    // Язык ответа сервера — язык интерфейса, а не браузера.
    expect([...asked]).toEqual(['ru']);
  });
});

describe('оглавление длинной страницы', () => {
  function Long({ extra }: { extra: boolean }) {
    const root = useRef<HTMLDivElement>(null);
    return (
      <>
        <PageIndex entries={usePageIndex(root)} />
        <div ref={root}>
          <h2>Первый</h2>
          {extra ? <h2>Появился позже</h2> : null}
          <h2 id="own">Второй</h2>
          <h2>Третий</h2>
        </div>
      </>
    );
  }

  it('раздел появился посередине — у каждого свой адрес и порядок страницы', async () => {
    resetPreferences();
    const { rerender } = render(<Long extra={false} />);
    const links = () =>
      within(screen.getByRole('navigation', { name: 'На этой странице' }))
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')] as const);
    const unique = (list: ReturnType<typeof links>) => new Map(list).size;
    expect(unique(links())).toBe(3);

    rerender(<Long extra />);
    await waitFor(() => expect(unique(links())).toBe(4));
    const hrefs = new Map(links());
    expect(new Set(hrefs.values()).size).toBe(4);
    expect(hrefs.get('Второй')).toBe('#own');
    expect([...hrefs.keys()]).toEqual(['Первый', 'Появился позже', 'Второй', 'Третий']);
  });
});

describe('пример дня', () => {
  it('у каждой отрасли часы идут по порядку, есть решение за владельцем и оба языка', () => {
    for (const [id, day] of Object.entries(EXAMPLE_DAYS)) {
      const times = day.lines.map(({ time }) => time);
      expect([...times].sort(), id).toEqual(times);
      expect(
        day.lines.some(({ mark }) => mark === 'you'),
        id,
      ).toBe(true);
      for (const { text } of day.lines) expect(text.ru && text.en, id).toBeTruthy();
    }
    expect(EXAMPLE_DAYS[dayForNiche('unknown')]).toBe(EXAMPLE_DAYS[DEFAULT_DAY]);
  });
});
