import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import { useWorkspace } from '@/features/workspace/store';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';
const NOW = new Date().toISOString();

const ROW = {
  id: 'cu1',
  name: 'Марат',
  phone: '+7 700 000 00 01',
  email: null,
  tags: ['VIP'],
  deals: 2,
  openDeals: 1,
  bought: [{ currency: 'KZT', amount: 20_000 }],
  owes: [{ currency: 'KZT', amount: 5_000 }],
  lastAt: NOW,
};
const page = (change: Record<string, unknown> = {}) => ({
  customers: [ROW],
  total: 1,
  all: 1,
  pageSize: 50,
  auto: true,
  ...change,
});
const DEAL = {
  id: 'd1',
  agentId: null,
  conversationId: null,
  source: 'manual',
  title: HOSTILE,
  customerName: 'Марат',
  customerContact: '+7 700 000 00 01',
  customerId: 'cu1',
  stage: 'agreed',
  stageBy: 'owner',
  stageAt: NOW,
  amount: 5_000,
  currency: 'KZT',
  nextStep: null,
  nextStepOn: null,
  lostReason: null,
  crm: null,
  version: 3,
  createdAt: NOW,
};
const CARD = {
  customer: {
    id: 'cu1',
    name: 'Марат',
    phone: '+7 700 000 00 01',
    email: null,
    note: 'Любит утро',
    tags: ['VIP'],
    source: 'manual',
    version: 4,
    createdAt: NOW,
  },
  bought: [{ currency: 'KZT', amount: 20_000 }],
  owes: [{ currency: 'KZT', amount: 5_000 }],
  links: [{ app: 'whatsapp', url: 'https://wa.me/77000000001' }],
  deals: [DEAL],
  documents: [],
  payments: [
    { id: 'p1', amount: 20_000, currency: 'KZT', note: 'Стрижка', occurredOn: '2027-01-02' },
  ],
  visits: [],
};

interface Call {
  method: string;
  path: string;
  query: string;
  body: Record<string, unknown> | null;
}
type Answer = unknown | ((call: Call) => unknown);

function stubServer(answers: Record<string, Answer>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const call: Call = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.search,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    const found = answers[`${call.method} ${call.path}`];
    const answer = typeof found === 'function' ? (found as (call: Call) => unknown)(call) : found;
    const refused = (answer as { error?: unknown } | undefined)?.error;
    return new Response(
      JSON.stringify(answer ?? { error: { code: 'not_found', message: 'Нет' } }),
      {
        status: answer === undefined ? 404 : refused ? 409 : 200,
        headers: { 'Content-Type': 'application/json' },
      },
    );
  });
  return calls;
}

const signIn = () =>
  useAuth.setState({
    user: {
      id: 'u1',
      email: 'demo@ketner.ai',
      name: 'Демо',
      plan: 'free',
      createdAt: NOW,
    },
    token: 'fake.jwt.token',
    status: 'authenticated',
  });

describe('«Клиенты»', () => {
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
    signIn();
  });
  afterEach(() => {
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('список: кто, сколько купил и должен; поиск и фильтр уходят на сервер', async () => {
    const calls = stubServer({ 'GET /api/customers': page() });
    renderRoute('/customers');
    const row = (await screen.findByRole('link', { name: /Марат/ })).closest('li')!;
    expect(row).toHaveTextContent(/20\s000/);
    expect(row).toHaveTextContent(/должен 5\s000/);
    expect(within(row).getByText('VIP')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Должны' }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'марат' } });
    await waitFor(() => {
      const query = new URLSearchParams(
        calls.filter(({ path }) => path === '/api/customers').at(-1)!.query,
      );
      expect([query.get('filter'), query.get('q')]).toEqual(['debt', 'марат']);
    });
  });

  it('база пуста и заявки не собираются — загрузить файл или включить одним нажатием', async () => {
    let auto = false;
    const calls = stubServer({
      'GET /api/customers': () => page({ customers: [], total: 0, all: 0, auto }),
      'PUT /api/deals/settings': () => {
        auto = true;
        return {};
      },
    });
    renderRoute('/customers');
    expect(await screen.findByRole('region', { name: 'Клиентов пока нет' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Собирать самим' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Собирать самим' })).toBeNull(),
    );
    expect(calls.find(({ method }) => method === 'PUT')?.body).toEqual({ enabled: true });
  });

  it('файл: роли колонок видны и правятся, на сервер идут только выбранные', async () => {
    const calls = stubServer({
      'GET /api/customers': page(),
      'POST /api/customers/import': { added: 1, updated: 0, same: 1, empty: 0, over: 0 },
    });
    renderRoute('/customers');
    fireEvent.click(await screen.findByRole('button', { name: 'Загрузить из файла' }));
    const text = 'Клиент;Телефон;Город\nАсель;87000000002;Алматы\nМарат;87000000001;\n';
    const file = new File([text], 'база.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new TextEncoder().encode(text).buffer,
    });
    fireEvent.change(screen.getByLabelText(/Выбрать файл/), { target: { files: [file] } });
    expect(await screen.findByRole('combobox', { name: 'Телефон' })).toHaveValue('phone');
    expect(screen.getByRole('combobox', { name: 'Город' })).toHaveValue('skip');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить: 2' }));
    const added = (await screen.findByText('Добавлено')).closest('div')!;
    expect(added).toHaveTextContent('1');
    const sent = calls.find(({ path }) => path === '/api/customers/import')!.body;
    expect(sent).toEqual({
      rows: [
        { name: 'Асель', phone: '87000000002', email: null, note: null, tags: [] },
        { name: 'Марат', phone: '87000000001', email: null, note: null, tags: [] },
      ],
    });
  });

  it('непонятный файл — причина словами, ничего не отправлено', async () => {
    const calls = stubServer({ 'GET /api/customers': page() });
    renderRoute('/customers');
    fireEvent.click(await screen.findByRole('button', { name: 'Загрузить из файла' }));
    const file = new File(['x'], 'старый.xls');
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]).buffer,
    });
    fireEvent.change(screen.getByLabelText(/Выбрать файл/), { target: { files: [file] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/старый формат Excel/);
    expect(calls.some(({ method }) => method === 'POST')).toBe(false);
  });

  it('карточка: слова клиента — текстом, новая сделка — его, оплата записывает приход', async () => {
    const calls = stubServer({
      'GET /api/customers/cu1': CARD,
      'GET /api/deals': { enabled: true, currency: 'KZT', deals: [], totals: [] },
      'GET /api/deals/d1': { deal: DEAL, history: [] },
      'POST /api/deals': { deal: DEAL },
      'PATCH /api/deals/d1': { deal: DEAL, recorded: true },
    });
    renderRoute('/customers/cu1');
    expect(await screen.findByRole('heading', { level: 1, name: 'Марат' })).toBeVisible();
    expect(screen.getByText(HOSTILE)).toBeVisible();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(screen.getByRole('link', { name: 'WhatsApp' })).toHaveAttribute(
      'href',
      'https://wa.me/77000000001',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Новая сделка' }));
    const fresh = await screen.findByRole('dialog');
    expect(within(fresh).getByLabelText('Имя')).toHaveValue('Марат');
    fireEvent.change(within(fresh).getByLabelText('Что нужно клиенту'), {
      target: { value: 'Борода' },
    });
    fireEvent.click(within(fresh).getByRole('button', { name: 'Добавить' }));
    await waitFor(() =>
      expect(calls.find(({ method }) => method === 'POST')?.body).toMatchObject({
        title: 'Борода',
        customerId: 'cu1',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: new RegExp('img src') }));
    const old = await screen.findByRole('dialog');
    fireEvent.change(within(old).getByLabelText('Этап'), { target: { value: 'won' } });
    expect(within(old).getByRole('checkbox', { name: /Записать приход 5\s000/ })).toBeChecked();
    fireEvent.click(within(old).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(calls.find(({ method }) => method === 'PATCH')?.body).toEqual({
        version: 3,
        stage: 'won',
        income: true,
      }),
    );
  });

  it('телефон уже у другого клиента — ссылка на его карточку', async () => {
    stubServer({
      'GET /api/customers': page(),
      'POST /api/customers': {
        error: {
          code: 'customer_exists',
          message: 'Клиент с таким телефоном или почтой уже есть.',
          details: { customerId: 'cu9' },
        },
      },
    });
    renderRoute('/customers');
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить клиента' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Добавить' })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Телефон'), {
      target: { value: '87000000001' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить' }));
    expect(
      await within(dialog).findByRole('link', { name: 'Открыть эту карточку' }),
    ).toHaveAttribute('href', '/customers/cu9');
  });

  it('«Сегодня»: CRM нет — одна кнопка включает свою', async () => {
    const calls = stubServer({
      'GET /api/solutions/inbox': { items: [], counts: {} },
      'GET /api/solutions': { solutions: [{ id: 's1', name: 'Барбершоп', today: null }] },
      'GET /api/deals': { enabled: false, currency: 'KZT', deals: [], totals: [] },
      'PUT /api/deals/settings': {},
      'GET /api/customers': page(),
    });
    renderRoute('/today');
    fireEvent.click(await screen.findByRole('button', { name: 'Вести в Ketner' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Клиенты' })).toBeVisible();
    expect(calls.find(({ method }) => method === 'PUT')?.body).toEqual({ enabled: true });
  });
});
