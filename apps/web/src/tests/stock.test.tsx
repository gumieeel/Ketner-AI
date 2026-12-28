import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { SkillsPlan } from '@/features/plan/api';
import type { StockItem, StockMove } from '@/features/stock/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';

function stubServer(options: { closed?: boolean; items?: StockItem[]; plan?: SkillsPlan } = {}) {
  const calls: Array<{ key: string; body: Record<string, unknown> | null }> = [];
  const items = options.items ?? [
    { id: 'si1', name: HOSTILE, unit: 'pcs', left: 3, lowAt: 4, low: true },
    { id: 'si2', name: 'Кофе', unit: 'kg', left: 1.5, lowAt: null, low: false },
  ];
  const moves: StockMove[] = [
    {
      id: 'sm1',
      quantity: -2,
      reason: 'sold',
      voided: false,
      createdAt: '2027-01-12T10:00:00.000Z',
    },
  ];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    const key = `${(init.method ?? 'GET').toUpperCase()} ${pathname.replace(/^\/api/, '')}`;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ key, body });
    if (options.closed) {
      return json(503, { error: { code: 'feature_unavailable', message: 'Закрыто.' } });
    }
    if (key === 'GET /skills/plan') return json(200, options.plan ?? { full: true });
    if (options.plan && key === 'POST /stock') {
      return json(403, { error: { code: 'tier_required', message: 'Это входит в любой тариф.' } });
    }
    if (key === 'GET /stock') return json(200, { items, limit: 300 });
    if (key === 'GET /stock/si2') return json(200, { item: items[1], moves });
    if (key === 'POST /stock') {
      return body!.name === 'Кофе'
        ? json(409, { error: { code: 'name_taken', message: 'Товар с таким названием уже есть.' } })
        : json(201, { item: items[1] });
    }
    if (key === 'POST /stock/si2/moves') {
      items[1]!.left -= body!.quantity as number;
      return json(201, { item: items[1], move: moves[0] });
    }
    if (key === 'PATCH /stock/moves/sm1') {
      moves[0]!.voided = body!.voided as boolean;
      return json(200, { item: items[1], move: moves[0] });
    }
    if (key === 'PATCH /stock/si2') return json(200, { item: items[1] });
    return json(404, { error: { code: 'not_found', message: key } });
  });
  const bodies = (key: string) => calls.filter((call) => call.key === key).map(({ body }) => body);
  return { calls, bodies };
}

beforeEach(() => {
  resetPreferences();
  setSiteFeatures({ discovery: true });
  useAuth.setState({
    status: 'authenticated',
    token: 'mock-token',
    user: { id: 'u1', email: 'owner@example.com', name: 'Owner', plan: 'credits' } as never,
  });
});
afterEach(() => {
  setSiteFeatures(null);
  resetAuth();
  vi.unstubAllGlobals();
});

describe('Остатки', () => {
  it('аккаунту не открыты — честная строка', async () => {
    stubServer({ closed: true });
    renderRoute('/stock');
    expect(await screen.findByText('«Остатки» пока недоступны.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Добавить товар' })).toBeNull();
  });

  it('список: чего мало — видно, имя — текстом; пустой — подсказка', async () => {
    stubServer();
    const { unmount } = renderRoute('/stock');
    const list = await screen.findByRole('list', { name: 'Товары' });
    const [first, second] = within(list).getAllByRole('listitem');
    expect(first).toHaveTextContent('Предупредить при 4 шт.');
    expect(first).toHaveTextContent('Мало');
    expect(second).toHaveTextContent('1,5 кг');
    expect(second).not.toHaveTextContent('Мало');
    expect(document.querySelector('img[src="x"]')).toBeNull();
    unmount();
    stubServer({ items: [] });
    renderRoute('/stock');
    expect(await screen.findByText(/Товаров пока нет/)).toBeInTheDocument();
  });

  it('без тарифа: строка сверху, отказ сервера — со ссылкой на тарифы', async () => {
    const none = { used: 0, limit: 20 };
    stubServer({ plan: { full: false, deals: none, ledger: none } });
    renderRoute('/stock');
    expect(await screen.findByText(/Новое здесь — на любом тарифе/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить товар' }));
    fireEvent.change(screen.getByLabelText('Название'), { target: { value: 'Краска' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Это входит в любой тариф.');
    expect(within(alert).getByRole('link', { name: 'Посмотреть тарифы' })).toHaveAttribute(
      'href',
      '/pricing',
    );
  });

  it('новый товар: число проверено, занятое имя — ошибка словами', async () => {
    const { bodies } = stubServer();
    renderRoute('/stock');
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить товар' }));
    const type = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    type('Название', 'Кофе');
    type('Сколько сейчас', 'пять');
    expect(screen.getByRole('alert')).toHaveTextContent('Введите число');
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    type('Сколько сейчас', '2,5');
    type('Единица', 'kg');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Товар с таким названием уже есть.')).toBeInTheDocument();
    type('Название', ' Чай ');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodies('POST /stock').at(-1)).toEqual({
      name: 'Чай',
      unit: 'kg',
      left: 2.5,
      lowAt: null,
    });
  });

  it('товар: записать, отменить, убрать — только со второго нажатия', async () => {
    const { bodies } = stubServer();
    renderRoute('/stock');
    fireEvent.click(await screen.findByRole('button', { name: /Кофе/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(await within(dialog).findByLabelText('Что случилось'), {
      target: { value: 'sold' },
    });
    const record = () => within(dialog).getByRole('button', { name: 'Записать' });
    const quantity = () => within(dialog).getByLabelText('Количество, кг');
    fireEvent.change(quantity(), { target: { value: '0' } });
    expect(record()).toBeDisabled();
    for (const left of ['1 кг', '0,5 кг']) {
      fireEvent.change(quantity(), { target: { value: '0,5' } });
      fireEvent.click(record());
      expect(await within(dialog).findByText(left)).toBeInTheDocument();
      await waitFor(() => expect(quantity()).toHaveValue(''));
    }
    const sent = bodies('POST /stock/si2/moves');
    expect(sent[0]).toMatchObject({ reason: 'sold', quantity: 0.5 });
    expect(sent[0]!.key).not.toBe(sent[1]!.key);

    const history = within(dialog).getByRole('list', { name: 'Последние записи' });
    expect(history).toHaveTextContent('Продано: -2 кг');
    fireEvent.click(within(history).getByRole('button', { name: 'Отменить' }));
    expect(await within(dialog).findByRole('button', { name: 'Вернуть' })).toBeEnabled();
    expect(bodies('PATCH /stock/moves/sm1')).toEqual([{ voided: true }]);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Убрать товар' }));
    expect(bodies('PATCH /stock/si2')).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Точно убрать?' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodies('PATCH /stock/si2')).toEqual([{ archived: true }]);
  });
});
