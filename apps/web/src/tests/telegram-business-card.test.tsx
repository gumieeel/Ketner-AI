import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import { TelegramBusinessCard } from '@/pages/solutions/telegram-business-card';
import { resetAuth, resetPreferences } from './test-utils';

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

function signIn(user: Record<string, unknown> = {}) {
  useAuth.setState({
    status: 'authenticated',
    token: 'mock-token',
    user: { id: 'u1', email: 'owner@example.com', name: 'Owner', ...user } as never,
  });
}

function renderCard() {
  return render(
    <MemoryRouter>
      <TelegramBusinessCard solutionId="b1" />
    </MemoryRouter>,
  );
}

const AGENTS = [
  { id: 'b1', name: 'Лиса' },
  { id: 'b2', name: 'Барбершоп' },
];

const connection = (extra: Record<string, unknown> = {}) => ({
  ref: 'ref1',
  status: 'connected',
  canReply: true,
  mode: 'draft',
  agent: { id: 'b2', name: 'Барбершоп' },
  problem: null,
  auto: { blocked: 'switched_off', approvedDrafts: 0, needed: 20 },
  connectedAt: '2026-12-18T10:00:00.000Z',
  ignoredChats: [],
  ...extra,
});

const card = (connections: unknown[]) => ({
  available: true,
  botUsername: 'ketner_bot',
  agents: AGENTS,
  connections,
});

describe('карточка «Мой Telegram» (Telegram Business)', () => {
  beforeEach(() => {
    resetAuth();
    resetPreferences();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('закрыто для аккаунта (503) или сервер без адреса (404) — карточки нет', async () => {
    signIn();
    for (const response of [
      () => json(503, { error: { code: 'feature_unavailable', message: '' } }),
      () => json(404, { error: { code: 'not_found', message: 'Not found' } }),
    ]) {
      const calls = stubFetch(response);
      const { container, unmount } = renderCard();
      await waitFor(() => expect(calls).toHaveLength(1));
      await waitFor(() =>
        expect(container.querySelector('[data-testid="telegram-business-card"]')).toBeNull(),
      );
      unmount();
    }
  });

  it('подключений нет: три шага с именем бота; Telegram не привязан — ссылка на настройки', async () => {
    signIn();
    stubFetch(() => json(200, card([])));
    const { unmount } = renderCard();
    expect(await screen.findByText(/«Настройки» → «Chat Automation»/)).toBeVisible();
    expect(
      screen.getByText('Добавьте бота @ketner_bot и разрешите ему отвечать на сообщения.'),
    ).toBeVisible();
    expect(screen.getByText(/Telegram Premium не нужен/)).toBeVisible();
    expect(screen.getByText(/кроме ваших контактов/)).toBeVisible();
    expect(screen.getByTestId('telegram-business-link')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Открыть настройки' })).toHaveAttribute(
      'href',
      '/settings',
    );
    unmount();

    // Telegram привязан — подсказки нет.
    signIn({ telegramChatId: 77 });
    renderCard();
    await screen.findByText(/«Настройки» → «Chat Automation»/);
    expect(screen.queryByTestId('telegram-business-link')).toBeNull();
  });

  it('отвечает другой агент → «Отвечать этим агентом»; «Выключить» и «Включить черновики»', async () => {
    signIn();
    let state = connection();
    const calls = stubFetch((call) => {
      if (call.method === 'PATCH') {
        state = {
          ...state,
          ...(call.body?.solutionId ? { agent: AGENTS[0]! } : {}),
          ...(call.body?.mode ? { mode: String(call.body.mode) } : {}),
        };
        return json(200, { ref: 'ref1', mode: state.mode, solutionId: 'b1' });
      }
      return json(200, card([state]));
    });
    renderCard();

    expect(
      await screen.findByText('В вашем личном Telegram отвечает агент «Барбершоп».'),
    ).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Отвечать этим агентом' }));
    expect(await screen.findByText(/отвечает этот агент — черновиками/)).toBeVisible();
    expect(screen.getByText(/клиенту он уходит только после «Отправить»/)).toBeVisible();
    const patches = () => calls.filter((call) => call.method === 'PATCH');
    expect(patches()[0]).toMatchObject({
      path: '/api/telegram-business/ref1',
      body: { solutionId: 'b1', mode: 'draft' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Выключить' }));
    expect(
      await screen.findByText(/выбран для вашего личного Telegram, но выключен/),
    ).toBeVisible();
    expect(patches()[1]?.body).toEqual({ mode: 'off' });

    fireEvent.click(screen.getByRole('button', { name: 'Включить черновики' }));
    expect(await screen.findByText('Черновики включены.')).toBeVisible();
    expect(patches()[2]?.body).toEqual({ mode: 'draft' });
  });

  it('что мешает отвечать: нет права — подсказка; не привязан — без кнопок, ссылка на настройки', async () => {
    signIn();
    stubFetch(() =>
      json(
        200,
        card([
          connection({ ref: 'ref1', canReply: false, problem: 'no_rights' }),
          connection({
            ref: 'ref2',
            status: 'pending_link',
            agent: null,
            problem: 'not_linked',
          }),
        ]),
      ),
    );
    renderCard();
    const [rights, pending] = await screen.findAllByTestId('telegram-business-connection');
    expect(within(rights!).getByRole('alert')).toHaveTextContent(/У бота нет права отвечать/);
    expect(within(pending!).getByRole('alert')).toHaveTextContent(/не нашёл аккаунт/);
    expect(within(pending!).queryByRole('button')).toBeNull();
    expect(within(pending!).getByRole('link', { name: 'Открыть настройки' })).toBeVisible();
  });

  it('«Сам»: меньше 20 черновиков — кнопка после галочки, с confirm; «Вернуть черновики»', async () => {
    signIn();
    let state = connection({
      agent: AGENTS[0],
      auto: { blocked: null, approvedDrafts: 3, needed: 20 },
    });
    const calls = stubFetch((call) => {
      if (call.method === 'PATCH') {
        state = { ...state, mode: String(call.body?.mode) };
        return json(200, { ref: 'ref1', mode: state.mode, solutionId: 'b1' });
      }
      return json(200, card([state]));
    });
    renderCard();

    const offer = await screen.findByTestId('telegram-business-auto');
    expect(within(offer).getByText('Черновиков отправлено без правок: 3 из 20.')).toBeVisible();
    expect(within(offer).getByText(/агент может ошибиться/)).toBeVisible();
    const turnOn = within(offer).getByRole('button', { name: 'Пусть отвечает сам' });
    expect(turnOn).toBeDisabled();
    fireEvent.click(within(offer).getByRole('checkbox', { name: /от моего имени без проверки/ }));
    fireEvent.click(turnOn);
    expect(await screen.findByText(/этот агент отвечает клиентам сам/)).toBeVisible();
    const patches = () => calls.filter((call) => call.method === 'PATCH');
    expect(patches()[0]?.body).toEqual({ mode: 'auto', confirm: true });
    expect(screen.queryByTestId('telegram-business-auto')).toBeNull();
    expect(screen.queryByText(/только после «Отправить»/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть черновики' }));
    expect(await screen.findByText('Готово: агент снова готовит черновики.')).toBeVisible();
    expect(patches()[1]?.body).toEqual({ mode: 'draft' });
    // Согласие — на один раз: галочка снова пустая.
    expect(await screen.findByRole('checkbox')).not.toBeChecked();
  });

  it('«Сам»: 20 черновиков — без галочки; что мешает; выключен в Ketner — не предлагается', async () => {
    signIn();
    const show = async (extra: Record<string, unknown>) => {
      const calls = stubFetch((call) =>
        call.method === 'PATCH'
          ? json(409, {
              error: { code: 'auto_owner_unseen', message: 'Ответьте кому-нибудь сами.' },
            })
          : json(200, card([connection({ agent: AGENTS[0], ...extra })])),
      );
      const view = renderCard();
      await screen.findByTestId('telegram-business-connection');
      return { calls, unmount: view.unmount };
    };

    const proven = await show({ auto: { blocked: null, approvedDrafts: 24, needed: 20 } });
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Пусть отвечает сам' }));
    // Отказ сервера — его текстом.
    expect(await screen.findByRole('alert')).toHaveTextContent('Ответьте кому-нибудь сами.');
    expect(proven.calls.find((call) => call.method === 'PATCH')?.body).toEqual({ mode: 'auto' });
    proven.unmount();

    const unseen = await show({ auto: { blocked: 'owner_unseen', approvedDrafts: 0, needed: 20 } });
    expect(screen.getByText(/Сначала ответьте любому клиенту сами/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Пусть отвечает сам' })).toBeNull();
    unseen.unmount();

    const off = await show({});
    expect(screen.queryByTestId('telegram-business-auto')).toBeNull();
    off.unmount();

    // Режим «Сам» остался, а выключатель Ketner выключен: агент готовит черновики — так и написано.
    await show({ mode: 'auto' });
    expect(screen.getByRole('alert')).toHaveTextContent(/сейчас выключены в Ketner/);
    expect(screen.getByText(/отвечает этот агент — черновиками/)).toBeVisible();
  });

  it('напоминания: переключатель агента; закрыто в Ketner, выключен или чужой агент — блока нет', async () => {
    signIn();
    const mine = { agent: AGENTS[0]!, followups: { available: true, enabled: false } };
    let state = connection(mine);
    const calls = stubFetch((call) => {
      if (call.method === 'PUT') {
        const { followups } = call.body as { followups: { enabled: boolean } };
        state = connection({
          ...mine,
          mode: state.mode,
          followups: { available: true, ...followups },
        });
        return json(200, {});
      }
      return json(200, card([state]));
    });
    const { unmount } = renderCard();
    const block = within(await screen.findByTestId('telegram-business-followups'));
    expect(block.getByText(/уйдёт оно после вашего «Отправить»/)).toBeVisible();
    fireEvent.click(block.getByRole('button', { name: 'Включить напоминания' }));
    expect(await screen.findByText('Напоминания включены.')).toBeVisible();
    const saved = calls.find((call) => call.method === 'PUT');
    expect(saved?.path).toBe('/api/solutions/b1/bot');
    expect(saved?.body).toEqual({ followups: { enabled: true } });
    fireEvent.click(await screen.findByRole('button', { name: 'Выключить напоминания' }));
    expect(await screen.findByText('Напоминания выключены.')).toBeVisible();
    unmount();

    // «Сам»: первое напоминание уйдёт без вопроса — так и сказано.
    state = connection({
      ...mine,
      mode: 'auto',
      auto: { blocked: null, approvedDrafts: 20, needed: 20 },
    });
    const auto = renderCard();
    expect(await screen.findByText(/один раз вежливо напомнит о себе сам/)).toBeVisible();
    auto.unmount();

    for (const hidden of [
      { ...mine, followups: { available: false, enabled: true } },
      { ...mine, followups: undefined },
      { ...mine, mode: 'off' },
      { ...mine, agent: AGENTS[1]! },
    ]) {
      state = connection(hidden);
      const view = renderCard();
      await screen.findByTestId('telegram-business-connection');
      expect(screen.queryByTestId('telegram-business-followups')).toBeNull();
      view.unmount();
    }
  });

  it('исключённые чаты: «Открыть в Telegram» по id и «Отвечать в этом чате»; ошибка сервера — его текстом', async () => {
    signIn();
    let ignored = [
      {
        chatId: 555,
        reason: 'personal',
        ignoredAt: '2026-12-18T11:00:00.000Z',
        hasConversation: false,
      },
      {
        chatId: 556,
        reason: 'owner',
        ignoredAt: '2026-12-18T12:00:00.000Z',
        hasConversation: true,
      },
    ];
    const calls = stubFetch((call) => {
      if (call.method === 'DELETE') {
        if (call.path.endsWith('/556')) {
          return json(404, {
            error: { code: 'chat_not_found', message: 'Чат не найден среди исключённых.' },
          });
        }
        ignored = ignored.filter((chat) => !call.path.endsWith(`/${chat.chatId}`));
        return json(200, { ok: true });
      }
      return json(200, card([connection({ agent: AGENTS[0], ignoredChats: ignored })]));
    });
    renderCard();

    const list = await screen.findByTestId('telegram-business-ignored');
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText(/Похоже на личную переписку/)).toBeVisible();
    expect(within(rows[1]!).getByText(/Вы попросили не отвечать/)).toBeVisible();
    expect(within(rows[0]!).getByRole('link', { name: 'Открыть в Telegram' })).toHaveAttribute(
      'href',
      'tg://user?id=555',
    );

    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Отвечать в этом чате' }));
    expect(await screen.findByText('Готово: агент снова отвечает в этом чате.')).toBeVisible();
    expect(calls.find((call) => call.method === 'DELETE')?.path).toBe(
      '/api/telegram-business/ref1/ignored/555',
    );
    await waitFor(() =>
      expect(
        within(screen.getByTestId('telegram-business-ignored')).getAllByRole('listitem'),
      ).toHaveLength(1),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Отвечать в этом чате' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Чат не найден среди исключённых.');
  });
});
