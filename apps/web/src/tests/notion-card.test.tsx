import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { BotOverview, SolutionDetails } from '@/features/builder/api';
import { setSiteFeatures } from '@/lib/features';
import { guessNotionFields } from '@/features/notion/fields';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

// Шаблон «Заявка → Notion» в кабинете агента (N8N_TEMPLATES, шаг 5c): карточка, выбор базы и
// свойств, поломки и отметки у заявок поверх API шага 5b.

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

const DB_ID = '0f3c5d2a-1111-4222-8333-444455556666';
const DATABASE = {
  id: DB_ID,
  title: 'Заявки',
  properties: {
    Имя: 'title',
    'ID заявки': 'rich_text',
    Телефон: 'rich_text',
    Вопрос: 'rich_text',
    Заметка: 'rich_text',
    Ссылка: 'url',
    Статус: 'select',
  },
};
const FIELDS = {
  databaseId: DB_ID,
  titleProperty: 'Имя',
  leadIdProperty: 'ID заявки',
  contactProperty: 'Телефон',
  questionProperty: 'Вопрос',
  linkProperty: 'Ссылка',
};
const CONNECTED = {
  connected: true,
  status: 'connected',
  workspace: 'Студия',
  lastErrorCode: null,
  connectedAt: '2026-12-04T09:00:00.000Z',
  tier: null,
};
const TEMPLATE = {
  id: 'dep_1',
  solutionId: 'b1',
  templateId: 'lead_to_notion',
  fields: FIELDS,
  status: 'active',
  lastErrorCode: null,
  lastErrorAt: null,
  lastOkAt: '2026-12-04T10:00:00.000Z',
  createdAt: '2026-12-04T09:30:00.000Z',
};

const LEAD = (id: string, name: string) => ({
  id,
  solutionId: 'b1',
  conversationId: null,
  name,
  contact: '+7 700',
  question: '',
  status: 'new',
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:00:00.000Z',
});

function cabinet(notion: (call: Call) => Response | null) {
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
    else if (call.path.startsWith('/api/integrations/google')) response = CLOSED();
    else if (call.path.startsWith('/api/integrations/notion')) response = notion(call);
    return response ?? json(404, { error: { code: 'not_found', message: '' } });
  });
  return calls;
}

const base = (call: Call) => call.path.split('?')[0];

describe('Notion в кабинете агента (шаг 5c)', () => {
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

  it('закрыто для аккаунта (503): ни карточки, ни запросов отметок', async () => {
    const calls = cabinet(() => CLOSED());
    renderRoute('/solutions/b1');
    expect(await screen.findByText('Анна', { exact: false })).toBeVisible();
    await waitFor(() =>
      expect(calls.some((call) => base(call) === '/api/integrations/notion')).toBe(true),
    );
    expect(screen.queryByTestId('notion-card')).toBeNull();
    expect(calls.some((call) => call.path.startsWith('/api/integrations/notion/'))).toBe(false);
  });

  it('не подключено: кнопка ведёт в Notion с возвратом на эту страницу; место в тарифе', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      assign,
      href: 'http://localhost/solutions/b1',
      hash: '',
    });
    const calls = cabinet((call) => {
      if (base(call) === '/api/integrations/notion') {
        return json(200, { ...CONNECTED, connected: false, status: null, workspace: null });
      }
      if (call.path === '/api/integrations/notion/start') {
        return json(200, { url: 'https://api.notion.com/v1/oauth/authorize?x=1' });
      }
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('notion-card');
    fireEvent.click(within(card).getByRole('button', { name: 'Подключить Notion' }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://api.notion.com/v1/oauth/authorize?x=1'),
    );
    expect(calls.find((call) => call.path === '/api/integrations/notion/start')?.body).toEqual({
      returnTo: 'http://localhost/solutions/b1',
    });
    // Пока не подключено, шаблоны и отметки не запрашиваются.
    expect(calls.some((call) => call.path.startsWith('/api/integrations/notion/templates'))).toBe(
      false,
    );
  });

  it('все места тарифа заняты: кнопка подключения выключена, рядом ссылка на тарифы', async () => {
    cabinet((call) =>
      base(call) === '/api/integrations/notion'
        ? json(200, {
            ...CONNECTED,
            connected: false,
            status: null,
            workspace: null,
            tier: { active: true, name: 'Start', servicesUsed: 1, servicesLimit: 1 },
          })
        : null,
    );
    renderRoute('/solutions/b1');
    expect(await screen.findByTestId('notion-tier')).toHaveTextContent(
      'Подключено сервисов: 1 из 1 на тарифе Start',
    );
    expect(screen.getByRole('button', { name: 'Подключить Notion' })).toBeDisabled();
    expect(within(screen.getByTestId('notion-tier')).getByRole('link')).toHaveAttribute(
      'href',
      '/pricing',
    );
  });

  it('возврат из Notion: код подтверждается и убирается из адреса; отказ — понятный текст', async () => {
    window.history.replaceState(null, '', '/solutions/b1#notion_code=c-1&notion_state=s-1');
    let connected = false;
    const calls = cabinet((call) => {
      if (call.path === '/api/integrations/notion/confirm') {
        connected = true;
        return json(200, CONNECTED);
      }
      if (base(call) === '/api/integrations/notion') {
        return json(
          200,
          connected ? CONNECTED : { ...CONNECTED, connected: false, status: null, workspace: null },
        );
      }
      if (base(call) === '/api/integrations/notion/templates') return json(200, { templates: [] });
      if (base(call) === '/api/integrations/notion/deliveries') {
        return json(200, { deliveries: {}, pending: 0 });
      }
      return null;
    });
    const view = renderRoute('/solutions/b1');
    expect(
      await screen.findByText('Notion подключён. Выберите базу, в которую отправлять заявки.'),
    ).toBeVisible();
    expect(calls.find((call) => call.path === '/api/integrations/notion/confirm')?.body).toEqual({
      code: 'c-1',
      state: 's-1',
    });
    expect(window.location.hash).toBe('');
    expect(
      await screen.findByText('Подключено рабочее пространство Notion «Студия».'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Выбрать базу Notion' })).toBeVisible();
    view.unmount();

    window.history.replaceState(null, '', '/solutions/b1#notion_error=denied');
    renderRoute('/solutions/b1');
    expect(
      await screen.findByText('Вы не дали доступ к Notion. Notion не подключён.'),
    ).toBeVisible();
    expect(window.location.hash).toBe('');
  });

  it('выбор базы: свойства подобраны по названиям и типам, включение отправляет поля', async () => {
    let templates: unknown[] = [];
    const calls = cabinet((call) => {
      if (base(call) === '/api/integrations/notion') return json(200, CONNECTED);
      if (base(call) === '/api/integrations/notion/templates') return json(200, { templates });
      if (base(call) === '/api/integrations/notion/deliveries') {
        return json(200, { deliveries: {}, pending: 0 });
      }
      if (call.path === '/api/integrations/notion/databases') {
        return json(200, { databases: [DATABASE] });
      }
      if (
        call.method === 'PUT' &&
        call.path === '/api/integrations/notion/templates/b1/lead_to_notion'
      ) {
        templates = [{ ...TEMPLATE, lastOkAt: null, fields: call.body!.fields }];
        return json(200, templates[0]);
      }
      return null;
    });
    renderRoute('/solutions/b1');
    fireEvent.click(await screen.findByRole('button', { name: 'Выбрать базу Notion' }));
    const form = await screen.findByTestId('notion-form');
    fireEvent.change(within(form).getByLabelText('База'), { target: { value: DB_ID } });
    // Имя — единственный title; «ID заявки», «Телефон», «Вопрос» — по названиям; ссылка — url.
    expect(within(form).getByLabelText('Имя')).toHaveValue('Имя');
    expect(within(form).getByLabelText('ID заявки')).toHaveValue('ID заявки');
    expect(within(form).getByLabelText('Контакт')).toHaveValue('Телефон');
    expect(within(form).getByLabelText('Вопрос')).toHaveValue('Вопрос');
    expect(within(form).getByLabelText('Агент')).toHaveValue('');
    expect(within(form).getByLabelText('Ссылка на заявку')).toHaveValue('Ссылка');
    // В списке свойства только подходящего типа: «Статус» (select) не предлагается.
    expect(
      within(within(form).getByLabelText('Вопрос')).queryByRole('option', { name: 'Статус' }),
    ).toBeNull();
    fireEvent.change(within(form).getByLabelText('Агент'), { target: { value: 'Заметка' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Отправлять заявки в Notion' }));
    expect(
      await screen.findByText('Готово: новые заявки агента появятся в базе «Заявки».'),
    ).toBeVisible();
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      fields: { ...FIELDS, agentProperty: 'Заметка' },
    });
    expect(await screen.findByText('Заявок в Notion ещё не было.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Открыть базу' })).toHaveAttribute(
      'href',
      `https://www.notion.so/${DB_ID.replace(/-/g, '')}`,
    );
  });

  it('форма: одно свойство на два поля и база без текстовых свойств — понятные отказы', async () => {
    const calls = cabinet((call) => {
      if (base(call) === '/api/integrations/notion') return json(200, CONNECTED);
      if (base(call) === '/api/integrations/notion/templates') return json(200, { templates: [] });
      if (base(call) === '/api/integrations/notion/deliveries') {
        return json(200, { deliveries: {}, pending: 0 });
      }
      if (call.path === '/api/integrations/notion/databases') {
        return json(200, {
          databases: [
            DATABASE,
            {
              id: '1f3c5d2a-1111-4222-8333-444455556666',
              title: '',
              properties: { Name: 'title' },
            },
          ],
        });
      }
      return null;
    });
    renderRoute('/solutions/b1');
    fireEvent.click(await screen.findByRole('button', { name: 'Выбрать базу Notion' }));
    const form = await screen.findByTestId('notion-form');
    fireEvent.change(within(form).getByLabelText('База'), { target: { value: DB_ID } });
    fireEvent.change(within(form).getByLabelText('Контакт'), { target: { value: 'ID заявки' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Отправлять заявки в Notion' }));
    expect(
      await within(form).findByText('Каждое свойство можно выбрать только для одного поля.'),
    ).toBeVisible();

    fireEvent.change(within(form).getByLabelText('База'), {
      target: { value: '1f3c5d2a-1111-4222-8333-444455556666' },
    });
    expect(within(form).getByRole('option', { name: 'Без названия' })).toBeInTheDocument();
    expect(
      within(form).getAllByText(
        'В базе нет свойства типа «Текст» — добавьте его в Notion и обновите список.',
      ).length,
    ).toBeGreaterThan(0);
    fireEvent.click(within(form).getByRole('button', { name: 'Отправлять заявки в Notion' }));
    expect(
      await within(form).findByText('Выберите текстовое свойство для «ID заявки».'),
    ).toBeVisible();
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it('Ketner не видит баз: подсказка, «обновить список» и «выбрать страницы в Notion»', async () => {
    let databases: unknown[] = [];
    cabinet((call) => {
      if (base(call) === '/api/integrations/notion') return json(200, CONNECTED);
      if (base(call) === '/api/integrations/notion/templates') return json(200, { templates: [] });
      if (base(call) === '/api/integrations/notion/deliveries') {
        return json(200, { deliveries: {}, pending: 0 });
      }
      if (call.path === '/api/integrations/notion/databases') return json(200, { databases });
      return null;
    });
    renderRoute('/solutions/b1');
    fireEvent.click(await screen.findByRole('button', { name: 'Выбрать базу Notion' }));
    expect(await screen.findByText(/Ketner пока не видит ни одной базы/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Выбрать страницы в Notion' })).toBeVisible();
    databases = [DATABASE];
    fireEvent.click(screen.getByRole('button', { name: 'Обновить список' }));
    expect(await screen.findByLabelText('База')).toBeVisible();
  });

  it('включён: последний успех и сбой, отметки у заявок со ссылкой и «повторить», дописать пропущенные', async () => {
    const calls = cabinet((call) => {
      if (base(call) === '/api/integrations/notion') return json(200, CONNECTED);
      if (base(call) === '/api/integrations/notion/templates') {
        return json(200, {
          templates: [
            {
              ...TEMPLATE,
              lastErrorCode: 'rate_limit',
              lastErrorAt: '2026-12-04T11:00:00.000Z',
            },
          ],
        });
      }
      if (base(call) === '/api/integrations/notion/deliveries') {
        return json(200, {
          deliveries: {
            l1: [
              {
                deploymentId: 'dep_1',
                templateId: 'lead_to_notion',
                state: 'sent',
                code: null,
                url: 'https://www.notion.so/abc',
              },
            ],
            l2: [
              {
                deploymentId: 'dep_1',
                templateId: 'lead_to_notion',
                state: 'failed',
                code: 'rate_limit',
                url: null,
              },
            ],
          },
          pending: 1,
        });
      }
      if (call.path === '/api/integrations/notion/deliveries/retry') {
        return json(200, { result: 'retrying' });
      }
      if (call.path === '/api/integrations/notion/backfill') return json(200, { retried: 1 });
      return null;
    });
    renderRoute('/solutions/b1');
    expect(
      await screen.findByText('Новые заявки этого агента отправляются в базу Notion.'),
    ).toBeVisible();
    expect(screen.getByTestId('notion-last-ok')).toHaveTextContent('Последняя заявка отправлена');
    expect(screen.getByTestId('notion-last-error')).toHaveTextContent('Notion не ответил');

    const marks = await screen.findAllByTestId('notion-lead-mark');
    expect(marks).toHaveLength(2);
    expect(marks[0]).toHaveTextContent('в Notion');
    expect(within(marks[0]!).getByRole('link', { name: 'открыть' })).toHaveAttribute(
      'href',
      'https://www.notion.so/abc',
    );
    expect(marks[1]).toHaveTextContent('не отправлено в Notion: Notion не ответил');
    fireEvent.click(within(marks[1]!).getByRole('button', { name: 'Повторить' }));
    await waitFor(() =>
      expect(
        calls.find((call) => call.path === '/api/integrations/notion/deliveries/retry')?.body,
      ).toEqual({ deploymentId: 'dep_1', leadId: 'l2' }),
    );
    // Отметки запрашиваются по id заявок на странице.
    expect(
      calls.some(
        (call) =>
          call.path ===
          `/api/integrations/notion/deliveries?leadIds=${encodeURIComponent('l1,l2')}`,
      ),
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Дописать пропущенные (1)' }));
    expect(await screen.findByText('Пропущенные заявки отправляются в Notion: 1.')).toBeVisible();
    expect(calls.some((call) => call.path === '/api/integrations/notion/backfill')).toBe(true);
  });

  it('база удалена: баннер, «выбрать базу» и ожидающие заявки с причиной', async () => {
    cabinet((call) => {
      if (base(call) === '/api/integrations/notion') return json(200, CONNECTED);
      if (base(call) === '/api/integrations/notion/templates') {
        return json(200, {
          templates: [
            {
              ...TEMPLATE,
              status: 'needs_attention',
              lastErrorCode: 'database_missing',
              lastErrorAt: '2026-12-04T11:00:00.000Z',
            },
          ],
        });
      }
      if (base(call) === '/api/integrations/notion/deliveries') {
        return json(200, {
          deliveries: {
            l2: [
              {
                deploymentId: 'dep_1',
                templateId: 'lead_to_notion',
                state: 'waiting',
                code: 'database_missing',
                url: null,
              },
            ],
          },
          pending: 1,
        });
      }
      if (call.path === '/api/integrations/notion/databases') {
        return json(200, { databases: [DATABASE] });
      }
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('notion-card');
    expect(
      await within(card).findByText(
        'База Notion удалена или закрыта для Ketner — выберите другую.',
      ),
    ).toBeVisible();
    const mark = await screen.findByTestId('notion-lead-mark');
    expect(mark).toHaveTextContent('ждёт исправления Notion: база удалена или закрыта');
    expect(within(mark).queryByRole('button', { name: 'Повторить' })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Выбрать базу' }));
    const form = await screen.findByTestId('notion-form');
    // Прежние поля на месте — после выбора базы владелец только сохраняет.
    expect(within(form).getByLabelText('База')).toHaveValue(DB_ID);
    expect(within(form).getByRole('button', { name: 'Сохранить' })).toBeVisible();
  });

  it('доступ отозван: баннер, «подключить снова»; отключение — после подтверждения', async () => {
    let status: Record<string, unknown> = {
      ...CONNECTED,
      status: 'reconnect_required',
      lastErrorCode: 'invalid_grant',
    };
    const calls = cabinet((call) => {
      if (base(call) === '/api/integrations/notion') return json(200, status);
      if (base(call) === '/api/integrations/notion/templates') {
        return json(200, { templates: [TEMPLATE] });
      }
      if (base(call) === '/api/integrations/notion/deliveries') {
        return json(200, { deliveries: {}, pending: 0 });
      }
      if (call.method === 'DELETE' && call.path === '/api/integrations/notion/connection') {
        status = { ...CONNECTED, connected: false, status: 'disconnected', workspace: null };
        return json(200, status);
      }
      return null;
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('notion-card');
    expect(await within(card).findByText(/Доступ к Notion отозван или устарел/)).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Подключить снова' })).toBeVisible();
    fireEvent.click(within(card).getByRole('button', { name: 'Отключить Notion' }));
    const confirm = await within(card).findByTestId('notion-confirm');
    expect(confirm).toHaveTextContent('Заявки всех ваших агентов перестанут отправляться в Notion');
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Отключить Notion' }));
    expect(await within(card).findByText('Notion отключён.')).toBeVisible();
    expect(await within(card).findByRole('button', { name: 'Подключить Notion' })).toBeVisible();
  });

  it('раздел выключен, Notion подключён: предупреждение и только «Отключить Notion»', async () => {
    let status: Record<string, unknown> = { ...CONNECTED, available: false };
    const calls = cabinet((call) => {
      if (call.method === 'GET' && base(call) === '/api/integrations/notion') {
        return status.connected ? json(200, status) : CLOSED();
      }
      if (call.method === 'DELETE' && call.path === '/api/integrations/notion/connection') {
        status = { ...status, connected: false, status: 'disconnected', workspace: null };
        return json(200, status);
      }
      return CLOSED();
    });
    renderRoute('/solutions/b1');
    const card = await screen.findByTestId('notion-card');
    const alert = await within(card).findByRole('alert');
    expect(alert).toHaveTextContent(
      'Подключено рабочее пространство Notion «Студия», но отправка заявок в Notion временно выключена в Ketner.',
    );
    expect(alert).toHaveTextContent('после включения сами туда не попадут');
    expect(within(card).queryByRole('button', { name: 'Подключить Notion' })).toBeNull();
    expect(within(card).queryByRole('button', { name: /Выбрать базу/ })).toBeNull();
    // Шаблон и отметки не запрашиваются: их адреса закрыты.
    expect(calls.some((call) => call.path.startsWith('/api/integrations/notion/'))).toBe(false);

    fireEvent.click(within(card).getByRole('button', { name: 'Отключить Notion' }));
    const confirm = await within(card).findByTestId('notion-confirm');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Отключить Notion' }));
    expect(await within(card).findByText('Notion отключён.')).toBeVisible();
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
    // Итог виден: карточку после отключения не перечитывают (раздел для аккаунта уже закрыт).
    expect(screen.getByTestId('notion-card')).toBeVisible();
    expect(within(card).queryByRole('button', { name: 'Подключить Notion' })).toBeNull();
  });

  it('«не отправлять в Notion» снимает шаблон этого агента', async () => {
    let templates: unknown[] = [TEMPLATE];
    const calls = cabinet((call) => {
      if (base(call) === '/api/integrations/notion') return json(200, CONNECTED);
      if (base(call) === '/api/integrations/notion/templates') return json(200, { templates });
      if (base(call) === '/api/integrations/notion/deliveries') {
        return json(200, { deliveries: {}, pending: 0 });
      }
      if (call.method === 'DELETE' && call.path === '/api/integrations/notion/templates/dep_1') {
        templates = [];
        return json(200, { ...TEMPLATE, status: 'removed' });
      }
      return null;
    });
    renderRoute('/solutions/b1');
    fireEvent.click(await screen.findByRole('button', { name: 'Не отправлять в Notion' }));
    expect(
      await screen.findByText('Заявки этого агента больше не отправляются в Notion.'),
    ).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Выбрать базу Notion' })).toBeVisible();
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
  });
});

describe('guessNotionFields', () => {
  it('берёт свойства только своего типа и не повторяет одно свойство', () => {
    expect(
      guessNotionFields({
        id: DB_ID,
        title: 'x',
        properties: { Name: 'title', 'Lead ID': 'rich_text', Contact: 'rich_text', Link: 'url' },
      }),
    ).toEqual({
      titleProperty: 'Name',
      leadIdProperty: 'Lead ID',
      contactProperty: 'Contact',
      linkProperty: 'Link',
    });
    expect(
      guessNotionFields({ id: DB_ID, title: 'x', properties: { Name: 'title', Id: 'number' } }),
    ).toEqual({ titleProperty: 'Name' });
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
