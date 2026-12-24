import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type {
  ScenarioAction,
  ScenarioDetail,
  ScenarioSummary,
  ScenarioView,
  SiteForm,
} from '@/features/scenarios/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)> <a href="https://evil.example">жми</a>';

const view = (name = 'Заявки с сайта'): ScenarioView => ({
  spec: { name },
  described: {
    name,
    event: 'Пришла заявка с формы сайта',
    steps: [
      { key: 'ask', kind: 'ask', text: 'ИИ узнаёт у клиента: Бюджет', asksOwner: false },
      { key: 'row', kind: 'sheet.append_row', text: 'Добавляет строку: Имя', asksOwner: true },
    ],
  },
  connections: ['site_form', 'google_sheet'],
  eventFields: [
    { key: 'name', type: 'text', label: 'имя' },
    { key: 'contact', type: 'text', label: 'контакт' },
  ],
});
const summary = (extra: Partial<ScenarioSummary> = {}): ScenarioSummary => ({
  id: 'sc1',
  agentId: 'b1',
  name: 'Заявки с сайта',
  status: 'draft',
  pausedReason: null,
  currentVersion: 1,
  activeVersion: null,
  version: 1,
  createdAt: '2026-12-24T10:00:00.000Z',
  updatedAt: '2026-12-24T10:00:00.000Z',
  ...extra,
});
const row = (extra: Partial<ScenarioAction> = {}): ScenarioAction => ({
  id: 'ac1',
  scenarioId: 'sc1',
  action: 'sheet.append_row',
  trial: true,
  status: 'done',
  details: { columns: ['Имя'], cells: [HOSTILE] },
  targetUrl: 'https://docs.google.com/spreadsheets/d/1',
  decisionUntil: null,
  undo: { until: null },
  errorCode: null,
  createdAt: '2026-12-24T10:00:00.000Z',
  ...extra,
});

interface Call {
  key: string;
  body: Record<string, unknown> | null;
}
type Reply = { status?: number; body: unknown };

/** Сервер в памяти: сценарий, форма, проба. */
function stubServer(
  options: { closed?: boolean; agents?: number; items?: ScenarioSummary[] } = {},
) {
  const calls: Call[] = [];
  const state = {
    detail: {
      scenario: summary(),
      current: {
        ...view(),
        number: 1,
        request: null,
        trialPassed: false,
        blockers: {
          unsupportedSteps: [] as string[],
          unsupportedConnections: [],
          connect: ['google_sheet', 'site_form'],
        },
      },
    } as ScenarioDetail & { current: NonNullable<ScenarioDetail['current']> },
    form: null as SiteForm | null,
    sample: null as Record<string, string> | null,
    draft: { scenario: view('Собранный'), cannot: [], question: null } as unknown,
    replies: {} as Record<string, Reply>,
  };
  const agent = (id: string) => ({ id, type: 'customer_bot', name: `Агент ${id}` });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const path = url.pathname.replace(/^\/api/, '');
    const key = `${(init.method ?? 'GET').toUpperCase()} ${path}`;
    calls.push({
      key,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    });
    const reply = ({ status = 200, body }: Reply) =>
      new Response(status === 204 ? null : JSON.stringify(body), { status });
    if (options.closed && path.startsWith('/scenarios')) {
      return reply({
        status: 503,
        body: { error: { code: 'feature_unavailable', message: 'Сценарии пока недоступны.' } },
      });
    }
    if (state.replies[key]) return reply(state.replies[key]);
    switch (key) {
      case 'GET /solutions':
        return reply({
          body: { solutions: ['b1', 'b2'].slice(0, options.agents ?? 1).map(agent) },
        });
      case 'GET /scenarios':
        return reply({
          body: { scenarios: options.items ?? [], active: { count: 0, limit: 1 } },
        });
      case 'GET /scenarios/starters':
        return reply({ body: { starters: [{ id: 'site_leads', ...view() }] } });
      case 'POST /scenarios/draft':
        return reply({ body: state.draft });
      case 'POST /scenarios':
        return reply({ status: 201, body: state.detail });
      case 'GET /scenarios/sc1':
        return reply({ body: state.detail });
      case 'GET /scenarios/forms':
        return reply({ body: { forms: state.form ? [state.form] : [] } });
      case 'POST /scenarios/forms':
        state.form = {
          id: 'wh1',
          agentId: 'b1',
          status: 'waiting',
          lastOkAt: null,
          continueUrl: 'https://t.me/shop_bot?start=lead',
        };
        return reply({
          status: 201,
          body: { form: state.form, address: 'https://ketner.org/api/forms/wh1/secret' },
        });
      case 'GET /scenarios/forms/wh1/sample':
        return reply({
          body: { form: state.form, sample: state.sample && { event: state.sample } },
        });
      default:
        return reply({ status: 404, body: { error: { code: 'not_found', message: key } } });
    }
  });
  return { calls, state, bodyOf: (key: string) => calls.filter((c) => c.key === key).at(-1)?.body };
}

const button = (name: string | RegExp) => screen.findByRole('button', { name });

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

describe('Сценарии', () => {
  it('список: состояние словами и причина паузы', async () => {
    stubServer({
      items: [
        summary({ status: 'active' }),
        summary({ id: 'sc2', name: HOSTILE, status: 'paused', pausedReason: 'connection' }),
      ],
    });
    renderRoute('/scenarios');
    expect(await screen.findByText('работает')).toBeInTheDocument();
    expect(screen.getByText('На паузе: отключён нужный сервис.')).toBeInTheDocument();
    expect(screen.getByText(HOSTILE)).toBeInTheDocument();
    expect(document.querySelector('main img[src="x"]')).toBeNull();
  });

  it('аккаунту не открыты: честная строка, ссылки на «Моих автоматизациях» нет', async () => {
    stubServer({ closed: true });
    renderRoute('/scenarios');
    expect(await screen.findByText('Сценарии пока недоступны.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Что ещё поручить ИИ?' })).toBeNull();
  });

  it('своими словами: шаги, чего не умеем, ответ на вопрос, сохранение', async () => {
    const { state, bodyOf } = stubServer({ agents: 2 });
    state.draft = {
      scenario: view('Собранный'),
      cannot: [{ asked: 'позвонить', instead: 'написать в Telegram' }],
      question: { text: 'Куда писать?', options: ['Telegram', 'Почта'] },
    };
    renderRoute('/scenarios/new');
    fireEvent.change(await screen.findByRole('textbox', { name: 'Что должен делать ИИ?' }), {
      target: { value: 'Заявку в таблицу' },
    });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'b2' } });
    fireEvent.click(await button('Собрать'));
    expect(await screen.findByText(/Вместо этого: написать в Telegram/)).toBeInTheDocument();
    expect(bodyOf('POST /scenarios/draft')).toMatchObject({ agentId: 'b2', language: 'ru' });

    fireEvent.click(await button('Почта'));
    await waitFor(() =>
      expect(bodyOf('POST /scenarios/draft')?.request).toBe(
        'Заявку в таблицу\nКуда писать? — Почта',
      ),
    );
    const save = await button('Сохранить и проверить');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    expect(await screen.findByRole('heading', { name: 'Заявки с сайта' })).toBeInTheDocument();
    expect(bodyOf('POST /scenarios')).toEqual({
      agentId: 'b2',
      spec: { name: 'Собранный' },
      source: 'described',
      request: 'Заявку в таблицу\nКуда писать? — Почта',
    });
  });

  it('готовый сценарий — одним нажатием; без агента сначала просим его создать', async () => {
    const { bodyOf } = stubServer();
    const page = renderRoute('/scenarios/new');
    fireEvent.click(await button('Взять: Заявки с сайта'));
    await waitFor(() =>
      expect(bodyOf('POST /scenarios')).toEqual({
        agentId: 'b1',
        spec: { name: 'Заявки с сайта' },
        source: 'starter',
      }),
    );
    page.unmount();
    stubServer({ agents: 0 });
    renderRoute('/scenarios/new');
    expect(await screen.findByRole('link', { name: 'Создать агента' })).toBeInTheDocument();
  });

  it('форма: адрес один раз, ссылка для «Спасибо», последняя заявка — пример для пробы', async () => {
    const { state, bodyOf } = stubServer();
    renderRoute('/scenarios/sc1');
    fireEvent.click(await button('Получить адрес'));
    expect(await screen.findByRole('textbox', { name: 'Адрес для заявок' })).toHaveValue(
      'https://ketner.org/api/forms/wh1/secret',
    );
    expect(screen.getByRole('textbox', { name: 'Telegram' })).toHaveValue(
      'https://t.me/shop_bot?start=lead',
    );
    // Форма подключается здесь же, ссылки «Подключить» для неё нет.
    expect(screen.queryByRole('link', { name: /Форма сайта/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Подключить: Google Таблица' })).toHaveAttribute(
      'href',
      '/solutions/b1',
    );

    fireEvent.click(await button('Взять последнюю заявку с сайта'));
    expect(await screen.findByText(/заявок с формы не было/)).toBeInTheDocument();
    state.sample = { name: 'Анна', contact: '+77000000000' };
    fireEvent.click(await button('Взять последнюю заявку с сайта'));
    expect(await screen.findByDisplayValue('Анна')).toBeInTheDocument();
    expect(bodyOf('POST /scenarios/forms')).toEqual({ agentId: 'b1', kind: 'tilda' });
  });

  it('проба → включение: до пробы кнопка закрыта, строку можно убрать, чужой текст — текстом', async () => {
    const { state, bodyOf } = stubServer();
    state.detail.current.blockers.connect = [];
    renderRoute('/scenarios/sc1');
    expect(await button('Включить')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('имя'), { target: { value: 'Анна' } });
    state.replies['POST /scenarios/sc1/trial'] = {
      body: { passed: true, status: 'done', errorCode: null, actions: [row()] },
    };
    state.detail = {
      ...state.detail,
      current: { ...state.detail.current, trialPassed: true },
    };
    fireEvent.click(await button('Попробовать'));
    const card = (await screen.findByText('Строка в Google Таблице')).closest('article')!;
    expect(bodyOf('POST /scenarios/sc1/trial')).toEqual({ number: 1, example: { name: 'Анна' } });
    expect(card).toHaveTextContent(HOSTILE);
    expect(card.querySelector('img')).toBeNull();

    state.replies['POST /scenarios/actions/ac1/undo'] = {
      status: 409,
      body: { error: { code: 'row_changed', message: 'Вы изменили эту строку.' } },
    };
    fireEvent.click(within(card).getByRole('button', { name: 'Убрать строку' }));
    expect(await within(card).findByRole('alert')).toHaveTextContent('Вы изменили эту строку.');
    state.replies['POST /scenarios/actions/ac1/undo'] = {
      body: { action: row({ status: 'undone', undo: null }) },
    };
    fireEvent.click(within(card).getByRole('button', { name: 'Убрать строку' }));
    expect(await within(card).findByText('отменено')).toBeInTheDocument();

    const enable = await button('Включить');
    await waitFor(() => expect(enable).toBeEnabled());
    state.replies['POST /scenarios/sc1/enable'] = { body: { scenario: summary() } };
    state.detail = {
      ...state.detail,
      scenario: summary({ status: 'active', activeVersion: 1, version: 2 }),
    };
    fireEvent.click(enable);
    expect(await screen.findByText('Сценарий работает.')).toBeInTheDocument();
    expect(bodyOf('POST /scenarios/sc1/enable')).toEqual({ version: 1, number: 1 });
    expect(await button('Поставить на паузу')).toBeInTheDocument();
  });

  it('правка словами: сначала показываем, потом сохраняем; прежняя версия работает', async () => {
    const { state, bodyOf } = stubServer();
    state.detail.scenario = summary({ status: 'active', activeVersion: 1 });
    renderRoute('/scenarios/sc1');
    fireEvent.change(await screen.findByRole('textbox', { name: 'Изменить словами' }), {
      target: { value: 'Добавь город' },
    });
    fireEvent.click(await button('Изменить'));
    expect(await screen.findByText('Собранный')).toBeInTheDocument();
    expect(bodyOf('POST /scenarios/draft')).toMatchObject({ current: { name: 'Заявки с сайта' } });
    state.replies['PUT /scenarios/sc1'] = {
      body: {
        scenario: summary({ status: 'active', activeVersion: 1, currentVersion: 2, version: 2 }),
        current: { ...state.detail.current, number: 2 },
      },
    };
    fireEvent.click(await button('Сохранить изменения'));
    expect(await screen.findByText(/Сейчас работает прежняя версия/)).toBeInTheDocument();
    expect(await button('Включить новую версию')).toBeDisabled();
    expect(bodyOf('PUT /scenarios/sc1')).toEqual({
      version: 1,
      spec: { name: 'Собранный' },
      request: 'Добавь город',
    });
  });

  it('шаг, которого не умеем: сказано прямо, пробы нет, включить нельзя', async () => {
    const { state } = stubServer();
    state.detail.current.blockers.unsupportedSteps = ['row'];
    renderRoute('/scenarios/sc1');
    expect(await screen.findByText('пока не умеем')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Попробовать' })).toBeNull();
    expect(await button('Включить')).toBeDisabled();
  });
});
