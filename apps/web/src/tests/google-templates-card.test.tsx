import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { BotOverview, SolutionDetails } from '@/features/builder/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

// «Google Календарь и Gmail» в кабинете агента (N8N_GOOGLE_TEMPLATES, шаг 7b-2): подключение,
// частичное согласие, шаблон «Заявка → Google Календарь», «Создать календарь снова», отметки у заявок.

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

const CONNECTED = {
  connected: true,
  status: 'connected',
  email: 'owner@example.com',
  grants: { calendar: true, gmail: true },
  lastErrorCode: null,
  connectedAt: '2026-12-08T09:00:00.000Z',
  tier: null,
};
const NOT_CONNECTED = {
  connected: false,
  status: null,
  email: null,
  grants: { calendar: false, gmail: false },
  lastErrorCode: null,
  connectedAt: null,
  tier: null,
};
const TEMPLATE = {
  id: 'dep_1',
  solutionId: 'b1',
  templateId: 'lead_to_google_calendar',
  fields: {
    calendarId: 'c1@group.calendar.google.com',
    delayMinutes: '120',
    durationMinutes: '30',
    language: 'ru',
  },
  status: 'active',
  lastErrorCode: null,
  lastErrorAt: null,
  lastOkAt: '2026-12-08T10:00:00.000Z',
  createdAt: '2026-12-08T09:30:00.000Z',
};

const LEAD = (id: string, name: string) => ({
  id,
  solutionId: 'b1',
  conversationId: null,
  name,
  contact: '+7 700',
  question: '',
  status: 'new',
  createdAt: '2026-12-08T10:00:00.000Z',
  updatedAt: '2026-12-08T10:00:00.000Z',
});

function cabinet(google: (call: Call) => Response | null) {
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
    else if (call.path.startsWith('/api/integrations/google-templates')) response = google(call);
    else if (call.path.startsWith('/api/integrations/')) response = CLOSED();
    return response ?? json(404, { error: { code: 'not_found', message: '' } });
  });
  return calls;
}

const base = (call: Call) =>
  call.path.replace('/api/integrations/google-templates', '').split('?')[0];

describe('Google Календарь и Gmail в кабинете агента (шаг 7b-2)', () => {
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
      expect(
        calls.filter((call) => call.path.startsWith('/api/integrations/google-templates')),
      ).toHaveLength(1),
    );
    expect(screen.queryByTestId('gt-card')).toBeNull();
    expect(screen.queryByText('Google Календарь и Gmail')).toBeNull();
  });

  it('не подключено: что будет запрошено и кнопка на Google с возвратом сюда', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      assign,
      href: 'http://localhost/solutions/b1',
    });
    const calls = cabinet((call) => {
      if (base(call) === '') return json(200, NOT_CONNECTED);
      if (base(call) === '/start')
        return json(200, { url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' });
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('gt-card');
    expect(
      within(card).getByText(/одно разрешение: создать свой календарь «Заявки Ketner»/),
    ).toBeVisible();
    fireEvent.click(within(card).getByRole('button', { name: 'Подключить Google' }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?x=1'),
    );
    const start = calls.find((call) => base(call) === '/start');
    expect(start?.body).toEqual({ returnTo: 'http://localhost/solutions/b1' });
  });

  it('тариф: без тарифа подключить нельзя; места заняты — подключить можно, шаблон ждёт места', async () => {
    let status: Record<string, unknown> = {
      ...NOT_CONNECTED,
      tier: {
        active: false,
        name: null,
        servicesUsed: 0,
        servicesLimit: 0,
        templatesCounted: false,
      },
    };
    cabinet((call) => {
      if (base(call) === '') return json(200, status);
      if (base(call) === '/templates') return json(200, { templates: [] });
      if (base(call) === '/deliveries') return json(200, { deliveries: {}, pending: 0 });
      return null;
    });
    const view = renderRoute('/solutions/b1');
    let card = await screen.findByTestId('gt-card');
    expect(within(card).getByTestId('gt-tier')).toHaveTextContent('на платном тарифе');
    expect(within(card).getByRole('button', { name: 'Подключить Google' })).toBeDisabled();
    view.unmount();

    // Start, место занято Таблицей: Google для записей места не занимает (AGENT_WORKER_V1, 13.6).
    status = {
      ...NOT_CONNECTED,
      tier: {
        active: true,
        name: 'Start',
        servicesUsed: 1,
        servicesLimit: 1,
        templatesCounted: false,
      },
    };
    const second = renderRoute('/solutions/b1');
    card = await screen.findByTestId('gt-card');
    expect(within(card).queryByTestId('gt-tier')).toBeNull();
    expect(within(card).getByRole('button', { name: 'Подключить Google' })).toBeEnabled();
    second.unmount();

    // Подключено «для записей»: первый шаблон Google ждёт места.
    status = {
      ...CONNECTED,
      grants: { calendar: true, gmail: false },
      tier: {
        active: true,
        name: 'Start',
        servicesUsed: 1,
        servicesLimit: 1,
        templatesCounted: false,
      },
    };
    const third = renderRoute('/solutions/b1');
    card = await screen.findByTestId('gt-card');
    const slot = await within(card).findByTestId('gt-slot');
    expect(slot).toHaveTextContent('на тарифе Start занято 1 из 1');
    expect(within(slot).getByRole('link', { name: 'Тарифы' })).toHaveAttribute('href', '/pricing');
    expect(within(card).getByRole('button', { name: 'Создавать события' })).toBeDisabled();
    third.unmount();

    // Аккаунт уже учтён (например, это аккаунт Таблицы): шаблон включается.
    status = {
      ...CONNECTED,
      grants: { calendar: true, gmail: false },
      tier: {
        active: true,
        name: 'Start',
        servicesUsed: 1,
        servicesLimit: 1,
        templatesCounted: true,
      },
    };
    renderRoute('/solutions/b1');
    card = await screen.findByTestId('gt-card');
    expect(await within(card).findByRole('button', { name: 'Создавать события' })).toBeEnabled();
    expect(within(card).queryByTestId('gt-slot')).toBeNull();
  });

  it('подключено (только Календарь), не пилот Gmail: Gmail «появится позже»; включение Календаря — PUT', async () => {
    let template: typeof TEMPLATE | null = null;
    const calls = cabinet((call) => {
      if (base(call) === '')
        return json(200, { ...CONNECTED, grants: { calendar: true, gmail: false } });
      if (base(call) === '/templates') return json(200, { templates: template ? [template] : [] });
      if (base(call) === '/deliveries') return json(200, { deliveries: {}, pending: 0 });
      if (base(call) === '/templates/b1/lead_to_google_calendar' && call.method === 'PUT') {
        template = {
          ...TEMPLATE,
          fields: { ...TEMPLATE.fields, delayMinutes: '0', durationMinutes: '45' },
        };
        return json(200, template);
      }
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('gt-card');
    expect(
      await within(card).findByText('Подключён аккаунт Google owner@example.com.'),
    ).toBeVisible();
    expect(within(card).getByTestId('gt-gmail-soon')).toBeVisible();
    expect(within(card).queryByTestId('gt-gmail-allow')).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Подключить снова' })).toBeNull();
    const delay = within(card).getByLabelText('Через сколько после заявки');
    expect(
      within(delay)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Сразу', '15 мин', '30 мин', '1 ч', '2 ч', '4 ч', '1 день', '2 дня']);
    const duration = within(card).getByLabelText('Длительность');
    expect(
      within(duration)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['15 мин', '30 мин', '45 мин', '60 мин']);
    fireEvent.change(delay, { target: { value: '0' } });
    fireEvent.change(duration, { target: { value: '45' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Создавать события' }));
    expect(
      await within(card).findByText('События будут создаваться для новых заявок.'),
    ).toBeVisible();
    const put = calls.find((call) => call.method === 'PUT');
    expect(put?.body).toEqual({ fields: { delayMinutes: 0, durationMinutes: 45 }, language: 'ru' });
    expect(within(card).getByRole('link', { name: 'Открыть Google Календарь' })).toHaveAttribute(
      'href',
      'https://calendar.google.com/calendar/r',
    );
  });

  it('пилот Gmail, Gmail не выдан: «Разрешить Gmail» — отдельное согласие; возврат — «Gmail разрешён»', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      assign,
      href: 'http://localhost/solutions/b1',
    });
    const calls = cabinet((call) => {
      if (base(call) === '')
        return json(200, {
          ...CONNECTED,
          grants: { calendar: true, gmail: false },
          gmailAvailable: true,
        });
      if (base(call) === '/templates') return json(200, { templates: [] });
      if (base(call) === '/deliveries') return json(200, { deliveries: {}, pending: 0 });
      if (base(call) === '/start')
        return json(200, { url: 'https://accounts.google.com/o/oauth2/v2/auth?gmail=1' });
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('gt-card');
    const allow = await within(card).findByTestId('gt-gmail-allow');
    expect(within(allow).getByText(/отправлять письма от вашего имени/)).toBeVisible();
    expect(within(card).queryByTestId('gt-gmail')).toBeNull();
    expect(within(card).queryByTestId('gt-gmail-soon')).toBeNull();
    fireEvent.click(within(allow).getByRole('button', { name: 'Разрешить Gmail' }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?gmail=1'),
    );
    expect(calls.find((call) => base(call) === '/start')?.body).toEqual({
      returnTo: 'http://localhost/solutions/b1',
      gmail: true,
    });
  });

  it('возврат с шага Gmail: код подтверждается, «Gmail разрешён», блок письма', async () => {
    window.history.replaceState(null, '', '/solutions/b1#gt_code=c1&gt_state=s1');
    let granted = false;
    const calls = cabinet((call) => {
      const status = {
        ...CONNECTED,
        grants: { calendar: true, gmail: granted },
        gmailAvailable: true,
      };
      if (base(call) === '/confirm' && call.method === 'POST') {
        granted = true;
        return json(200, { ...status, grants: { calendar: true, gmail: true }, granted: 'gmail' });
      }
      if (base(call) === '') return json(200, status);
      if (base(call) === '/templates') return json(200, { templates: [] });
      if (base(call) === '/deliveries') return json(200, { deliveries: {}, pending: 0 });
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('gt-card');
    expect(
      await within(card).findByText('Gmail разрешён — можно включить подтверждение клиенту.'),
    ).toBeVisible();
    expect(await within(card).findByTestId('gt-gmail')).toBeVisible();
    expect(calls.find((call) => base(call) === '/confirm')?.body).toEqual({
      code: 'c1',
      state: 's1',
    });
    expect(window.location.hash).toBe('');
  });

  it('копия до списка в минутах (3 ч): смещение показано, сохранить — только с новым', async () => {
    const legacy = {
      ...TEMPLATE,
      fields: {
        calendarId: TEMPLATE.fields.calendarId,
        delayHours: '3',
        durationMinutes: '15',
        language: 'ru',
      },
    };
    const calls = cabinet((call) => {
      if (base(call) === '')
        return json(200, { ...CONNECTED, grants: { calendar: true, gmail: false } });
      if (base(call) === '/templates') return json(200, { templates: [legacy] });
      if (base(call) === '/deliveries') return json(200, { deliveries: {}, pending: 0 });
      if (base(call) === '/templates/b1/lead_to_google_calendar' && call.method === 'PUT') {
        return json(200, {
          ...TEMPLATE,
          fields: { ...TEMPLATE.fields, delayMinutes: '1440', durationMinutes: '15' },
        });
      }
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('gt-card');
    const delay = await within(card).findByLabelText('Через сколько после заявки');
    expect(delay).toHaveValue('180');
    expect(within(delay).getByRole('option', { name: '3 ч' })).toBeDisabled();
    expect(within(card).getByLabelText('Длительность')).toHaveValue('15');
    expect(within(card).getByTestId('gt-legacy-delay')).toBeVisible();
    const save = within(card).getByRole('button', { name: 'Сохранить' });
    expect(save).toBeDisabled();
    fireEvent.change(delay, { target: { value: '1440' } });
    expect(within(card).queryByTestId('gt-legacy-delay')).toBeNull();
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(await within(card).findByText('Сохранено.')).toBeVisible();
    const put = calls.find((call) => call.method === 'PUT');
    expect(put?.body).toEqual({
      fields: { delayMinutes: 1440, durationMinutes: 15 },
      language: 'ru',
    });
  });

  it('календарь удалён: «Создать календарь снова», отметка у заявки с причиной', async () => {
    let template:
      typeof TEMPLATE | (Omit<typeof TEMPLATE, 'lastErrorCode'> & { lastErrorCode: string }) = {
      ...TEMPLATE,
      status: 'needs_attention',
      lastErrorCode: 'calendar_missing',
    };
    const calls = cabinet((call) => {
      if (base(call) === '') return json(200, CONNECTED);
      if (base(call) === '/templates') return json(200, { templates: [template] });
      if (base(call) === '/deliveries') {
        return json(200, {
          deliveries: {
            l1: [
              {
                deploymentId: 'dep_1',
                templateId: 'lead_to_google_calendar',
                state: 'waiting',
                code: 'calendar_missing',
                url: null,
              },
            ],
            l2: [
              {
                deploymentId: 'dep_1',
                templateId: 'lead_to_google_calendar',
                state: 'sent',
                code: null,
                url: 'https://calendar.google.com/calendar/r',
              },
            ],
          },
          pending: 1,
        });
      }
      if (call.method === 'PUT') {
        template = { ...TEMPLATE };
        return json(200, template);
      }
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('gt-card');
    expect(await within(card).findByText(/Календарь «Заявки Ketner» удалён/)).toBeVisible();
    const marks = await screen.findAllByTestId('calendar-lead-mark');
    expect(marks.map((mark) => mark.textContent)).toEqual([
      'ждёт исправления: календарь удалён',
      'в Календареоткрыть',
    ]);
    fireEvent.click(within(card).getByRole('button', { name: 'Создать календарь снова' }));
    expect(await within(card).findByText(/Календарь создан снова/)).toBeVisible();
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    expect(within(card).getByRole('button', { name: 'Дописать пропущенные' })).toBeVisible();
  });

  it('Gmail: 0019 ещё нет — «появится позже»; есть — письмо, одобрение этим текстом, отметки', async () => {
    let available = false;
    let gmail: Record<string, unknown> | null = null;
    const preview = {
      subject: 'Агент: мы получили вашу заявку',
      body: 'Здравствуйте, Анна!\n\nМы получили вашу заявку и скоро свяжемся с вами.\n\nСтудия',
      text: 'Агент: мы получили вашу заявку\n\nЗдравствуйте, Анна!…',
    };
    const calls = cabinet((call) => {
      if (base(call) === '') return json(200, { ...CONNECTED, gmailAvailable: available });
      if (base(call) === '/templates') return json(200, { templates: gmail ? [gmail] : [] });
      if (base(call) === '/deliveries') {
        return json(200, {
          deliveries: {
            l1: [
              {
                deploymentId: 'dep_g',
                templateId: 'lead_to_gmail_confirmation',
                state: 'unknown',
                code: null,
                url: null,
              },
            ],
            l2: [
              {
                deploymentId: 'dep_g',
                templateId: 'lead_to_gmail_confirmation',
                state: 'skipped',
                code: 'no_email',
                url: null,
              },
            ],
          },
          pending: 0,
        });
      }
      if (base(call) === '/templates/b1/lead_to_gmail_confirmation/preview') {
        return json(200, preview);
      }
      if (call.method === 'PUT' && base(call) === '/templates/b1/lead_to_gmail_confirmation') {
        gmail = {
          ...TEMPLATE,
          id: 'dep_g',
          templateId: 'lead_to_gmail_confirmation',
          fields: {
            variant: 'detailed',
            signature: 'Студия',
            language: 'ru',
            approvedAt: '2026-12-08T11:00:00.000Z',
          },
          lastOkAt: null,
        };
        return json(200, gmail);
      }
      if (base(call) === '/deliveries/retry') return json(200, { result: 'retrying' });
      return null;
    });
    const first = renderRoute('/solutions/b1');
    const closedCard = await screen.findByTestId('gt-card');
    expect(await within(closedCard).findByTestId('gt-gmail-soon')).toBeVisible();
    expect(within(closedCard).queryByTestId('gt-gmail')).toBeNull();
    first.unmount();

    available = true;
    renderRoute('/solutions/b1');
    const block = await screen.findByTestId('gt-gmail');
    expect(within(block).getByText(/не больше 30 писем в день/)).toBeVisible();
    fireEvent.change(within(block).getByLabelText('Текст письма'), {
      target: { value: 'detailed' },
    });
    fireEvent.change(within(block).getByLabelText('Подпись'), { target: { value: 'Студия' } });
    expect(
      within(block).queryByRole('button', { name: 'Включить и отправлять это письмо' }),
    ).toBeNull();
    fireEvent.click(within(block).getByRole('button', { name: 'Показать письмо' }));
    const shown = await within(block).findByTestId('gt-gmail-preview');
    expect(within(shown).getByText('Тема: Агент: мы получили вашу заявку')).toBeVisible();
    expect(within(shown).getByText(/Мы получили вашу заявку и скоро свяжемся/)).toBeVisible();
    fireEvent.click(
      within(shown).getByRole('button', { name: 'Включить и отправлять это письмо' }),
    );
    expect(await screen.findByText('Письмо будет уходить клиентам новых заявок.')).toBeVisible();
    const put = calls.find((call) => call.method === 'PUT');
    expect(put?.body).toEqual({
      fields: { variant: 'detailed', signature: 'Студия' },
      language: 'ru',
      approvedText: preview.text,
    });
    expect(
      calls.find((call) => base(call) === '/templates/b1/lead_to_gmail_confirmation/preview')?.body,
    ).toEqual({ fields: { variant: 'detailed', signature: 'Студия' }, language: 'ru' });

    const marks = await screen.findAllByTestId('gmail-lead-mark');
    expect(marks.map((mark) => mark.textContent)).toEqual([
      'письмо, возможно, не отправленоОтправить ещё раз',
      'письмо не отправлялось: в заявке нет почты',
    ]);
    fireEvent.click(within(marks[0]!).getByRole('button', { name: 'Отправить ещё раз' }));
    await waitFor(() =>
      expect(calls.find((call) => base(call) === '/deliveries/retry')?.body).toEqual({
        deploymentId: 'dep_g',
        leadId: 'l1',
      }),
    );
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
