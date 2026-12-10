import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { BotOverview, SolutionDetails } from '@/features/builder/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

// Шаблон «Заявка → amoCRM» в кабинете агента (N8N_AMOCRM, шаг C2): карточка, возврат от amoCRM,
// выбор воронки и этапа, отметки у заявок.

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const CLOSED = () =>
  json(503, {
    error: { code: 'feature_unavailable', message: 'Недоступно.', details: { feature: 'x' } },
  });

const NOT_CONNECTED = {
  connected: false,
  status: null,
  account: null,
  lastErrorCode: null,
  connectedAt: null,
  tier: null,
};
const CONNECTED = {
  connected: true,
  status: 'connected',
  account: 'Студия',
  lastErrorCode: null,
  connectedAt: '2026-12-10T09:00:00.000Z',
  tier: null,
};
const PIPELINES = [
  {
    id: 7001,
    name: 'Продажи',
    isMain: true,
    stages: [
      { id: 8001, name: 'Первичный контакт' },
      { id: 8002, name: 'Переговоры' },
    ],
  },
  { id: 7002, name: 'Партнёры', isMain: false, stages: [{ id: 9001, name: 'Новые' }] },
];
const TEMPLATE = {
  id: 'dep_amo',
  solutionId: 'b1',
  templateId: 'lead_to_amocrm',
  fields: { pipelineId: '7001', statusId: '8001', language: 'ru' },
  status: 'active',
  lastErrorCode: null,
  lastErrorAt: null,
  lastOkAt: '2026-12-10T10:00:00.000Z',
  createdAt: '2026-12-10T09:30:00.000Z',
};

const LEAD = (id: string, name: string) => ({
  id,
  solutionId: 'b1',
  conversationId: null,
  name,
  contact: '+7 700',
  question: '',
  status: 'new',
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-10T10:00:00.000Z',
});

function cabinet(amocrm: (call: Call) => Response | null) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const call = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname + url.search,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    const path = call.path.replace(/^\/api\/solutions/, '');
    let response: Response | null = null;
    if (path === '/b1') response = json(200, botDetails());
    else if (path === '/b1/bot') response = json(200, botOverview());
    else if (path === '/b1/leads') {
      response = json(200, { leads: [LEAD('l1', 'Анна'), LEAD('l2', 'Борис')] });
    } else if (path === '/b1/conversations') response = json(200, { conversations: [] });
    else if (call.path.startsWith('/api/integrations/amocrm')) response = amocrm(call);
    else if (call.path.startsWith('/api/integrations/')) response = CLOSED();
    return response ?? json(404, { error: { code: 'not_found', message: '' } });
  });
  return calls;
}

const base = (call: Call) => call.path.replace('/api/integrations/amocrm', '').split('?')[0];

describe('amoCRM в кабинете агента (шаг C2)', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'owner@example.com', name: 'Owner' } as never,
    });
  });
  afterEach(() => {
    setSiteFeatures(null);
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('закрыто для аккаунта (503): ни карточки, ни отметок', async () => {
    const calls = cabinet(() => CLOSED());
    renderRoute('/solutions/b1');
    expect(await screen.findByText('Анна', { exact: false })).toBeVisible();
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/integrations/amocrm')).toBe(true),
    );
    expect(screen.queryByTestId('amocrm-card')).toBeNull();
    expect(calls.some((call) => call.path.startsWith('/api/integrations/amocrm/'))).toBe(false);
  });

  it('не подключено: кнопка ведёт в amoCRM с возвратом на эту страницу', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      assign,
      href: 'http://localhost/solutions/b1',
    });
    const calls = cabinet((call) => {
      if (base(call) === '') return json(200, NOT_CONNECTED);
      if (base(call) === '/start') return json(200, { url: 'https://www.amocrm.ru/oauth?x=1' });
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('amocrm-card');
    fireEvent.click(within(card).getByRole('button', { name: 'Подключить amoCRM' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://www.amocrm.ru/oauth?x=1'));
    const start = calls.find((call) => base(call) === '/start');
    expect(start?.body).toEqual({ returnTo: 'http://localhost/solutions/b1' });
  });

  it('возврат от amoCRM: код, state и адрес аккаунта уходят в confirm и убираются из адреса', async () => {
    window.history.replaceState(
      null,
      '',
      '/solutions/b1#amocrm_code=c1&amocrm_state=s1&amocrm_account=studio.amocrm.ru',
    );
    let connected = false;
    const calls = cabinet((call) => {
      if (base(call) === '/confirm') {
        connected = true;
        return json(200, CONNECTED);
      }
      if (base(call) === '') return json(200, connected ? CONNECTED : NOT_CONNECTED);
      if (base(call) === '/templates') return json(200, { templates: [] });
      if (base(call) === '/pipelines') return json(200, { pipelines: PIPELINES });
      if (base(call) === '/deliveries') return json(200, { deliveries: {}, pending: 0 });
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('amocrm-card');
    expect(
      await within(card).findByText('amoCRM подключена. Выберите воронку и этап для заявок.'),
    ).toBeVisible();
    const confirm = calls.find((call) => base(call) === '/confirm');
    expect(confirm?.body).toEqual({ code: 'c1', state: 's1', account: 'studio.amocrm.ru' });
    expect(window.location.hash).toBe('');
  });

  it('возврат с чужим адресом аккаунта: сообщение, без confirm', async () => {
    window.history.replaceState(null, '', '/solutions/b1#amocrm_error=account');
    const calls = cabinet((call) => (base(call) === '' ? json(200, NOT_CONNECTED) : null));
    renderRoute('/solutions/b1');
    expect(await screen.findByText(/неизвестный адрес аккаунта/)).toBeVisible();
    expect(calls.some((call) => base(call) === '/confirm')).toBe(false);
  });

  it('подключено: воронка и этап из amoCRM, включение — PUT с id; отметка со ссылкой на сделку', async () => {
    let template: typeof TEMPLATE | null = null;
    const calls = cabinet((call) => {
      if (base(call) === '') return json(200, CONNECTED);
      if (base(call) === '/pipelines') return json(200, { pipelines: PIPELINES });
      if (base(call) === '/templates') return json(200, { templates: template ? [template] : [] });
      if (base(call) === '/deliveries') {
        return json(200, {
          deliveries: template
            ? {
                l1: [
                  {
                    deploymentId: 'dep_amo',
                    templateId: 'lead_to_amocrm',
                    state: 'sent',
                    code: null,
                    url: 'https://studio.amocrm.ru/leads/detail/501',
                  },
                ],
                l2: [
                  {
                    deploymentId: 'dep_amo',
                    templateId: 'lead_to_amocrm',
                    state: 'waiting',
                    code: 'amocrm_unpaid',
                    url: null,
                  },
                ],
              }
            : {},
          pending: template ? 1 : 0,
        });
      }
      if (base(call) === '/templates/b1/lead_to_amocrm' && call.method === 'PUT') {
        template = {
          ...TEMPLATE,
          fields: { pipelineId: '7002', statusId: '9001', language: 'ru' },
        };
        return json(200, template);
      }
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('amocrm-card');
    expect(await within(card).findByText('Подключён аккаунт amoCRM «Студия».')).toBeVisible();
    const pipeline = await within(card).findByLabelText('Воронка');
    expect((pipeline as HTMLSelectElement).value).toBe('7001');
    const stage = within(card).getByLabelText('Этап');
    expect(
      within(stage)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Первичный контакт', 'Переговоры']);
    fireEvent.change(pipeline, { target: { value: '7002' } });
    expect((within(card).getByLabelText('Этап') as HTMLSelectElement).value).toBe('9001');
    fireEvent.click(within(card).getByRole('button', { name: 'Отправлять заявки в amoCRM' }));
    expect(
      await within(card).findByText('Новые заявки этого агента будут появляться в amoCRM.'),
    ).toBeVisible();
    const put = calls.find((call) => call.method === 'PUT');
    expect(put?.body).toEqual({ fields: { pipelineId: 7002, statusId: 9001 }, language: 'ru' });
    expect(await within(card).findByText('Не отправлено в amoCRM: 1.')).toBeVisible();

    const marks = await screen.findAllByTestId('amocrm-lead-mark');
    expect(marks).toHaveLength(2);
    expect(within(marks[0]!).getByRole('link', { name: 'открыть сделку' })).toHaveAttribute(
      'href',
      'https://studio.amocrm.ru/leads/detail/501',
    );
    expect(
      within(marks[1]!).getByText('ждёт исправления amoCRM: аккаунт amoCRM не оплачен'),
    ).toBeVisible();
  });

  it('отключение — после подтверждения, с подсказкой снять доступ в самой amoCRM', async () => {
    let connected = true;
    const calls = cabinet((call) => {
      if (base(call) === '/connection' && call.method === 'DELETE') {
        connected = false;
        return json(200, NOT_CONNECTED);
      }
      if (base(call) === '') return json(200, connected ? CONNECTED : NOT_CONNECTED);
      if (base(call) === '/pipelines') return json(200, { pipelines: PIPELINES });
      if (base(call) === '/templates') return json(200, { templates: [] });
      if (base(call) === '/deliveries') return json(200, { deliveries: {}, pending: 0 });
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('amocrm-card');
    fireEvent.click(await within(card).findByRole('button', { name: 'Отключить amoCRM' }));
    const confirm = within(card).getByTestId('amocrm-confirm');
    expect(within(confirm).getByText(/Настройки → Интеграции → Ketner AI/)).toBeVisible();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Отключить amoCRM' }));
    expect(
      await within(card).findByText('amoCRM отключена. Сделки в amoCRM остались.'),
    ).toBeVisible();
    expect(calls.some((call) => call.method === 'DELETE')).toBe(true);
  });
});

function botDetails(): SolutionDetails {
  return {
    solution: {
      id: 'b1',
      type: 'customer_bot',
      kind: 'assistant',
      template: 'customer_bot',
      bot: {
        slug: 'lisa-shop',
        greeting: 'Здравствуйте!',
        quickReplies: [],
        dailyCapCredits: 1000,
        corrections: [],
      },
      status: 'active',
      name: 'Лиса',
      currentVersion: 1,
      activeVersion: 1,
      source: null,
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z',
    },
    config: {
      name: 'Лиса',
      purpose: '',
      instructions: '',
      tone: 'friendly',
      knowledge: '',
      examples: [],
      restrictions: [],
      language: 'ru',
    },
    versions: [{ number: 1, createdAt: '2026-11-01T10:00:00.000Z' }],
    cases: [],
    run: null,
    readiness: { ready: true },
    testQuote: null,
  };
}

function botOverview(): BotOverview {
  const details = botDetails();
  return {
    settings: details.solution.bot!,
    today: { replies: 3, credits: 7, newLeads: 1 },
    publicUrl: 'https://ketner.org/b/lisa-shop',
  };
}
