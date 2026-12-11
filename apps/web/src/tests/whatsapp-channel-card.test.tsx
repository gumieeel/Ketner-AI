import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WhatsAppChannelCard } from '@/pages/solutions/whatsapp-channel-card';
import { resetAuth, resetPreferences } from './test-utils';

interface Call {
  method: string;
  path: string;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stubFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const call = { method: (init.method ?? 'GET').toUpperCase(), path: url.pathname };
    calls.push(call);
    return handler(call);
  });
  return calls;
}

const BASE = '/api/solutions/b1/channels/whatsapp';
const card = (status: string, lastErrorCode: string | null = null) => ({
  status,
  available: true,
  channel:
    status === 'disconnected'
      ? null
      : {
          id: 'wac_1',
          displayPhone: '+1 555-010-0000',
          verifiedName: 'Test Number',
          link: 'https://wa.me/15550100000',
          status,
          lastErrorCode,
          lastOkAt: null,
          connectedAt: '2026-12-10T09:00:00.000Z',
        },
});

describe('карточка «WhatsApp (пилот)»', () => {
  beforeEach(() => {
    resetAuth();
    resetPreferences();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('канал закрыт для аккаунта (503) — карточки нет', async () => {
    const calls = stubFetch(() =>
      json(503, { error: { code: 'feature_unavailable', message: '' } }),
    );
    const { container } = render(<WhatsAppChannelCard solutionId="b1" />);
    await waitFor(() => expect(calls.length).toBe(1));
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });

  it('пилот: «Подключить номер» → номер и ссылка на чат; «Отключить»', async () => {
    let state = card('disconnected');
    const calls = stubFetch((call) => {
      if (call.method === 'POST') state = card('connected');
      if (call.method === 'DELETE') state = card('disconnected');
      return json(200, state);
    });
    render(<WhatsAppChannelCard solutionId="b1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Подключить номер' }));
    expect(
      await screen.findByText('Агент отвечает в WhatsApp на номер +1 555-010-0000.'),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Открыть чат в WhatsApp' }).getAttribute('href')).toBe(
      'https://wa.me/15550100000',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Отключить' }));
    expect(await screen.findByText('Номер отключён.')).toBeTruthy();
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET ${BASE}`,
      `POST ${BASE}`,
      `DELETE ${BASE}`,
    ]);
  });

  it('сбои: нет оплаты — предупреждение; ключ не действует — «Подключить снова»', async () => {
    stubFetch(() => json(200, card('connected', 'payment_required')));
    const { unmount } = render(<WhatsAppChannelCard solutionId="b1" />);
    expect(await screen.findByText(/нет способа оплаты/)).toBeTruthy();
    unmount();

    stubFetch(() => json(200, card('token_invalid', 'unauthorized')));
    render(<WhatsAppChannelCard solutionId="b1" />);
    expect(await screen.findByText(/больше не действует/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Подключить снова' })).toBeTruthy();
  });
});
