import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { SheetExport } from '@/features/exports/api';
import type { Ledger, LedgerEntry } from '@/features/ledger/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';
const entry = (extra: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id: 'le1',
  kind: 'expense',
  amount: 15_000,
  currency: 'KZT',
  category: 'materials',
  note: HOSTILE,
  occurredOn: '2027-01-12',
  source: 'text',
  deal: null,
  voided: false,
  createdAt: '2027-01-12T10:00:00.000Z',
  ...extra,
});

function stubServer(options: { closed?: boolean; ledger?: Partial<Ledger> } = {}) {
  const calls: Array<{ key: string; body: Record<string, unknown> | null }> = [];
  const ledger: Ledger = {
    currency: 'KZT',
    today: '2027-01-13',
    from: '2027-01-01',
    to: '2027-01-13',
    entries: [
      entry(),
      entry({ id: 'le2', kind: 'income', category: 'sales', amount: 40_000, note: null }),
      entry({ id: 'le3', category: 'ads', amount: 777, voided: true }),
    ],
    cut: false,
    totals: [{ currency: 'KZT', income: 40_000, expense: 15_000, profit: 25_000 }],
    categories: [
      { category: 'sales', currency: 'KZT', amount: 40_000, count: 1 },
      { category: 'materials', currency: 'KZT', amount: 15_000, count: 1 },
    ],
    previous: [{ currency: 'KZT', income: 9_000, expense: 0, profit: 9_000 }],
    ...options.ledger,
  };
  const sheet: SheetExport = {
    available: true,
    connected: true,
    enabled: false,
    at: null,
    error: null,
    url: 'https://docs.google.com/spreadsheets/d/book/edit',
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname, search } = new URL(String(input), 'http://localhost');
    const key = `${(init.method ?? 'GET').toUpperCase()} ${pathname.replace(/^\/api/, '')}${search}`;
    calls.push({
      key,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    });
    if (options.closed) {
      return json(503, { error: { code: 'feature_unavailable', message: 'Закрыто.' } });
    }
    if (key.startsWith('GET /exports/ledger.csv')) {
      return new Response('Дата;Сумма', {
        status: 200,
        headers: { 'content-disposition': 'attachment; filename="ketner-dengi-x.csv"' },
      });
    }
    if (key.endsWith(' /exports/sheet')) {
      if (key.startsWith('PUT')) sheet.enabled = calls.at(-1)!.body!.enabled as boolean;
      if (key.startsWith('PUT') && sheet.enabled) sheet.at = '2027-01-13T04:00:00.000Z';
      if (key.startsWith('POST')) sheet.error = 'sheet_missing';
      return json(200, sheet);
    }
    if (key.startsWith('GET /ledger')) return json(200, ledger);
    if (key === 'POST /ledger' || key.startsWith('PATCH /ledger/')) {
      return json(200, { entry: ledger.entries[0] });
    }
    if (key === 'PUT /deals/settings') return json(200, {});
    return json(404, { error: { code: 'not_found', message: key } });
  });
  return { calls, bodyOf: (key: string) => calls.filter((call) => call.key === key).at(-1)?.body };
}
const plain = (node: HTMLElement) => node.textContent!.replace(/[\u00a0\u202f]/g, ' ');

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

describe('Деньги', () => {
  it('аккаунту не открыты — честная строка', async () => {
    stubServer({ closed: true });
    renderRoute('/money');
    expect(await screen.findByText('«Деньги» пока недоступны.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Добавить запись' })).toBeNull();
  });

  it('итоги, прошлый период, фильтр; пометка — текстом; убранную можно вернуть', async () => {
    const { calls, bodyOf } = stubServer();
    renderRoute('/money');
    const totals = await screen.findByRole('region', { name: 'Итоги, KZT' });
    expect(plain(totals)).toMatch(/Приход40 000 ₸было 9 000 ₸/);
    expect(plain(totals)).toMatch(/Разница25 000 ₸[\s\S]+Материалы15 000 ₸/);
    expect(screen.getByText(/налоги Ketner не считает/)).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Записи' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(within(list).getAllByText(/<img src=x/).length).toBeGreaterThan(0);
    expect(document.querySelector('img[src="x"]')).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: 'Вернуть' }));
    await waitFor(() => expect(bodyOf('PATCH /ledger/le3')).toEqual({ voided: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Приход' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.change(screen.getByRole('combobox', { name: 'Период' }), {
      target: { value: '2026-11' },
    });
    await waitFor(() => expect(calls.at(-1)!.key).toBe('GET /ledger?period=2026-11'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Основная валюта' }), {
      target: { value: 'RUB' },
    });
    await waitFor(() => expect(bodyOf('PUT /deals/settings')).toEqual({ currency: 'RUB' }));
  });

  it('выгрузка: файл за выбранный период, таблица — включить, обновить, сбой словами', async () => {
    const { calls } = stubServer();
    const saved: string[] = [];
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL() {} }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    renderRoute('/money');
    const card = await screen.findByRole('region', { name: 'Выгрузка' });
    fireEvent.click(within(card).getByRole('button', { name: 'Скачать файл' }));
    await waitFor(() => expect(saved).toEqual(['ketner-dengi-x.csv']));
    expect(calls.at(-1)!.key).toBe('GET /exports/ledger.csv?period=month&lang=ru');
    fireEvent.click(await within(card).findByRole('button', { name: 'Включить' }));
    expect(await within(card).findByText(/^Обновлено 13 янв/)).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Открыть таблицу' })).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: 'Обновить сейчас' }));
    expect(await within(card).findByText(/в корзине/)).toBeInTheDocument();
  });

  it('своя запись и правка: пустая сумма не уходит, «Убрать» — отмена, а не удаление', async () => {
    const { bodyOf } = stubServer({ ledger: { entries: [entry({ note: 'краска' })] } });
    renderRoute('/money');
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить запись' }));
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Сумма'), { target: { value: '2 300,5' } });
    fireEvent.change(screen.getByLabelText('Категория'), { target: { value: 'transport' } });
    fireEvent.change(screen.getByLabelText('За что'), { target: { value: ' такси ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodyOf('POST /ledger')).toEqual({
      amount: 2300.5,
      currency: 'KZT',
      category: 'transport',
      note: 'такси',
      occurredOn: '2027-01-13',
      key: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    fireEvent.click(await screen.findByRole('button', { name: /краска/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Убрать' }));
    await waitFor(() => expect(bodyOf('PATCH /ledger/le1')).toEqual({ voided: true }));
  });
});
