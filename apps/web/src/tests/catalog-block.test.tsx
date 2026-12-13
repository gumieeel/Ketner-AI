import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerSettings, WorkerView } from '@/features/builder/api';
import { CatalogBlock } from '@/pages/solutions/catalog-block';
import { guessColumns } from '@/pages/solutions/catalog-columns';
import { resetAuth, resetPreferences } from './test-utils';

const picked = vi.hoisted(() => ({ id: '1PriceFileId_abcdefghijklmnop' as string | null }));
vi.mock('@/features/google/picker', () => ({
  pickSpreadsheet: vi.fn(async () => picked.id),
}));

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stubFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const call = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    return handler(call);
  });
  return calls;
}

const workday = [{ from: '10:00', to: '19:00' }];
const settings = (patch: Partial<WorkerSettings> = {}): WorkerSettings => ({
  enabled: true,
  timeZone: 'Europe/Moscow',
  services: [{ key: 's1', name: 'Стрижка', minutes: 60 }],
  hours: { mon: workday, tue: workday, wed: workday, thu: workday, fri: workday, sat: [], sun: [] },
  slotStepMinutes: 30,
  bufferMinutes: 0,
  minLeadHours: 2,
  horizonDays: 30,
  perCustomerActive: 2,
  requirePhone: false,
  confirm: { create: 'auto', change: 'auto_before', changeBeforeHours: 24, autoPerDay: 20 },
  reminders: { enabled: false, hour: 18 },
  ...patch,
});
const view = (patch: Partial<WorkerSettings> = {}): WorkerView => ({
  available: true,
  platform: true,
  google: 'connected',
  settings: settings(patch),
  problems: [],
  prices: true,
});
const SHEETS = {
  connected: true,
  status: 'connected',
  email: 'owner@example.com',
  spreadsheetUrl: null,
  lastErrorCode: null,
  connectedAt: null,
  picker: true,
};
const CATALOG = {
  fileId: '1PriceFileId_abcdefghijklmnop',
  title: 'Прайс',
  sheet: 'Товары',
  columns: { name: 0, price: 1, stock: 2 },
};

describe('«Цены и наличие» агента-работника', () => {
  beforeEach(() => {
    resetAuth();
    resetPreferences();
    picked.id = '1PriceFileId_abcdefghijklmnop';
  });
  afterEach(() => vi.unstubAllGlobals());

  it('колонки угадываются по заголовкам; название по умолчанию — A', () => {
    expect(guessColumns(['Наименование', 'Цена, ₽', 'Остаток', 'Ед. изм.'])).toEqual({
      name: 0,
      price: 1,
      stock: 2,
      unit: 3,
    });
    expect(guessColumns(['Артикул', 'Price', 'Product'])).toEqual({ name: 2, price: 1 });
    expect(guessColumns([])).toEqual({ name: 0 });
    // «ед» — только отдельным словом: «Предмет» — не единица.
    expect(guessColumns(['Предмет', 'Ед изм'])).toEqual({ name: 0, unit: 1 });
    expect(guessColumns(['Товар', 'Предмет'])).toEqual({ name: 0 });
  });

  it('Google Таблица не подключена — подсказка вместо кнопки', async () => {
    stubFetch(() => json(200, { ...SHEETS, connected: false, status: null }));
    render(<CatalogBlock id="b1" view={view()} onSaved={() => {}} />);
    expect(
      await screen.findByText(/Сначала подключите Google Таблицу в карточке «Google Таблица»/),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Выбрать таблицу' })).toBeNull();
  });

  it('выбор в Picker → лист и колонки → сохранение; в запросе нет названия файла', async () => {
    const onSaved = vi.fn();
    const calls = stubFetch((call) => {
      if (call.path === '/api/integrations/google') return json(200, SHEETS);
      if (call.path === '/api/integrations/google/picker-token')
        return json(200, { accessToken: 'ya29.short', apiKey: 'AIza-key', appId: '123' });
      if (call.path === '/api/solutions/b1/worker/catalog/preview')
        return json(200, {
          title: 'Прайс',
          sheets: [
            { title: 'Товары', headers: ['Название', 'Цена', 'Остаток'] },
            { title: 'Архив', headers: ['Имя'] },
          ],
        });
      if (call.path === '/api/solutions/b1/worker/catalog' && call.method === 'PUT')
        return json(200, { worker: view({ catalog: CATALOG }) });
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    render(<CatalogBlock id="b1" view={view()} onSaved={onSaved} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Выбрать таблицу' }));
    expect(await screen.findByText('Файл: «Прайс». Выберите лист и колонки.')).toBeVisible();
    expect(screen.getByLabelText('Лист')).toHaveValue('Товары');
    expect(screen.getByLabelText('Название')).toHaveValue('0');
    expect(screen.getByLabelText('Цена')).toHaveValue('1');
    expect(screen.getByLabelText('Остаток')).toHaveValue('2');
    expect(screen.getByLabelText('Единица')).toHaveValue('');

    // Одна колонка дважды — сохранить нельзя.
    fireEvent.change(screen.getByLabelText('Остаток'), { target: { value: '1' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Одна колонка выбрана дважды.');
    expect(screen.getByRole('button', { name: 'Сохранить таблицу' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Остаток'), { target: { value: '' } });

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить таблицу' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const save = calls.find((call) => call.method === 'PUT')!;
    expect(save.body).toEqual({
      fileId: CATALOG.fileId,
      sheet: 'Товары',
      columns: { name: 0, price: 1 },
    });
    expect(
      await screen.findByText('Таблица сохранена. Агент отвечает о ценах по ней.'),
    ).toBeVisible();
  });

  it('выбранная таблица: «Обновить сейчас» и «Отключить»; отказ сервера — понятный текст', async () => {
    const onSaved = vi.fn();
    let refresh = 0;
    stubFetch((call) => {
      if (call.path === '/api/integrations/google') return json(200, SHEETS);
      if (call.path === '/api/solutions/b1/worker/catalog/refresh') {
        refresh += 1;
        return refresh === 1
          ? json(200, { rows: 42, readAt: '2026-12-13T10:00:00.000Z' })
          : json(409, {
              error: {
                code: 'catalog_no_access',
                message: 'Нет доступа к этой таблице. Выберите её снова через «Выбрать таблицу».',
              },
            });
      }
      if (call.path === '/api/solutions/b1/worker/catalog' && call.method === 'DELETE')
        return json(200, { worker: view() });
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    render(<CatalogBlock id="b1" view={view({ catalog: CATALOG })} onSaved={onSaved} />);
    expect(screen.getByText('Таблица «Прайс», лист «Товары».')).toBeVisible();
    expect(screen.getByText('Название: A · Цена: B · Остаток: C')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Обновить сейчас' }));
    expect(await screen.findByText('Таблица прочитана заново: строк — 42.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Обновить сейчас' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет доступа к этой таблице.');

    fireEvent.click(screen.getByRole('button', { name: 'Отключить' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(view()));
  });
});
