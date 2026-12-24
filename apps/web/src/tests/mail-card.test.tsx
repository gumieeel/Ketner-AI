import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { MailAccountView, MailCardState } from '@/features/mail/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const account = (extra: Partial<MailAccountView> = {}): MailAccountView => ({
  id: 'ma1',
  provider: 'gmail',
  address: 'owner@gmail.com',
  status: 'connected',
  lastErrorCode: null,
  lastOkAt: '2026-12-23T10:00:00.000Z',
  agent: null,
  ...extra,
});
const mailState = (extra: Partial<MailCardState> = {}): MailCardState => ({
  available: true,
  hasTier: true,
  max: 3,
  agents: [
    { id: 'b1', name: 'Салон «Лиса»' },
    { id: 'b2', name: 'Магазин' },
  ],
  accounts: [],
  leftover: 0,
  digest: { hour: 8, timeZone: 'Asia/Almaty', telegram: true },
  style: { note: '', samples: [] },
  ...extra,
});

/** Пустая лента и почта; `respond` — ответ на действие с ящиком (может поменять состояние). */
function server(state: MailCardState | null, respond?: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    if (!url.pathname.startsWith('/api/mail-accounts')) {
      return json(200, {
        items: [],
        counts: { draft: 0, booking: 0, followup: 0, reply: 0, lead: 0 },
        truncated: false,
      });
    }
    const call = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname.replace('/api/mail-accounts', ''),
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    if (!state) return json(503, { error: { code: 'feature_unavailable', message: '' } });
    if (call.method === 'GET') return json(200, state);
    return respond?.(call) ?? json(500, {});
  });
  return calls;
}

const mail = () => screen.findByRole('region', { name: 'Почта' });
const actions = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');

describe('«Почта» на странице «Входящие» (docs/PRODUCT_V2.md, 2.3)', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: {
        id: 'u1',
        email: 'owner@example.com',
        name: 'Owner',
        plan: 'credits',
        createdAt: '2026-01-01T00:00:00.000Z',
      } as never,
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setSiteFeatures(null);
  });

  it('почта закрыта для аккаунта — карточки нет, лента на месте', async () => {
    const calls = server(null);
    renderRoute('/inbox');
    await screen.findByText('Ничего не ждёт вашего решения');
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.queryByRole('region', { name: 'Почта' })).toBeNull();
  });

  it('подключение: шаги выбранного сервиса, отказ объяснён и форма остаётся, потом ящик в списке', async () => {
    const state = mailState();
    let refuse = true;
    const calls = server(state, () => {
      if (refuse) {
        return json(422, {
          error: { code: 'mail_auth_failed', message: 'Почтовый сервис не принял вход.' },
        });
      }
      state.accounts = [account({ provider: 'yandex', address: 'salon@yandex.ru' })];
      return json(201, state.accounts[0]);
    });
    renderRoute('/inbox');
    const region = within(await mail());
    fireEvent.click(region.getByRole('button', { name: 'Подключить почту' }));
    expect(
      region.getByRole('link', { name: 'Откройте страницу паролей приложений' }),
    ).toHaveAttribute('href', 'https://myaccount.google.com/apppasswords');
    fireEvent.change(region.getByLabelText('Почтовый сервис'), { target: { value: 'yandex' } });
    expect(region.getByText(/2–3 часа/)).toBeVisible();
    const password = region.getByLabelText('Пароль приложения');
    expect(password).toHaveAttribute('type', 'password');
    const submit = region.getByRole('button', { name: 'Проверить и подключить' });
    expect(submit).toBeDisabled();
    fireEvent.change(region.getByLabelText('Адрес почты'), {
      target: { value: 'salon@yandex.ru' },
    });
    fireEvent.change(password, { target: { value: 'abcdabcdabcdabcd' } });
    fireEvent.click(submit);
    expect(await region.findByRole('alert')).toHaveTextContent('Почтовый сервис не принял вход.');
    expect(actions(calls)[0]).toEqual({
      method: 'POST',
      path: '',
      body: {
        provider: 'yandex',
        address: 'salon@yandex.ru',
        password: 'abcdabcdabcdabcd',
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    });

    refuse = false;
    fireEvent.click(region.getByRole('button', { name: 'Проверить и подключить' }));
    expect(await region.findByText('Почта подключена.')).toBeVisible();
    expect(await region.findByRole('group', { name: 'salon@yandex.ru' })).toBeVisible();
    await waitFor(() => expect(region.queryByLabelText('Пароль приложения')).toBeNull());
  });

  it('пароль перестал подходить: новый пароль для того же ящика', async () => {
    const state = mailState({
      accounts: [account({ status: 'auth_failed', lastErrorCode: 'auth' })],
    });
    const calls = server(state, () => {
      state.accounts = [account()];
      return json(201, state.accounts[0]);
    });
    renderRoute('/inbox');
    const region = within(await mail());
    expect(region.getByRole('alert')).toHaveTextContent('больше не принимает пароль');
    fireEvent.click(region.getByRole('button', { name: 'Новый пароль приложения' }));
    expect(region.getByLabelText('Адрес почты')).toBeDisabled();
    fireEvent.change(region.getByLabelText('Пароль приложения'), {
      target: { value: 'abcd abcd abcd abcd' },
    });
    fireEvent.click(region.getByRole('button', { name: 'Проверить и сохранить' }));
    expect(await region.findByText(/Новый пароль подошёл/)).toBeVisible();
    expect(actions(calls)[0]!.body).toMatchObject({
      provider: 'gmail',
      address: 'owner@gmail.com',
    });
  });

  it('агент ящика и отключение с подтверждением', async () => {
    const state = mailState({ accounts: [account()] });
    const calls = server(state, (call) => {
      if (call.method === 'DELETE') {
        state.accounts = [];
        return json(200, { ok: true });
      }
      state.accounts = [account({ agent: { id: 'b2', name: 'Магазин' } })];
      return json(200, state.accounts[0]);
    });
    renderRoute('/inbox');
    const region = within(await mail());
    const agent = region.getByLabelText('Чьими данными писать черновики');
    expect(agent).toHaveValue('');
    fireEvent.change(agent, { target: { value: 'b2' } });
    await waitFor(() => expect(agent).toHaveValue('b2'));
    await waitFor(() => expect(agent).toBeEnabled());

    fireEvent.click(region.getByRole('button', { name: 'Отключить' }));
    expect(actions(calls)).toHaveLength(1);
    fireEvent.click(region.getByRole('button', { name: 'Отключить почту' }));
    expect(await region.findByText('Почта отключена, пароль стёрт.')).toBeVisible();
    await waitFor(() => expect(region.queryByRole('group')).toBeNull());
    expect(actions(calls)).toEqual([
      { method: 'PATCH', path: '/ma1', body: { solutionId: 'b2' } },
      { method: 'DELETE', path: '/ma1', body: null },
    ]);
  });

  it('письма отключённых ящиков удаляются после подтверждения, даже когда ящиков не осталось', async () => {
    const state = mailState({ leftover: 12 });
    const calls = server(state, () => {
      state.leftover = 0;
      return json(200, { erased: 12 });
    });
    renderRoute('/inbox');
    const region = within(await mail());
    expect(region.getByText('Писем от отключённых ящиков: 12.')).toBeVisible();
    fireEvent.click(region.getByRole('button', { name: 'Удалить письма' }));
    expect(region.getByText(/Вернуть их нельзя/)).toBeVisible();
    fireEvent.click(region.getByRole('button', { name: 'Отмена' }));
    expect(actions(calls)).toEqual([]);
    fireEvent.click(region.getByRole('button', { name: 'Удалить письма' }));
    fireEvent.click(region.getByRole('button', { name: 'Удалить навсегда' }));
    expect(await region.findByText('Письма удалены из Ketner.')).toBeVisible();
    await waitFor(() => expect(region.queryByText(/отключённых ящиков/)).toBeNull());
    expect(actions(calls)).toEqual([{ method: 'DELETE', path: '/letters', body: null }]);
  });

  it('утренняя сводка: час, выключение, Telegram не привязан', async () => {
    const state = mailState({ accounts: [account()] });
    const calls = server(state, (call) => {
      state.digest = { ...state.digest, hour: call.body!.hour as number | null, telegram: false };
      return json(200, state.digest);
    });
    renderRoute('/inbox');
    const region = within(await mail());
    const hour = region.getByLabelText('Утренняя сводка в боте Ketner');
    expect(hour).toHaveValue('8');
    expect(hour).toHaveAccessibleDescription(/Asia\/Almaty/);
    expect(region.queryByRole('link', { name: 'Привязать в настройках' })).toBeNull();
    fireEvent.change(hour, { target: { value: '7' } });
    expect(await region.findByText(/^Сохранено\. Час/)).toBeVisible();
    expect(region.getByRole('link', { name: 'Привязать в настройках' })).toHaveAttribute(
      'href',
      '/settings',
    );
    await waitFor(() => expect(hour).toBeEnabled());
    fireEvent.change(hour, { target: { value: '' } });
    expect(await region.findByText(/Сводка больше не приходит/)).toBeVisible();
    await waitFor(() => expect(hour).toHaveValue(''));
    expect(region.queryByRole('link', { name: 'Привязать в настройках' })).toBeNull();
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    expect(actions(calls)).toEqual([
      { method: 'PUT', path: '/digest', body: { hour: 7, timeZone } },
      { method: 'PUT', path: '/digest', body: { hour: null, timeZone } },
    ]);
  });

  it('состояния ящика и предел; без тарифа — предупреждение', async () => {
    server(
      mailState({
        max: 3,
        hasTier: false,
        accounts: [
          account({ id: 'm1', address: 'a@gmail.com', lastErrorCode: 'daily_limit' }),
          account({ id: 'm2', address: 'b@gmail.com', lastErrorCode: 'timeout' }),
          account({ id: 'm3', address: 'c@gmail.com', lastOkAt: null }),
        ],
      }),
    );
    renderRoute('/inbox');
    const region = within(await mail());
    const box = (name: string) => within(region.getByRole('group', { name }));
    expect(box('a@gmail.com').getByText(/предел на день/)).toBeVisible();
    expect(box('b@gmail.com').getByText(/попробует снова/)).toBeVisible();
    expect(box('c@gmail.com').getByText(/Первые письма появятся/)).toBeVisible();
    expect(region.getByRole('alert')).toHaveTextContent('Без тарифа');
    expect(region.queryByRole('button', { name: /Подключить/ })).toBeNull();
  });

  it('как вы пишете: заметка и письма сохраняются, пустые поля не уходят, потом их можно стереть', async () => {
    const state = mailState({ accounts: [account()] });
    const calls = server(state, (call) => {
      state.style = call.body as unknown as MailCardState['style'];
      return json(200, state.style);
    });
    renderRoute('/inbox');
    const card = within(await mail());
    fireEvent.click(card.getByRole('button', { name: 'Показать свои письма' }));
    fireEvent.change(card.getByLabelText('Заметка для Ketner'), { target: { value: 'Коротко' } });
    fireEvent.change(card.getByLabelText('Ваше письмо 1'), { target: { value: 'Добрый день!' } });
    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(card.getByRole('button', { name: 'Добавить ещё письмо' }));
    }
    expect(card.queryByRole('button', { name: 'Добавить ещё письмо' })).toBeNull();
    fireEvent.click(card.getByRole('button', { name: 'Сохранить' }));
    await card.findByText('Сохранено. Действует для новых черновиков.');
    expect(actions(calls)).toEqual([
      { method: 'PUT', path: '/style', body: { note: 'Коротко', samples: ['Добрый день!'] } },
    ]);
    await card.findByText('Черновики пишутся в вашей манере. Примеров писем: 1.');

    fireEvent.click(card.getByRole('button', { name: 'Изменить' }));
    expect(card.getByLabelText('Ваше письмо 1')).toHaveValue('Добрый день!');
    fireEvent.change(card.getByLabelText('Заметка для Ketner'), { target: { value: '' } });
    fireEvent.change(card.getByLabelText('Ваше письмо 1'), { target: { value: ' ' } });
    fireEvent.click(card.getByRole('button', { name: 'Сохранить' }));
    await card.findByText('Примеры стёрты. Черновики снова пишутся в обычном тоне.');
    expect(actions(calls)[1]!.body).toEqual({ note: '', samples: [] });
  });
});
