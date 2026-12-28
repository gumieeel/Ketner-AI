import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { Paper } from '@/features/papers/api';
import { isBlank, preparePaper, type PaperTools } from '@/features/papers/prepare';
import type { PdfJsLike } from '@/features/study/pdf';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const JPEG = 'data:image/jpeg;base64,/9j/AAAA';
const file = (name: string, type: string) => new File(['x'], name, { type });
const pdfOf = (pages: string[]): PdfJsLike => ({
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: pages.length,
      getPage: async (number: number) => ({
        number,
        getTextContent: async () => ({ items: [{ str: pages[number - 1]! }] }),
        cleanup: () => undefined,
      }),
    }),
    destroy: async () => undefined,
  }),
});
const tools = (change: Partial<PaperTools> = {}): PaperTools => ({
  pdfjs: async () => pdfOf(['']),
  photo: async () => JPEG,
  page: async () => JPEG,
  ...change,
});

describe('подготовка файла', () => {
  const pdf = file('счёт.pdf', 'application/pdf');
  it('фото — картинками, PDF с текстом — текстом, скан — страницами', async () => {
    expect(await preparePaper([file('a.png', 'image/png')], tools())).toEqual({
      ok: true,
      upload: { images: [JPEG] },
    });
    const text = 'Счёт на оплату № 118 от 12 января 2027 г. Итого 184 000 тенге';
    expect(await preparePaper([pdf], tools({ pdfjs: async () => pdfOf([text]) }))).toEqual({
      ok: true,
      upload: { text, cut: false },
    });
    const long = await preparePaper(
      [pdf],
      tools({ pdfjs: async () => pdfOf(Array(25).fill(text)) }),
    );
    expect(long).toMatchObject({ ok: true, upload: { cut: true } });
    expect(await preparePaper([pdf], tools({ pdfjs: async () => pdfOf(['', '']) }))).toEqual({
      ok: true,
      upload: { images: [JPEG, JPEG] },
    });
  });

  it('понятный отказ: много страниц, пусто, пароль, не тот файл', async () => {
    const problem = async (files: File[], change: Partial<PaperTools> = {}) => {
      const result = await preparePaper(files, tools(change));
      return result.ok ? null : result.problem;
    };
    expect(await problem([pdf], { pdfjs: async () => pdfOf(Array(6).fill('')) })).toBe('pages');
    expect(await problem([pdf], { page: async () => null })).toBe('blank');
    expect(await problem([file('a.docx', 'application/x')], { photo: async () => null })).toBe(
      'type',
    );
    expect(await problem([pdf, file('a.png', 'image/png')])).toBe('type');
    const locked = {
      getDocument: () => ({
        promise: Promise.reject(Object.assign(new Error(), { name: 'PasswordException' })),
        destroy: async () => undefined,
      }),
    } as unknown as PdfJsLike;
    expect(await problem([pdf], { pdfjs: async () => locked })).toBe('locked');
  });

  it('пустая страница — одного цвета', () => {
    const pixels = new Uint8ClampedArray(400).fill(255);
    expect(isBlank(pixels)).toBe(true);
    pixels.set([0, 0, 0, 255], 200);
    expect(isBlank(pixels)).toBe(false);
  });
});

const HOSTILE = '<img src=x onerror=alert(1)>';
const paper = (extra: Partial<Paper> = {}): Paper => ({
  id: 'bd1',
  kind: 'invoice',
  counterparty: HOSTILE,
  number: '118',
  docDate: '2027-01-12',
  dueOn: '2027-01-20',
  amount: 184_000,
  currency: 'KZT',
  category: 'goods',
  items: [{ name: 'Плитка', sum: 154_000 }],
  unsure: ['amount'],
  source: 'telegram',
  deal: null,
  recorded: false,
  dismissed: false,
  twin: false,
  createdAt: '2027-01-12T10:00:00.000Z',
  ...extra,
});

function stubServer(papers: Paper[]) {
  const calls: Array<{ key: string; body: unknown }> = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    const key = `${init.method ?? 'GET'} ${pathname.replace(/^\/api/, '')}`;
    calls.push({ key, body: init.body ? JSON.parse(String(init.body)) : null });
    if (key === 'GET /ledger') {
      return json(200, {
        currency: 'KZT',
        today: '2027-01-13',
        from: '2027-01-01',
        to: '2027-01-13',
        entries: [],
        cut: false,
        totals: [],
        categories: [],
        previous: [],
      });
    }
    if (key === 'GET /papers') return json(200, { currency: 'KZT', today: '2027-01-13', papers });
    if (key.includes(' /papers/')) return json(200, { paper: papers[0] });
    return json(404, { error: { code: 'not_found', message: key } });
  });
  return calls;
}

describe('Чеки и документы', () => {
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

  it('сверить сумму и записать расход: сначала поля, потом запись', async () => {
    const calls = stubServer([paper()]);
    renderRoute('/money');
    const list = await screen.findByRole('list', { name: 'Чеки и документы' });
    expect(list).toHaveTextContent(HOSTILE);
    expect(list).toHaveTextContent('проверьте поля');
    fireEvent.click(within(list).getByRole('button'));

    const dialog = await screen.findByRole('dialog', { name: 'Счёт' });
    const amount = within(dialog).getByLabelText('Сумма — проверьте');
    fireEvent.change(amount, { target: { value: '148 000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Записать расход' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const changes = calls.filter(({ key }) => !key.startsWith('GET'));
    expect(changes.map(({ key }) => key)).toEqual([
      'PATCH /papers/bd1',
      'POST /papers/bd1/expense',
    ]);
    expect(changes[0]!.body).toEqual({
      fields: {
        kind: 'invoice',
        counterparty: HOSTILE,
        number: '118',
        docDate: '2027-01-12',
        dueOn: '2027-01-20',
        amount: 148_000,
        currency: 'KZT',
        category: 'goods',
      },
    });
    expect(calls.filter(({ key }) => key === 'GET /ledger')).toHaveLength(2);
  });

  it('записанный — только смотреть; договор — без расхода', async () => {
    stubServer([paper({ recorded: true, unsure: [] }), paper({ id: 'bd2', kind: 'contract' })]);
    renderRoute('/money');
    const list = await screen.findByRole('list', { name: 'Чеки и документы' });
    const [recorded, contract] = within(list).getAllByRole('button');
    fireEvent.click(recorded!);
    let dialog = await screen.findByRole('dialog', { name: 'Счёт' });
    expect(within(dialog).getByLabelText('Сумма')).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'Сохранить' })).toBeNull();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(contract!);
    dialog = await screen.findByRole('dialog', { name: 'Договор' });
    expect(within(dialog).queryByRole('button', { name: 'Записать расход' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeEnabled();
  });
});
