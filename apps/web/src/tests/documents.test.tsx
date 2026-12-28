import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import { fieldNames, type TemplateList } from '@/features/documents/api';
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

function stubServer(first: TemplateList, closed = false) {
  const calls: Array<{ key: string; body: unknown }> = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    const key = `${init.method ?? 'GET'} ${pathname.replace(/^\/api/, '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ key, body });
    if (closed) return json(503, { error: { code: 'feature_unavailable', message: '' } });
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
