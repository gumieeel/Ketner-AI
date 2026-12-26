import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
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
  options: {
    closed?: boolean;
    agents?: number;
    items?: ScenarioSummary[];
    month?: { used: number; limit: number };
  } = {},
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
    suggested: [] as Array<ScenarioView & { id: string }>,
    replies: {} as Record<string, Reply>,
    /** Журнал; страницы по две строки, как у сервера по `next`. */
    journal: [] as ScenarioAction[],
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
          body: {
            scenarios: (options.items ?? []).map((item) => ({
              week: { runs: 0, done: 0, failed: 0 },
              ...item,
            })),
            active: { count: 0, limit: 1 },
            month: options.month ?? null,
          },
        });
      case 'GET /scenarios/starters':
        return reply({ body: { starters: [{ id: 'site_leads', ...view() }] } });
      case 'GET /scenarios/suggested':
        return reply({ body: { suggested: state.suggested } });
      case 'POST /scenarios/draft':
        return reply({ body: state.draft });
      case 'POST /scenarios':
        return reply({ status: 201, body: state.detail });
      case 'GET /scenarios/actions': {
        const { searchParams } = url;
        const found = state.journal.filter(
          (item) =>
            (searchParams.get('waiting') !== '1' || item.status === 'waiting_owner') &&
            (!searchParams.get('scenario') || item.scenarioId === searchParams.get('scenario')),
        );
        const from = Number(searchParams.get('before') ?? 0);
        return reply({
          body: {
            actions: found.slice(from, from + 5),
            next: found.length > from + 5 ? String(from + 5) : null,
          },
        });
      }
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

  it('без тарифа: сколько действий осталось; кончились — что будет дальше', async () => {
    stubServer({ items: [summary()], month: { used: 12, limit: 100 } });
    renderRoute('/scenarios');
    expect(await screen.findByText('Без тарифа: 12 из 100 действий в этом месяце.')).toBeVisible();
    cleanup();
    stubServer({ items: [summary()], month: { used: 100, limit: 100 } });
    renderRoute('/scenarios');
    expect(await screen.findByText(/закончились \(100\)/)).toBeVisible();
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
      body: { passed: false, status: 'done', errorCode: null, actions: [] },
    };
    fireEvent.click(await button('Попробовать'));
    expect(await screen.findByText(/условия не сошлись/)).toBeInTheDocument();
    state.replies['POST /scenarios/sc1/trial'] = {
      body: { passed: false, status: 'running', errorCode: null, actions: [] },
    };
    fireEvent.click(await button('Попробовать'));
    expect(await screen.findByText(/Проба ещё идёт/)).toBeInTheDocument();
    state.replies['POST /scenarios/sc1/trial'] = {
      body: { passed: false, status: 'failed', errorCode: 'model_unavailable', actions: [] },
    };
    fireEvent.click(await button('Попробовать'));
    expect(await screen.findByText(/ИИ не ответил/)).toBeInTheDocument();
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

  it('журнал: страницы, «Ждут вас», решение с крайним сроком', async () => {
    const { state, bodyOf } = stubServer({
      items: [summary(), summary({ id: 'sc2', name: 'Итог дня' })],
    });
    const wait = row({
      id: 'ac6',
      scenarioId: 'sc2',
      trial: false,
      status: 'waiting_owner',
      decisionUntil: '2026-12-25T10:00:00.000Z',
      undo: null,
    });
    state.journal = [...[1, 2, 3, 4, 5].map((n) => row({ id: `ac${n}` })), wait];
    renderRoute('/scenarios/journal');
    expect(await screen.findAllByText('Строка в Google Таблице')).toHaveLength(5);
    expect(document.querySelector('article img')).toBeNull();
    fireEvent.click(await button('Показать ещё'));
    await waitFor(() => expect(screen.getAllByText('Строка в Google Таблице')).toHaveLength(6));
    expect(screen.queryByRole('button', { name: 'Показать ещё' })).toBeNull();

    fireEvent.click(await button('Ждут вас'));
    await waitFor(() => expect(screen.getAllByText('Строка в Google Таблице')).toHaveLength(1));
    const card = screen.getByText('Строка в Google Таблице').closest('article')!;
    expect(card).toHaveTextContent('Итог дня');
    expect(card).toHaveTextContent(/Решите до/);
    state.replies['POST /scenarios/actions/ac6/decision'] = {
      body: { action: { ...wait, status: 'declined' } },
    };
    fireEvent.click(within(card).getByRole('button', { name: 'Отклонить' }));
    expect(await within(card).findByText('вы отклонили')).toBeInTheDocument();
    expect(bodyOf('POST /scenarios/actions/ac6/decision')).toEqual({ approve: false });
  });

  it('«Ждут вас» — на первом экране; журнал не ответил — список всё равно виден', async () => {
    const { state } = stubServer({ items: [summary({ status: 'active' })] });
    state.journal = [1, 2, 3, 4].map((n) =>
      row({ id: `ac${n}`, status: 'waiting_owner', undo: null }),
    );
    const page = renderRoute('/scenarios');
    const waits = await screen.findByRole('region', { name: 'Ждут вас' });
    expect(within(waits).getAllByRole('button', { name: 'Подтвердить' })).toHaveLength(3);
    expect(within(waits).getByRole('link', { name: 'Показать все' })).toHaveAttribute(
      'href',
      '/scenarios/journal?waiting=1',
    );
    page.unmount();
    state.replies['GET /scenarios/actions'] = {
      status: 500,
      body: { error: { code: 'internal', message: 'Сбой' } },
    };
    renderRoute('/scenarios');
    expect(await screen.findByText('работает')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Ждут вас' })).toBeNull();
  });

  it('сделка в журнале: свои подписи, чужой текст — текстом, примечание не записалось', async () => {
    const { state } = stubServer({ items: [summary()] });
    state.journal = [
      row({
        action: 'record.create_external',
        details: { title: HOSTILE, amount: 150000, name: null, note: 'цвет', noteMissing: true },
        targetUrl: 'https://studio.amocrm.ru/leads/detail/9001',
      }),
    ];
    renderRoute('/scenarios/journal');
    const card = (await screen.findByText('Сделка в amoCRM')).closest('article')!;
    expect(card).toHaveTextContent(`Название: ${HOSTILE}`);
    expect(card).toHaveTextContent('Сумма: 150000');
    expect(card).not.toHaveTextContent('Имя:');
    expect(card).toHaveTextContent('Примечание к сделке не записалось.');
    expect(card.querySelector('img')).toBeNull();
    expect(within(card).getByRole('link', { name: 'Открыть сделку' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Закрыть сделку' })).toBeInTheDocument();
  });

  it('сделка в Bitrix24 в журнале: названа верно, причина отказа — словами', async () => {
    const { state } = stubServer({ items: [summary()] });
    state.journal = [
      row({
        action: 'record.create_external',
        status: 'failed',
        errorCode: 'forbidden',
        details: { crm: 'bitrix24', title: 'Кухня' },
      }),
    ];
    renderRoute('/scenarios/journal');
    const card = (await screen.findByText('Сделка в Bitrix24')).closest('article')!;
    expect(card).toHaveTextContent('У сотрудника, который создал ссылку Bitrix24, нет прав');
  });

  it('сообщение клиенту в журнале: кому и что, чужой текст — текстом', async () => {
    const { state } = stubServer({ items: [summary()] });
    state.journal = [
      row({ action: 'message.send', details: { booking: 'bk1', to: 'Анна', text: HOSTILE } }),
      row({
        id: 'ac-stop',
        action: 'message.send',
        status: 'failed',
        errorCode: 'stopped',
        details: { to: 'Дана', blocked: 'stopped' },
      }),
    ];
    renderRoute('/scenarios/journal');
    const card = (await screen.findByText('Анна')).closest('article')!;
    expect(card).toHaveTextContent('Сообщение клиенту');
    expect(card).toHaveTextContent(HOSTILE);
    expect(card).not.toHaveTextContent('bk1');
    expect(card.querySelector('img')).toBeNull();
    const stopped = screen.getByText('Клиент просил не писать.').closest('article')!;
    expect(stopped).toHaveTextContent('Дана');
  });

  it('за неделю: числа с сервера; работает, но не срабатывал — сказано прямо', async () => {
    const worked = { ...summary({ status: 'active' }), week: { runs: 14, done: 22, failed: 1 } };
    stubServer({
      items: [worked, summary({ id: 'sc2', status: 'active' }), summary({ id: 'sc3' })],
    });
    renderRoute('/scenarios');
    expect(await screen.findByText(/За неделю: запусков 14, действий 22/)).toHaveTextContent(
      'не получилось 1',
    );
    expect(screen.getAllByText('За неделю не срабатывал.')).toHaveLength(1);
  });

  it('по анализу: предложения над готовыми, чужая разметка — текстом; взятое помечено «analysis»', async () => {
    const { calls, state } = stubServer();
    state.suggested = [{ id: 'o1', ...view(HOSTILE) }];
    renderRoute('/scenarios/new?analysis=an1');
    const section = await screen.findByRole('region', { name: 'По вашему анализу' });
    expect(within(section).getByText(HOSTILE)).toBeInTheDocument();
    expect(section.querySelector('img')).toBeNull();
    fireEvent.click(within(section).getByRole('button', { name: /^Взять/ }));
    await waitFor(() =>
      expect(calls.find((call) => call.key === 'POST /scenarios')?.body).toMatchObject({
        source: 'analysis',
      }),
    );
  });

  it('анализа нет — раздела нет, готовые на месте', async () => {
    stubServer();
    renderRoute('/scenarios/new');
    expect(await screen.findByRole('region', { name: 'Или возьмите готовый' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'По вашему анализу' })).toBeNull();
  });
});
