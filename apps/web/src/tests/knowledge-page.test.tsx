import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { AgentFact } from '@/features/knowledge/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';

const fact = (id: string, text: string, extra: Partial<AgentFact> = {}): AgentFact => ({
  id,
  kind: 'fact',
  text,
  status: 'active',
  source: 'manual',
  replaces: null,
  createdAt: '2026-12-26T10:00:00.000Z',
  updatedAt: '2026-12-26T10:00:00.000Z',
  ...extra,
});

/** Сервер в памяти: факты одного агента. */
function stubServer(initial: AgentFact[], options: { closed?: boolean } = {}) {
  let facts = initial;
  const calls: Array<{ key: string; body: unknown }> = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api', '');
    const method = init.method ?? 'GET';
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const reply = (status: number, value?: unknown) =>
      new Response(value === undefined ? null : JSON.stringify(value), { status });
    const error = (status: number, code: string, message: string) =>
      reply(status, { error: { code, message } });
    if (path === '/solutions/b1') {
      return reply(200, {
        solution: { id: 'b1', type: 'customer_bot', kind: 'assistant', bot: { corrections: [] } },
        config: { knowledge: 'Маникюр — 2 200 ₽' },
        cases: [],
        versions: [],
      });
    }
    if (!path.startsWith('/solutions/b1/facts')) return error(404, 'not_found', path);
    if (options.closed) return error(503, 'feature_unavailable', 'Эта страница пока недоступна.');
    const [, id, decision] = path.replace('/solutions/b1/facts', '').split('/');
    if (method !== 'GET') calls.push({ key: `${method} ${id ?? ''}`, body });
    if (method === 'GET') return reply(200, { facts, limit: 200 });
    if (method === 'POST' && !id) {
      if (facts.some((item) => item.text === body!.text)) {
        return error(409, 'fact_exists', 'Агент это уже знает.');
      }
      const added = fact('f9', String(body!.text), { kind: body!.kind as AgentFact['kind'] });
      facts = [...facts, added];
      return reply(201, { fact: added });
    }
    const found = facts.find((item) => item.id === id)!;
    if (method === 'DELETE' || (decision && !body!.remember)) {
      facts = facts.filter((item) => item.id !== id);
      return reply(204);
    }
    const next = { ...found, status: 'active' as const, text: String(body!.text ?? found.text) };
    facts = facts
      .filter((item) => item.id !== found.replaces)
      .map((item) => (item.id === id ? next : item));
    return reply(200, { fact: next });
  });
  return { calls };
}

const section = (name: string) => screen.findByRole('region', { name });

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

describe('Что знает агент', () => {
  it('предложение: что агент говорит сейчас, «Запомнить» заменяет прежнее, «Нет» убирает', async () => {
    const { calls } = stubServer([
      fact('p1', 'Стрижка — 5 000', { status: 'proposed', source: 'draft_edit', replaces: 'f1' }),
      fact('p2', HOSTILE, { status: 'proposed', source: 'owner_reply' }),
      fact('f1', 'Стрижка — 4 500'),
    ]);
    renderRoute('/solutions/b1/knowledge');
    const offers = await section('Запомнить?');
    expect(within(offers).getByText('Сейчас агент говорит: Стрижка — 4 500')).toBeVisible();
    expect(within(offers).getByText(/из вашей правки черновика/)).toBeVisible();
    expect(within(offers).getByText(HOSTILE)).toBeVisible();
    fireEvent.click(within(offers).getAllByRole('button', { name: 'Запомнить' })[0]!);
    const facts = await section('Факты');
    await waitFor(() => expect(within(facts).getByText('Стрижка — 5 000')).toBeVisible());
    expect(screen.queryByText('Стрижка — 4 500')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Нет' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Запомнить?' })).toBeNull());
    expect(calls).toEqual([
      { key: 'POST p1', body: { remember: true } },
      { key: 'POST p2', body: { remember: false } },
    ]);
  });

  it('цена из настроек записи: вместо «Запомнить» — ссылка туда', async () => {
    stubServer([fact('p1', 'Стрижка — 5 000', { status: 'proposed', settings: 'price' })]);
    renderRoute('/solutions/b1/knowledge');
    const offers = await section('Запомнить?');
    expect(within(offers).getByRole('link', { name: 'Открыть настройки записи' })).toHaveAttribute(
      'href',
      '/solutions/b1#bookings',
    );
    expect(within(offers).queryByRole('button', { name: 'Запомнить' })).toBeNull();
    expect(within(offers).getByRole('button', { name: 'Нет' })).toBeVisible();
  });

  it('добавить правило, изменить и удалить; отказ сервера виден, текст не теряется', async () => {
    const { calls } = stubServer([fact('f1', 'Парковка во дворе')]);
    renderRoute('/solutions/b1/knowledge');
    const field = await screen.findByLabelText('Добавить');
    const submit = screen.getByRole('button', { name: 'Запомнить' });
    expect(submit).toBeDisabled();
    fireEvent.change(field, { target: { value: 'Парковка во дворе' } });
    fireEvent.click(submit);
    expect(await screen.findByText('Агент это уже знает.')).toBeVisible();
    expect(field).toHaveValue('Парковка во дворе');
    fireEvent.change(field, { target: { value: 'По субботам не записываем' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Правило' }));
    fireEvent.click(submit);
    expect(within(await section('Правила')).getByText('По субботам не записываем')).toBeVisible();
    expect(field).toHaveValue('');

    const facts = await section('Факты');
    fireEvent.click(within(facts).getByRole('button', { name: 'Изменить' }));
    fireEvent.change(within(facts).getByRole('textbox', { name: 'Изменить' }), {
      target: { value: 'Парковка платная' },
    });
    fireEvent.click(within(facts).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(within(facts).getByText('Парковка платная')).toBeVisible());
    fireEvent.click(within(facts).getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(screen.queryByText('Парковка платная')).toBeNull());
    expect(calls.slice(1)).toEqual([
      { key: 'POST ', body: { kind: 'rule', text: 'По субботам не записываем' } },
      { key: 'PUT f1', body: { text: 'Парковка платная' } },
      { key: 'DELETE f1', body: null },
    ]);
  });

  it('прежние «Знания» видны рядом; не открыто аккаунту — честная строка', async () => {
    stubServer([]);
    renderRoute('/solutions/b1/knowledge');
    expect(await screen.findByText('Маникюр — 2 200 ₽')).toBeVisible();
    cleanup();
    stubServer([], { closed: true });
    renderRoute('/solutions/b1/knowledge');
    expect(await screen.findByText('Эта страница пока недоступна.')).toBeVisible();
    expect(screen.queryByLabelText('Добавить')).toBeNull();
  });
});
