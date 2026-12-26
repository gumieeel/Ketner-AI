import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bitrix24Status } from '@/features/bitrix24/api';
import { CrmCard } from '@/pages/scenarios/crm-card';
import { resetPreferences } from './test-utils';

const LINK = 'https://firma.bitrix24.kz/rest/7/abc123def456ghi7/';
const OFF: Bitrix24Status = {
  available: true,
  connected: false,
  status: null,
  portal: null,
  lastErrorCode: null,
  tier: null,
};
const ON: Bitrix24Status = {
  ...OFF,
  connected: true,
  status: 'connected',
  portal: 'firma.bitrix24.kz',
};
const AMOCRM = { connected: false, status: null, account: null, lastErrorCode: null };

function stub(state: { bitrix24: unknown; amocrm?: unknown; refuse?: string }) {
  const calls: Array<{ method: string; body: unknown }> = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const closed = () => json(503, { error: { code: 'feature_unavailable', message: 'Закрыто.' } });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (String(input).includes('/integrations/amocrm')) {
      return state.amocrm ? json(200, state.amocrm) : closed();
    }
    const method = init.method ?? 'GET';
    calls.push({ method, body: init.body ? JSON.parse(String(init.body)) : null });
    if (method === 'POST' && state.refuse) {
      return json(422, { error: { code: 'bitrix24_no_scope', message: state.refuse } });
    }
    if (method === 'POST') state.bitrix24 = ON;
    if (method === 'DELETE') state.bitrix24 = OFF;
    return state.bitrix24 ? json(200, state.bitrix24) : closed();
  });
  return calls;
}
const show = (props: Parameters<typeof CrmCard>[0] = { agentId: 'b1' }) =>
  render(
    <MemoryRouter>
      <CrmCard {...props} />
    </MemoryRouter>,
  );
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

describe('CRM в сценарии', () => {
  beforeEach(resetPreferences);
  afterEach(() => vi.unstubAllGlobals());

  it('ссылка: отказ словами, ввод остаётся; удача — адрес виден, ссылки на странице нет', async () => {
    const state = {
      bitrix24: OFF as unknown,
      refuse: 'У ссылки нет права «CRM».' as string | undefined,
    };
    const calls = stub(state as Parameters<typeof stub>[0]);
    const onChange = vi.fn(async () => undefined);
    show({ agentId: 'b1', onChange });
    const input = await screen.findByRole('textbox', { name: 'Ссылка из Bitrix24' });
    expect(screen.queryByRole('link', { name: 'Подключить amoCRM' })).toBeNull();
    fireEvent.change(input, { target: { value: ` ${LINK} ` } });
    await click('Подключить Bitrix24');
    expect(await screen.findByRole('alert')).toHaveTextContent('нет права «CRM»');
    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveValue(` ${LINK} `);

    delete state.refuse;
    await click('Подключить Bitrix24');
    expect(await screen.findByText('Bitrix24: firma.bitrix24.kz')).toBeInTheDocument();
    expect(calls.at(-1)).toEqual({ method: 'POST', body: { link: LINK } });
    expect(onChange).toHaveBeenCalledTimes(1);
    await click('Заменить ссылку');
    expect(await screen.findByRole('textbox')).toHaveValue('');
    expect(document.body.innerHTML).not.toContain('abc123def456ghi7');
  });

  it('отключение — после подтверждения', async () => {
    const calls = stub({ bitrix24: ON });
    show();
    await click('Отключить Bitrix24');
    expect(calls.every(({ method }) => method === 'GET')).toBe(true);
    expect(screen.getByText(/сам вебхук удалите в Bitrix24/)).toBeInTheDocument();
    await click('Отключить Bitrix24');
    expect(await screen.findByRole('textbox')).toBeInTheDocument();
    expect(calls.at(-1)?.method).toBe('DELETE');
  });

  it('ссылка больше не работает, тариф Bitrix24, раздел закрыт — сказано, что делать', async () => {
    stub({ bitrix24: { ...ON, status: 'reconnect_required', lastErrorCode: 'unauthorized' } });
    const page = show();
    expect(await screen.findByText(/больше не принимает ссылку/)).toBeInTheDocument();
    page.unmount();
    stub({ bitrix24: { ...ON, available: false, lastErrorCode: 'no_plan' } });
    show();
    expect(await screen.findByText(/не пускает другие сервисы/)).toBeInTheDocument();
    expect(screen.getByText(/сейчас выключен/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Заменить ссылку' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Отключить Bitrix24' })).toBeInTheDocument();
  });

  it('одна CRM: выбор из двух, а с подключённой amoCRM ссылку не просим', async () => {
    stub({ bitrix24: OFF, amocrm: AMOCRM });
    const page = show();
    expect(await screen.findByRole('link', { name: 'Подключить amoCRM' })).toHaveAttribute(
      'href',
      '/solutions/b1',
    );
    page.unmount();
    stub({ bitrix24: OFF, amocrm: { ...AMOCRM, connected: true, status: 'connected' } });
    show();
    expect(await screen.findByText(/Подключена amoCRM/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('нет места в тарифе — ссылка на тарифы вместо формы', async () => {
    const tier = { active: true, name: 'Старт', servicesUsed: 1, servicesLimit: 1 };
    stub({ bitrix24: { ...OFF, tier } });
    show();
    expect(await screen.findByRole('link', { name: 'Тарифы' })).toHaveAttribute('href', '/pricing');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('список сценариев: видна, только когда Bitrix24 подключён; всё закрыто — карточки нет', async () => {
    const calls = stub({ bitrix24: OFF });
    const page = show({});
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.queryByRole('region')).toBeNull();
    page.unmount();
    const closed = stub({ bitrix24: null });
    const other = show();
    await waitFor(() => expect(closed).toHaveLength(1));
    expect(screen.queryByRole('region')).toBeNull();
    other.unmount();
    stub({ bitrix24: ON });
    show({});
    expect(await screen.findByRole('button', { name: 'Отключить Bitrix24' })).toBeInTheDocument();
  });
});
