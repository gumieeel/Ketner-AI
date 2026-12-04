import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramChannelCard } from '@/pages/solutions/telegram-channel-card';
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

const BASE = '/api/solutions/b1/channels/telegram';
const DISCONNECTED = { status: 'disconnected', channel: null };
const channel = (status: string, lastErrorCode: string | null = null) => ({
  status,
  channel: {
    id: 'tgc_1',
    username: 'shop_bot',
    link: 'https://t.me/shop_bot',
    status,
    lastErrorCode,
    lastOkAt: '2026-12-03T10:00:00.000Z',
    connectedAt: '2026-12-03T09:00:00.000Z',
  },
});

describe('карточка «Ваш бот в Telegram»', () => {
  beforeEach(() => {
    resetAuth();
    resetPreferences();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('канал закрыт для аккаунта (503) или сервер без канала (404) — карточки нет', async () => {
    for (const response of [
      () => json(503, { error: { code: 'feature_unavailable', message: '' } }),
      () => json(404, { error: { code: 'not_found', message: 'Not found' } }),
    ]) {
      stubFetch(response);
      const onAvailable = vi.fn();
      const { container, unmount } = render(
        <TelegramChannelCard solutionId="b1" onAvailable={onAvailable} />,
      );
      await waitFor(() => expect(onAvailable).toHaveBeenCalledWith(false));
      expect(container.querySelector('[data-testid="telegram-channel-card"]')).toBeNull();
      unmount();
    }
  });

  it('подключение: шаги BotFather, токен уходит только на сервер, карточка бота; отключение', async () => {
    let state: unknown = DISCONNECTED;
    const calls = stubFetch((call) => {
      if (call.method === 'POST') state = channel('connected');
      if (call.method === 'DELETE') state = DISCONNECTED;
      return json(call.method === 'POST' ? 201 : 200, state);
    });
    render(<TelegramChannelCard solutionId="b1" />);

    expect(await screen.findByText(/Откройте @BotFather/)).toBeVisible();
    const input = screen.getByLabelText('Токен бота');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveAttribute('autocomplete', 'off');
    const connect = screen.getByRole('button', { name: 'Подключить' });
    expect(connect).toBeDisabled();
    fireEvent.change(input, {
      target: { value: '  123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawA ' },
    });
    fireEvent.click(connect);

    expect(await screen.findByText('@shop_bot отвечает клиентам')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Открыть @shop_bot' })).toHaveAttribute(
      'href',
      'https://t.me/shop_bot',
    );
    expect(screen.getByRole('status')).toHaveTextContent(/Бот @shop_bot подключён/);
    const post = calls.find((call) => call.method === 'POST')!;
    expect(post.path).toBe(BASE);
    expect(post.body).toEqual({ token: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawA' });
    expect(screen.queryByLabelText('Токен бота')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Отключить' }));
    expect(await screen.findByText(/Бот отключён/)).toBeVisible();
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: BASE });
    expect(screen.getByLabelText('Токен бота')).toHaveValue('');
  });

  it('канал выключен, бот ещё подключён: предупреждение и «Отключить», без формы и «Подключить снова»', async () => {
    let state: unknown = { ...channel('connected'), available: false };
    const calls = stubFetch((call) => {
      if (call.method === 'DELETE') state = { ...DISCONNECTED, available: false };
      return json(200, state);
    });
    const onAvailable = vi.fn();
    render(<TelegramChannelCard solutionId="b1" onAvailable={onAvailable} />);

    expect(await screen.findByText(/временно выключен: ваш бот @shop_bot/)).toBeVisible();
    expect(onAvailable).toHaveBeenCalledWith(true);
    expect(screen.queryByLabelText('Токен бота')).toBeNull();
    expect(screen.queryByText('Подключить снова')).toBeNull();
    expect(screen.queryByText(/отвечает клиентам$/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Отключить' }));
    expect(await screen.findByText(/Бот отключён/)).toBeVisible();
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: BASE });
    expect(screen.queryByText(/временно выключен/)).toBeNull();
    expect(screen.queryByLabelText('Токен бота')).toBeNull();
  });

  it('состояние загружается один раз (без повторных запросов при перерисовке)', async () => {
    const calls = stubFetch(() => json(200, channel('connected')));
    const { rerender } = render(<TelegramChannelCard solutionId="b1" />);
    expect(await screen.findByText('@shop_bot отвечает клиентам')).toBeVisible();
    rerender(<TelegramChannelCard solutionId="b1" />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
  });

  it('токен больше не действует: причина и поле нового токена, без «Подключить снова»', async () => {
    stubFetch(() => json(200, channel('token_invalid', 'unauthorized')));
    render(<TelegramChannelCard solutionId="b1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Токен бота @shop_bot больше не действует/,
    );
    expect(screen.getByLabelText('Токен бота')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Подключить снова' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Отключить' })).toBeVisible();
  });

  it('вебхук занят другим сервисом: «Подключить снова» возвращает его; можно ввести новый токен', async () => {
    let state: unknown = channel('token_invalid', 'webhook_taken');
    const calls = stubFetch((call) => {
      if (call.method === 'POST' && call.path.endsWith('/webhook')) state = channel('connected');
      return json(200, state);
    });
    render(<TelegramChannelCard solutionId="b1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/подключён к другому сервису/);
    expect(screen.queryByLabelText('Токен бота')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ввести новый токен' }));
    expect(screen.getByLabelText('Токен бота')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Подключить снова' }));
    expect(await screen.findByText('@shop_bot отвечает клиентам')).toBeVisible();
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `${BASE}/webhook` });
    expect(screen.getByRole('status')).toHaveTextContent(/Подключение восстановлено/);
  });

  it('сервер отказал (неверный токен) — его понятная причина, карточка остаётся', async () => {
    stubFetch((call) =>
      call.method === 'POST'
        ? json(400, {
            error: {
              code: 'token_rejected',
              message: 'Telegram не принял токен: он неверный или его сменили в @BotFather.',
            },
          })
        : json(200, DISCONNECTED),
    );
    render(<TelegramChannelCard solutionId="b1" />);
    fireEvent.change(await screen.findByLabelText('Токен бота'), {
      target: { value: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawA' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Подключить' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Telegram не принял токен/);
    expect(screen.getByLabelText('Токен бота')).toBeVisible();
  });
});
