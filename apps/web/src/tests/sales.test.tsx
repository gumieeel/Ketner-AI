import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { Board, Deal } from '@/features/deals/api';
import { setSiteFeatures } from '@/lib/features';
import { dayName, money, readAmount, today } from '@/pages/sales/format';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';
const deal = (extra: Partial<Deal> = {}): Deal => ({
  id: 'dl1',
  agentId: 'b1',
  conversationId: 'c1',
  source: 'telegram',
  title: 'Ремонт ванной',
  customerName: 'Марат',
  customerContact: null,
  stage: 'offered',
  stageBy: 'ai',
  stageAt: '2027-01-13T10:00:00.000Z',
  amount: 450_000,
  currency: 'KZT',
  nextStep: 'Перезвонить',
  nextStepOn: '2020-01-15',
  lostReason: null,
  version: 3,
  createdAt: '2027-01-12T10:00:00.000Z',
  ...extra,
});

function stubServer(options: { closed?: boolean; board?: Partial<Board>; refuse?: string } = {}) {
  const calls: Array<{ key: string; body: unknown }> = [];
  const board: Board = {
    enabled: true,
    digest: true,
    currency: 'KZT',
    ready: true,
    deals: [deal()],
    totals: [{ stage: 'offered', currency: 'KZT', count: 1, amount: 450_000 }],
    ...options.board,
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '');
    const key = `${(init.method ?? 'GET').toUpperCase()} ${path}`;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ key, body });
    if (options.closed && path.startsWith('/deals')) {
      return json(503, { error: { code: 'feature_unavailable', message: 'Закрыто.' } });
    }
    if (options.refuse && key.startsWith('PATCH')) {
      return json(409, { error: { code: 'deal_changed', message: options.refuse } });
    }
    switch (key) {
      case 'GET /deals':
        return json(200, board);
      case 'PUT /deals/settings':
        Object.assign(board, body);
        return json(200, board);
      case 'GET /deals/dl1':
        return json(200, {
          deal: board.deals[0],
          history: [
            { stage: 'new', at: '2027-01-12T10:00:00.000Z', ai: false },
            { stage: 'offered', at: '2027-01-13T10:00:00.000Z', ai: true },
          ],
        });
      case 'POST /deals':
      case 'PATCH /deals/dl1':
        return json(200, { deal: board.deals[0] });
      default:
        return json(404, { error: { code: 'not_found', message: key } });
    }
  });
  return { calls, bodyOf: (key: string) => calls.filter((call) => call.key === key).at(-1)?.body };
}

const button = (name: string | RegExp) => screen.findByRole('button', { name });
const column = (name: string) => screen.findByRole('region', { name });
const drag = (id: string) => ({ dataTransfer: { getData: () => id, setData: () => undefined } });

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

describe('Продажи', () => {
  it('аккаунту не открыты: честная строка и ни одной кнопки включения', async () => {
    stubServer({ closed: true });
    renderRoute('/sales');
    expect(await screen.findByText('«Продажи» пока недоступны.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Включить' })).toBeNull();
  });

  it('включение: сначала — что будет, потом доска; прошлое ещё раскладывается', async () => {
    const { bodyOf } = stubServer({
      board: { enabled: false, ready: false, deals: [], totals: [] },
    });
    renderRoute('/sales');
    expect(await screen.findByText(/за последние 30 дней/)).toBeInTheDocument();
    fireEvent.click(await button('Включить'));
    expect(await screen.findByText(/Раскладываем последние 30 дней/)).toBeInTheDocument();
    expect(bodyOf('PUT /deals/settings')).toEqual({ enabled: true });
    fireEvent.click(await button('Выключить «Продажи»'));
    expect(await button('Включить')).toBeInTheDocument();
  });

  it('утренний список выключается одной галочкой', async () => {
    const { bodyOf } = stubServer();
    renderRoute('/sales');
    const box = await screen.findByRole('checkbox', { name: /Утром присылать в Telegram/ });
    expect(box).toBeChecked();
    fireEvent.click(box);
    await waitFor(() => expect(box).not.toBeChecked());
    expect(bodyOf('PUT /deals/settings')).toEqual({ digest: false });
  });

  it('доска: сделка в своей колонке, сумма от сервера, чужой текст — обычный текст', async () => {
    stubServer({
      board: {
        deals: [
          deal({ customerName: HOSTILE }),
          deal({ id: 'dl2', stage: 'lost', lostReason: 'price' }),
        ],
        totals: [
          { stage: 'offered', currency: 'KZT', count: 700, amount: 1_250_000 },
          { stage: 'lost', currency: null, count: 1, amount: 0 },
        ],
      },
    });
    renderRoute('/sales');
    const offered = await column('Предложили');
    expect(within(offered).getByText('1 250 000 ₸', { collapseWhitespace: true })).toBeVisible();
    expect(within(offered).getByText(HOSTILE)).toBeInTheDocument();
    expect(document.querySelector('main img[src="x"]')).toBeNull();
    expect(within(offered).getByText(/Перезвонить · 15 янв/)).toHaveClass('text-danger');
    expect(within(await column('Не купили')).getByText('Дорого')).toBeInTheDocument();
    expect(screen.getByText('Показано 2 из 701. Суммы посчитаны по всем.')).toBeInTheDocument();
  });

  it('перетащить — этап меняется; в «Не купили» сначала спросим причину', async () => {
    const { calls, bodyOf } = stubServer();
    renderRoute('/sales');
    fireEvent.drop(await column('Договорились'), drag('dl1'));
    await waitFor(() =>
      expect(bodyOf('PATCH /deals/dl1')).toEqual({ version: 3, stage: 'agreed' }),
    );
    await waitFor(() => expect(calls.at(-1)?.key).toBe('GET /deals'));
    const before = calls.filter(({ key }) => key.startsWith('PATCH')).length;
    fireEvent.drop(await column('Предложили'), drag('dl1'));
    fireEvent.drop(await column('Не купили'), drag('dl1'));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Почему не купили' }), {
      target: { value: 'competitor' },
    });
    expect(calls.filter(({ key }) => key.startsWith('PATCH'))).toHaveLength(before);
    fireEvent.click(await button('Сохранить'));
    await waitFor(() =>
      expect(bodyOf('PATCH /deals/dl1')).toEqual({
        version: 3,
        stage: 'lost',
        lostReason: 'competitor',
      }),
    );
  });

  it('правка: уходит только изменённое; история и ссылка на разговор; отказ виден', async () => {
    const { bodyOf } = stubServer({ refuse: 'Сделку уже изменили.' });
    renderRoute('/sales');
    fireEvent.click(await button(/Ремонт ванной/));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/Предложили — .* · ИИ/)).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Открыть разговор' })).toHaveAttribute(
      'href',
      '/solutions/b1?conversation=c1',
    );
    const amount = within(dialog).getByRole('textbox', { name: 'Сумма' });
    fireEvent.change(amount, { target: { value: 'много' } });
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    fireEvent.change(amount, { target: { value: '400 000' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Следующий шаг' }), {
      target: { value: '' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Сделку уже изменили.');
    expect(bodyOf('PATCH /deals/dl1')).toEqual({
      version: 3,
      amount: 400_000,
      nextStep: null,
      nextStepOn: null,
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Это не сделка' }));
    await waitFor(() =>
      expect(bodyOf('PATCH /deals/dl1')).toEqual({
        version: 3,
        stage: 'lost',
        lostReason: 'not_a_deal',
      }),
    );
  });

  it('своя сделка: оплаченной сразу не заводим', async () => {
    const { bodyOf } = stubServer({ board: { deals: [], totals: [], currency: 'RUB' } });
    renderRoute('/sales');
    expect(await screen.findByText(/Сделок пока нет/)).toBeInTheDocument();
    fireEvent.click(await button('Добавить сделку'));
    const dialog = await screen.findByRole('dialog');
    const stage = within(dialog).getByRole('combobox', { name: 'Этап' });
    expect(within(stage).queryByRole('option', { name: 'Оплачено' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Добавить' })).toBeDisabled();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Что нужно клиенту' }), {
      target: { value: ' Кухня ' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodyOf('POST /deals')).toEqual({
      title: 'Кухня',
      stage: 'new',
      customerName: null,
      customerContact: null,
      amount: null,
      currency: 'RUB',
      nextStep: null,
      nextStepOn: null,
    });
  });

  it('суммы и дни', () => {
    expect(readAmount('450 000,5')).toBe(450_000.5);
    expect(readAmount('  ')).toBeNull();
    for (const text of ['0', '-5', '1e5', '5 тысяч', '1.234']) {
      expect(readAmount(text), text).toBeUndefined();
    }
    expect(money(1_500.5, 'USD', 'en')).toBe('$1,500.5');
    expect(dayName('2027-01-14', 'en')).toBe('Jan 14');
    expect(today(new Date(2027, 0, 4, 23))).toBe('2027-01-04');
  });
});
