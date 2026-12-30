import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import {
  fieldNames,
  type BusinessFile,
  type OwnerDocument,
  type TemplateList,
} from '@/features/documents/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';
const TEXT = `Заказчик: ______, ИИН 790305300456. ${HOSTILE}`;
const list = (body: string | null = null): TemplateList => ({
  business: { name: 'Окна Плюс', details: '+7 700 000-00-00' },
  ownFields: ['клиент', 'позиции', 'итого'],
  templates: [
    { kind: 'invoice', body: null, fields: [] },
    { kind: 'act', body: null, fields: [] },
    { kind: 'contract', body, fields: [] },
  ],
});

function stubServer(first: TemplateList, closed = false, documents: OwnerDocument[] = []) {
  let files: BusinessFile[] = [];
  const calls: Array<{ key: string; body: unknown }> = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    const key = `${init.method ?? 'GET'} ${pathname.replace(/^\/api/, '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ key, body });
    if (closed) return json(503, { error: { code: 'feature_unavailable', message: '' } });
    if (key === 'GET /business-files') return json(200, { files });
    if (key === 'POST /business-files') {
      const createdAt = '2027-01-13T10:00:00.000Z';
      const file = { id: 'fl1', name: body.name, forCustomers: false, createdAt };
      const duplicate = files.length > 0;
      if (!duplicate) files = [file];
      return json(duplicate ? 200 : 201, { file, duplicate });
    }
    if (key === 'PATCH /business-files/fl1') {
      files = [{ ...files[0]!, forCustomers: body.forCustomers }];
      return json(200, { file: files[0] });
    }
    if (key === 'DELETE /business-files/fl1') {
      files = [];
      return json(200, { ok: true });
    }
    if (key === 'GET /documents') return json(200, { documents });
    if (key === 'PATCH /documents/od1') {
      documents = [
        { ...documents[0]!, customer: body.customer, lines: body.lines, amount: 150_000 },
      ];
      return json(200, { document: documents[0] });
    }
    if (key === 'POST /documents/od1/approve') {
      const link = 'https://ketner.test/d/secret';
      return json(200, { document: { ...documents[0]!, ready: true, link, day: '2027-01-13' } });
    }
    if (key === 'DELETE /documents/od1/link') {
      return json(200, { document: { ...documents[0]!, ready: true, link: null } });
    }
    if (key === 'DELETE /documents/od1' || key === 'DELETE /documents/od1/customer') {
      documents = [];
      return json(200, { ok: true });
    }
    if (key === 'GET /document-templates') return json(200, first);
    if (key === 'POST /document-templates/fields') {
      return json(200, {
        text: TEXT,
        found: [
          { from: 10, to: 16, field: 'клиент' },
          { from: 22, to: 34, field: 'ИИН клиента' },
        ],
        cut: false,
      });
    }
    if (key === 'PUT /document-templates/contract') return json(200, list(body.body));
    if (key === 'DELETE /document-templates/contract') return json(200, list());
    if (key === 'PUT /business-card') return json(200, { ...first, business: body });
    return json(404, { error: { code: 'not_found', message: key } });
  });
  return calls;
}

const invoice = (change: Partial<OwnerDocument> = {}): OwnerDocument => ({
  id: 'od1',
  kind: 'invoice',
  number: '2',
  customer: HOSTILE,
  ready: false,
  lines: [{ title: 'Окно', qty: 3, unit: 'шт', price: 45_000, discount: 0, total: 135_000 }],
  amount: 135_000,
  currency: 'KZT',
  day: null,
  dueOn: null,
  own: true,
  fields: [{ key: 'адрес объекта', name: 'Адрес объекта', value: '' }],
  link: null,
  linkUntil: null,
  viewedAt: null,
  createdAt: '2027-01-13T10:00:00.000Z',
  ...change,
});

describe('Документы', () => {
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

  it('свой договор: найти поля, вернуть лишнее, сохранить', async () => {
    const calls = stubServer(list());
    renderRoute('/documents');
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить свой: Договор' }));
    const dialog = await screen.findByRole('dialog', { name: 'Договор' });
    const text = within(dialog).getByLabelText('Текст документа');
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    fireEvent.change(text, { target: { value: TEXT } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Найти поля' }));
    await waitFor(() =>
      expect(text).toHaveValue(`Заказчик: {{клиент}}, ИИН {{ИИН клиента}}. ${HOSTILE}`),
    );
    expect(dialog).toHaveTextContent('Бот спросит у вас: ИИН клиента.');
    expect(dialog.querySelector('img')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Вернуть: ИИН клиента' }));
    const kept = `Заказчик: {{клиент}}, ИИН 790305300456. ${HOSTILE}`;
    expect(text).toHaveValue(kept);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.at(-1)).toEqual({ key: 'PUT /document-templates/contract', body: { body: kept } });
    expect(screen.getByRole('button', { name: 'Изменить: Договор' })).toBeInTheDocument();
  });

  it('правка руками: поле вставляется, предложения ИИ уходят; договор можно убрать', async () => {
    const calls = stubServer(list('Стороны: {{lines}}'));
    renderRoute('/documents');
    fireEvent.click(await screen.findByRole('button', { name: 'Изменить: Договор' }));
    const dialog = await screen.findByRole('dialog', { name: 'Договор' });
    const text = within(dialog).getByLabelText<HTMLTextAreaElement>('Текст документа');
    expect(text).toHaveValue('Стороны: {{позиции}}');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Найти поля' }));
    await within(dialog).findByText('Что станет полем');
    text.setSelectionRange(0, 0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'итого' }));
    expect(text.value.startsWith('{{итого}}Заказчик')).toBe(true);
    expect(within(dialog).queryByText('Что станет полем')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Убрать' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.at(-1)!.key).toBe('DELETE /document-templates/contract');
  });

  it('документ: правка по полям сохраняется до «Готово», потом ссылка', async () => {
    const calls = stubServer(list(), false, [invoice()]);
    renderRoute('/documents');
    const items = await screen.findByRole('list', { name: 'Для клиентов' });
    expect(items).toHaveTextContent(`Счёт № 2 · ${HOSTILE}черновик`);
    fireEvent.click(within(items).getByRole('button'));
    const dialog = await screen.findByRole('dialog', { name: 'Счёт № 2' });
    const price = within(dialog).getByLabelText('Цена');
    fireEvent.change(price, { target: { value: 'много' } });
    expect(within(dialog).getByRole('button', { name: 'Готово' })).toBeDisabled();
    expect(dialog).not.toHaveTextContent('135 000');
    fireEvent.change(price, { target: { value: '50 000' } });
    fireEvent.change(within(dialog).getByLabelText('Адрес объекта'), {
      target: { value: 'Абая 1' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Готово' }));
    expect(await within(dialog).findByText('https://ketner.test/d/secret')).toBeInTheDocument();
    const changes = calls.filter(({ key }) => !key.startsWith('GET'));
    expect(changes.map(({ key }) => key)).toEqual([
      'PATCH /documents/od1',
      'POST /documents/od1/approve',
    ]);
    expect(changes[0]!.body).toEqual({
      customer: HOSTILE,
      lines: [{ title: 'Окно', qty: 3, unit: 'шт', price: 50_000, discount: 0 }],
      fields: { 'адрес объекта': 'Абая 1' },
    });
    expect(items).toHaveTextContent('готов 13 янв');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть ссылку' }));
    expect(await within(dialog).findByRole('button', { name: 'Новая ссылка' })).toBeEnabled();
  });

  it('позицию можно добавить и убрать; ненужный черновик исчезает', async () => {
    stubServer(list(), false, [invoice()]);
    renderRoute('/documents');
    const items = await screen.findByRole('list', { name: 'Для клиентов' });
    fireEvent.click(within(items).getByRole('button'));
    const dialog = await screen.findByRole('dialog', { name: 'Счёт № 2' });
    expect(within(dialog).queryByRole('button', { name: /Убрать позицию/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить позицию' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Проверьте количество');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Убрать позицию 1' }));
    expect(within(dialog).getByLabelText('Название')).toHaveValue('');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Убрать' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText(/Пока пусто/)).toBeInTheDocument();
  });

  it('клиента можно стереть только из готового документа: черновик просто убирают', async () => {
    const calls = stubServer(list(), false, [invoice({ ready: true, day: '2027-01-13' })]);
    renderRoute('/documents');
    const items = await screen.findByRole('list', { name: 'Для клиентов' });
    fireEvent.click(within(items).getByRole('button'));
    const dialog = await screen.findByRole('dialog', { name: 'Счёт № 2' });
    expect(within(dialog).queryByRole('button', { name: 'Убрать' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Стереть данные клиента' }));
    expect(dialog).toHaveTextContent('сначала скачайте');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Стереть навсегда' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.some(({ key }) => key === 'DELETE /documents/od1/customer')).toBe(true);
    expect(await screen.findByText(/Пока пусто/)).toBeInTheDocument();
  });

  it('документ для ответов: уходит текст по частям, повтор и чужой формат объясняем, убрать', async () => {
    const calls = stubServer(list());
    renderRoute('/documents');
    await screen.findByRole('heading', { name: 'Документы для ответов' });
    const input = screen.getByLabelText('Загрузить документ', { selector: 'input' });
    const pick = (name: string) =>
      fireEvent.change(input, { target: { files: [new File(['Возврат — 14 дней'], name)] } });
    pick('Регламент.exe');
    expect(await screen.findByText(/Этот формат не поддерживается/)).toBeInTheDocument();
    pick('Регламент.txt');
    expect(await screen.findByText('Готово. Можно спрашивать бота.')).toBeInTheDocument();
    const sent = calls.find(({ key }) => key === 'POST /business-files')!.body;
    expect(sent).toMatchObject({
      name: 'Регламент.txt',
      format: 'txt',
      sections: [{ text: 'Возврат — 14 дней' }],
    });
    const items = screen.getByRole('list', { name: 'Документы для ответов' });
    expect(items).toHaveTextContent('Регламент.txtдобавлен 13 янв');
    pick('Копия.txt');
    expect(await screen.findByText('Такой документ уже есть.')).toBeInTheDocument();
    const open = within(items).getByRole('checkbox', {
      name: 'Отвечать по нему клиентам: Регламент.txt',
    });
    expect(open).not.toBeChecked();
    fireEvent.click(open);
    await waitFor(() => expect(open).toBeChecked());
    expect(calls.find(({ key }) => key.startsWith('PATCH'))!.body).toEqual({ forCustomers: true });
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(within(items).getByRole('button', { name: 'Убрать: Регламент.txt' }));
    await waitFor(() => expect(screen.queryByText('Регламент.txt')).toBeNull());
  });

  it('реквизиты сохраняются; закрытая функция — понятно', async () => {
    const calls = stubServer(list());
    const view = renderRoute('/documents');
    const form = await screen.findByRole('form', { name: 'Ваш бизнес' });
    fireEvent.change(within(form).getByLabelText('Название'), { target: { value: ' ИП Пример ' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Сохранить' }));
    expect(await within(form).findByText('Сохранено')).toBeInTheDocument();
    expect(calls.at(-1)!.body).toEqual({ name: 'ИП Пример', details: '+7 700 000-00-00' });
    view.unmount();
    stubServer(list(), true);
    renderRoute('/documents');
    expect(await screen.findByText('«Документы» пока недоступны.')).toBeInTheDocument();
  });

  it('имена полей — без повторов', () => {
    expect(fieldNames('{{Клиент}} {{ клиент }} {{lines}} {{адрес  объекта}} {{')).toEqual([
      'клиент',
      'позиции',
      'адрес объекта',
    ]);
  });
});
