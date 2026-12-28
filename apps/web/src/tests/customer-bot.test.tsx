import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { BotDiagram, BotOverview, SolutionDetails } from '@/features/builder/api';
import { setSiteFeatures } from '@/lib/features';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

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

function stubFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const call = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname + url.search,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    return handler(call);
  });
  return calls;
}

/** Кнопка «Оставить заявку» под ответом бота с этим текстом. */
function offerButton(reply: string) {
  const item = screen.getByText(reply).closest('li')!;
  return within(item).getByRole('button', { name: 'Оставить заявку' });
}

/** Постоянная кнопка «Оставить заявку» в шапке чата. */
function headerButton() {
  return within(screen.getByRole('banner')).getByRole('button', { name: 'Оставить заявку' });
}

const BOT = {
  slug: 'lisa-shop',
  name: 'Лиса',
  greeting: 'Здравствуйте! Чем помочь?',
  quickReplies: ['Доставка', 'Цены'],
  language: 'ru',
  status: 'active',
};

describe('страница бота для клиентов /b/:slug', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    window.localStorage.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('приветствие и кнопки; ответ бота; «не знаю» — форма заявки уходит владельцу', async () => {
    let replies = 0;
    const calls = stubFetch((call) => {
      if (call.path === '/api/b/lisa-shop') return json(200, { bot: BOT });
      if (call.path === '/api/b/lisa-shop/messages') {
        replies += 1;
        return json(200, {
          conversationId: 'conv-1',
          message: {
            id: `a${replies}`,
            role: 'assistant',
            content: replies === 1 ? 'Доставка по городу — 1 500 ₸.' : 'Уточнит сотрудник.',
            offerContact: replies > 1,
            status: 'complete',
            createdAt: '2026-11-01T10:00:00.000Z',
          },
        });
      }
      if (call.path === '/api/b/lisa-shop/leads') return json(201, { ok: true });
      return json(404, { error: { code: 'not_found' } });
    });
    renderRoute('/b/lisa-shop');

    expect(await screen.findByRole('heading', { level: 1, name: 'Лиса' })).toBeVisible();
    expect(screen.getByText('Здравствуйте! Чем помочь?')).toBeVisible();
    // Нет ссылок внутрь Ketner: страница живёт во фрейме на чужих сайтах.
    for (const link of screen.getAllByRole('link')) {
      expect(link).toHaveAttribute('target', '_blank');
    }

    fireEvent.click(screen.getByRole('button', { name: 'Доставка' }));
    expect(await screen.findByText('Доставка по городу — 1 500 ₸.')).toBeVisible();
    const first = calls.find((call) => call.path === '/api/b/lisa-shop/messages')!;
    expect(first.body?.content).toBe('Доставка');
    expect(String(first.body?.visitorId)).toMatch(/^v_[a-z0-9]{24}$/);
    expect(first.body?.conversationId).toBeUndefined();
    // Кнопки частых вопросов — только до первого вопроса.
    expect(screen.queryByRole('button', { name: 'Цены' })).toBeNull();

    fireEvent.change(screen.getByLabelText('Ваше сообщение'), {
      target: { value: 'А в Астану?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    expect(await screen.findByText('Уточнит сотрудник.')).toBeVisible();
    const second = calls.filter((call) => call.path === '/api/b/lisa-shop/messages')[1]!;
    expect(second.body?.conversationId).toBe('conv-1');

    // Форма свёрнута: под ответом — кнопка «Оставить заявку», форма раскрывается по нажатию.
    expect(screen.queryByRole('form')).toBeNull();
    fireEvent.click(offerButton('Уточнит сотрудник.'));
    const form = await screen.findByRole('form', { name: 'Оставьте контакт — вам ответят' });
    expect(within(form).getByLabelText('Вопрос')).toHaveValue('А в Астану?');
    fireEvent.change(within(form).getByLabelText('Имя'), { target: { value: 'Анна' } });
    fireEvent.change(within(form).getByLabelText('Телефон, мессенджер или почта'), {
      target: { value: '+7 700 000 00 00' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Отправить заявку' }));
    expect(await screen.findByText('Спасибо! Заявка отправлена — с вами свяжутся.')).toBeVisible();
    const lead = calls.find((call) => call.path === '/api/b/lisa-shop/leads')!;
    expect(lead.body).toMatchObject({
      name: 'Анна',
      contact: '+7 700 000 00 00',
      question: 'А в Астану?',
      conversationId: 'conv-1',
    });
  });

  it('после перезагрузки переписка восстанавливается; неизвестный адрес — «не найден»', async () => {
    window.localStorage.setItem('ketner.bot_visitor', 'v_abcdefghijklmnopqrstuvwx');
    window.localStorage.setItem('ketner.bot_conversation.lisa-shop', 'conv-9');
    const calls = stubFetch((call) => {
      if (call.path === '/api/b/lisa-shop') return json(200, { bot: BOT });
      if (call.path.startsWith('/api/b/lisa-shop/conversations/conv-9')) {
        return json(200, {
          messages: [
            {
              id: 'u1',
              role: 'user',
              content: 'Есть розы?',
              offerContact: false,
              status: 'complete',
              createdAt: '2026-11-01T10:00:00.000Z',
            },
            {
              id: 'a1',
              role: 'assistant',
              content: 'Да, есть.',
              offerContact: false,
              status: 'complete',
              createdAt: '2026-11-01T10:00:01.000Z',
            },
          ],
        });
      }
      return json(404, { error: { code: 'bot_not_found' } });
    });
    renderRoute('/b/lisa-shop');
    expect(await screen.findByText('Да, есть.')).toBeVisible();
    expect(calls.some((call) => call.path.includes('visitorId=v_abcdefghijklmnopqrstuvwx'))).toBe(
      true,
    );

    renderRoute('/b/nobody');
    expect(await screen.findByRole('heading', { name: 'Бот не найден' })).toBeVisible();
  });
});

/** Бот в кабинете владельца (общие данные тестов кабинета). */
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

describe('кабинет бота: ссылка, код для сайта, заявки, исправление ответа', () => {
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
    vi.unstubAllGlobals();
  });

  it('уведомления о заявках: письмо и Telegram переключаются сразу; Telegram не привязан — подсказка', async () => {
    const details = botDetails();
    let overview: BotOverview = {
      ...botOverview(),
      settings: { ...botOverview().settings, leadNotify: { email: true, telegram: true } },
      leadNotify: { telegramLinked: false },
    };
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot' && call.method === 'GET') return json(200, overview);
      if (path === '/b1/bot' && call.method === 'PUT') {
        overview = { ...overview, settings: { ...overview.settings, ...call.body } };
        return json(200, overview);
      }
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') return json(200, { conversations: [] });
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');

    const card = await screen.findByTestId('lead-notify-card');
    const email = within(card).getByRole('checkbox', { name: 'По почте' });
    const telegram = within(card).getByRole('checkbox', { name: 'В Telegram — бот Ketner' });
    expect(email).toBeChecked();
    expect(telegram).toBeChecked();
    expect(within(card).getByText(/Telegram не привязан к вашему аккаунту/)).toBeVisible();
    expect(within(card).getByRole('link', { name: 'Привязать в настройках' })).toHaveAttribute(
      'href',
      '/settings',
    );

    fireEvent.click(email);
    await waitFor(() => expect(email).not.toBeChecked());
    const put = calls.filter((call) => call.method === 'PUT' && call.path.endsWith('/b1/bot'));
    expect(put.at(-1)?.body).toEqual({ leadNotify: { email: false, telegram: true } });

    // Telegram выключен — подсказки о привязке нет.
    fireEvent.click(telegram);
    await waitFor(() => expect(telegram).not.toBeChecked());
    expect(within(card).queryByText(/Telegram не привязан/)).toBeNull();

    // Сохранение формы настроек не трогает уведомления.
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === 'PUT').length).toBe(put.length + 2),
    );
    expect(calls.filter((call) => call.method === 'PUT').at(-1)?.body).not.toHaveProperty(
      'leadNotify',
    );
  });

  /** Ширина контейнера схемы: ResizeObserver сообщает её сразу при наблюдении. */
  function containerWidth(px: number) {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe() {
          this.callback(
            [{ contentRect: { width: px } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
        }
        unobserve() {}
        disconnect() {}
      },
    );
  }

  function diagramPage() {
    const details = botDetails();
    let overview: BotOverview = {
      ...botOverview(),
      settings: { ...botOverview().settings, leadNotify: { email: true, telegram: true } },
      leadNotify: { telegramLinked: true },
    };
    const diagram: BotDiagram = {
      nodes: [
        { id: 'trigger', kind: 'trigger', label: 'Клиент пишет агенту', level: 0, row: 0 },
        {
          id: 'agent:bot',
          kind: 'agent',
          label: 'Агент «Ketner AI — ассистент поддержки»',
          level: 1,
          row: 0,
        },
        { id: 'event:lead.created', kind: 'event', label: 'Новая заявка', level: 2, row: 0 },
        {
          id: 'step:lead_to_sheet:step-1',
          kind: 'step',
          label: 'Строка в таблицу',
          risk: 'low',
          level: 3,
          row: 0,
        },
        {
          id: 'step:lead_to_manager:step-1',
          kind: 'step',
          label: 'Уведомление вам',
          risk: 'low',
          state: 'ok',
          stateLabel: 'почта, Telegram',
          level: 3,
          row: 1,
        },
        {
          id: 'service:spreadsheets_sync',
          kind: 'service',
          label: 'Google Таблица',
          state: 'paused',
          stateLabel: 'пауза: тариф не активен',
          level: 4,
          row: 0,
        },
      ],
      edges: [
        { from: 'trigger', to: 'agent:bot' },
        { from: 'agent:bot', to: 'event:lead.created' },
        { from: 'event:lead.created', to: 'step:lead_to_sheet:step-1' },
        { from: 'event:lead.created', to: 'step:lead_to_manager:step-1' },
        { from: 'step:lead_to_sheet:step-1', to: 'service:spreadsheets_sync' },
      ],
      description: [
        'Клиент пишет агенту → Агент «Ketner AI — ассистент поддержки»',
        'Агент «Ketner AI — ассистент поддержки» → Новая заявка',
      ],
    };
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot/diagram') return json(200, diagram);
      if (path === '/b1/bot' && call.method === 'GET') return json(200, overview);
      if (path === '/b1/bot' && call.method === 'PUT') {
        overview = { ...overview, settings: { ...overview.settings, ...call.body } };
        return json(200, overview);
      }
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') return json(200, { conversations: [] });
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');
    return { calls, diagram };
  }

  it('схема в колонке кабинета (650 px): список сверху вниз, все узлы видны, SVG нет', async () => {
    containerWidth(650);
    const { calls, diagram } = diagramPage();

    const section = await screen.findByTestId('process-diagram');
    expect(screen.getByRole('heading', { name: 'Как работает агент' })).toBeVisible();
    expect(section).toHaveAttribute('data-view', 'list');
    expect(within(section).queryByRole('img')).toBeNull();
    expect(section.querySelector('.overflow-x-auto')).toBeNull();
    const list = within(section).getByRole('list', { name: 'Схема работы агента' });
    expect(list.querySelectorAll('[data-chain]')).toHaveLength(diagram.nodes.length);
    for (const node of diagram.nodes) {
      expect(within(list).getByText(node.label)).toBeVisible();
    }
    // Имя бота целиком; таблица — в ветке «Строка в таблицу», а не после уведомления.
    expect(within(list).getByText('Агент «Ketner AI — ассистент поддержки»')).toBeVisible();
    const branch = list.querySelector('[data-chain="step:lead_to_sheet:step-1"]') as HTMLElement;
    expect(branch.querySelector('[data-chain="service:spreadsheets_sync"]')).not.toBeNull();
    const notice = list.querySelector('[data-chain="step:lead_to_manager:step-1"]') as HTMLElement;
    expect(notice.querySelector('[data-chain="service:spreadsheets_sync"]')).toBeNull();
    expect(within(list).getByText('пауза: тариф не активен')).toBeVisible();

    // Сохранили переключатель — схема запрашивается снова.
    const before = calls.filter((call) => call.path.endsWith('/b1/bot/diagram')).length;
    const card = await screen.findByTestId('lead-notify-card');
    fireEvent.click(within(card).getByRole('checkbox', { name: 'По почте' }));
    await waitFor(() =>
      expect(calls.filter((call) => call.path.endsWith('/b1/bot/diagram')).length).toBe(before + 1),
    );
  });

  it('схема шириной 1100 px: SVG целиком в масштабе 1, описание текстом — вне рисунка', async () => {
    containerWidth(1100);
    diagramPage();

    const section = await screen.findByTestId('process-diagram');
    await waitFor(() => expect(section).toHaveAttribute('data-view', 'diagram'));
    const svg = within(section).getByRole('img', { name: 'Схема работы агента' });
    expect(Number(svg.getAttribute('width'))).toBeLessThanOrEqual(1100);
    expect(svg.getAttribute('viewBox')).toBe(
      `0 0 ${svg.getAttribute('width')} ${svg.getAttribute('height')}`,
    );
    expect(within(section).queryByRole('list', { name: 'Схема работы агента' })).toBeNull();
    // Шесть узлов и пять связей; второй строкой — состояние или риск.
    expect(svg.querySelectorAll('[data-node]')).toHaveLength(6);
    expect(svg.querySelectorAll('path[marker-end]')).toHaveLength(5);
    expect(svg.querySelector('[data-node="service:spreadsheets_sync"]')?.textContent).toMatch(
      /пауза: тариф не активен/,
    );
    expect(svg.querySelector('[data-node="step:lead_to_sheet:step-1"]')?.textContent).toMatch(
      /риск низкий/,
    );
    // Длинное имя бота — в две строки, полностью — в подсказке.
    const bot = svg.querySelector('[data-node="agent:bot"]')!;
    expect(bot.querySelectorAll('text:first-of-type tspan')).toHaveLength(2);
    expect(bot.querySelector('title')?.textContent).toBe('Агент «Ketner AI — ассистент поддержки»');
    // Описание — то же текстом, на него ссылается схема; оно не внутри прокрутки и не внутри SVG.
    const description = document.getElementById(svg.getAttribute('aria-describedby')!)!;
    expect(description.textContent).toMatch(/Клиент пишет агенту → Агент «Ketner AI/);
    expect(svg.contains(description)).toBe(false);
    expect(section.querySelector('.overflow-x-auto')).toBeNull();
  });

  it('схема недоступна (старый сервер) — раздела нет, остальная страница работает', async () => {
    const details = botDetails();
    stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot') return json(200, botOverview());
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') return json(200, { conversations: [] });
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');
    expect(await screen.findByRole('heading', { name: 'Заявки' })).toBeVisible();
    expect(screen.queryByTestId('process-diagram')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Как работает агент' })).toBeNull();
  });

  it('ссылка из «Входящих» (?conversation=) сразу открывает этот разговор, чужой id — ничего', async () => {
    const conversation = (id: string) => ({
      id,
      solutionId: 'b1',
      messageCount: 1,
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z',
    });
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, botDetails());
      if (path === '/b1/bot') return json(200, botOverview());
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') {
        return json(200, { conversations: [conversation('c1'), conversation('c2')] });
      }
      if (path === '/b1/conversations/c2') {
        return json(200, {
          messages: [
            {
              id: 'm1',
              conversationId: 'c2',
              role: 'user',
              content: 'Можно на завтра?',
              model: null,
              offerContact: false,
              status: 'complete',
              chargedCredits: 0,
              createdAt: '2026-11-01T10:00:00.000Z',
            },
          ],
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1?conversation=c2');
    expect(await screen.findByText('Можно на завтра?')).toBeVisible();
    const toggles = screen.getAllByRole('button', { name: /Сообщений: 1/ });
    expect(toggles.map((button) => button.getAttribute('aria-expanded'))).toEqual([
      'false',
      'true',
    ]);
    expect(calls.filter((call) => call.path.includes('/conversations/c1'))).toHaveLength(0);
  });

  it('владелец видит, где живёт бот, заявки и исправляет ответ из диалога', async () => {
    const details = botDetails();
    let overview: BotOverview = botOverview();
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot' && call.method === 'GET') return json(200, overview);
      if (path === '/b1/bot' && call.method === 'PUT') {
        overview = { ...overview, settings: { ...overview.settings, ...call.body } };
        return json(200, overview);
      }
      if (path === '/b1/leads') {
        return json(200, {
          leads: [
            {
              id: 'l1',
              solutionId: 'b1',
              conversationId: 'c1',
              name: 'Анна',
              contact: '+7 700 000 00 00',
              question: 'Букет на завтра',
              status: 'new',
              createdAt: '2026-11-01T10:00:00.000Z',
              updatedAt: '2026-11-01T10:00:00.000Z',
            },
          ],
        });
      }
      if (path === '/b1/conversations') {
        return json(200, {
          conversations: [
            {
              id: 'c1',
              solutionId: 'b1',
              messageCount: 2,
              createdAt: '2026-11-01T10:00:00.000Z',
              updatedAt: '2026-11-01T10:00:00.000Z',
            },
          ],
        });
      }
      if (path === '/b1/conversations/c1') {
        return json(200, {
          messages: [
            {
              id: 'm1',
              conversationId: 'c1',
              role: 'user',
              content: 'До скольки работаете?',
              model: null,
              offerContact: false,
              status: 'complete',
              chargedCredits: 0,
              createdAt: '2026-11-01T10:00:00.000Z',
            },
            {
              id: 'm2',
              conversationId: 'c1',
              role: 'assistant',
              content: 'Уточнит сотрудник.',
              model: null,
              offerContact: true,
              status: 'complete',
              chargedCredits: 2,
              createdAt: '2026-11-01T10:00:01.000Z',
            },
          ],
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');

    expect(await screen.findByText('https://ketner.org/b/lisa-shop')).toBeVisible();
    expect(
      screen.getByText(
        '<script src="https://ketner.org/widget.js" data-bot="lisa-shop" async></script>',
      ),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Открыть страницу агента' })).toHaveAttribute(
      'href',
      '/b/lisa-shop',
    );
    // Задача 0b: остатка кредитов и «хватит на N дней» в кабинете бота нет.
    expect(screen.queryByText(/хватит примерно/)).toBeNull();
    expect(screen.queryByText(/На балансе/)).toBeNull();
    // У бота нет чата владельца: он отвечает на своей странице.
    expect(screen.queryByRole('link', { name: 'Открыть чат' })).toBeNull();
    expect(await screen.findByText('Букет на завтра')).toBeVisible();

    fireEvent.click(await screen.findByRole('button', { name: /Сообщений: 2/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Исправить ответ' }));
    fireEvent.change(screen.getByLabelText(/Как агент должен был ответить/), {
      target: { value: 'С 9 до 20 каждый день.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить исправление' }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
        corrections: [{ question: 'До скольки работаете?', answer: 'С 9 до 20 каждый день.' }],
      }),
    );
    // Исправление сразу видно в настройках страницы.
    expect(await screen.findByDisplayValue('С 9 до 20 каждый день.')).toBeVisible();
  });

  it('👍/👎 в «Диалогах»: оценка сохраняется, повтор снимает, 👎 открывает исправление; «ответа не было»', async () => {
    const details = botDetails();
    const ratings: Array<unknown> = [];
    let failNext = false;
    const answer = {
      id: 'm2',
      conversationId: 'c1',
      role: 'assistant',
      content: 'Это уточнит сотрудник.',
      model: { id: 'auto', name: 'Auto' },
      offerContact: true,
      noAnswer: true,
      status: 'complete',
      chargedCredits: 0,
      createdAt: '2026-11-01T10:00:01.000Z',
    };
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot') return json(200, botOverview());
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') {
        return json(200, {
          conversations: [
            {
              id: 'c1',
              solutionId: 'b1',
              messageCount: 2,
              createdAt: '2026-11-01T10:00:00.000Z',
              updatedAt: '2026-11-01T10:00:01.000Z',
            },
          ],
        });
      }
      if (path === '/b1/conversations/c1/messages/m2/rating' && call.method === 'PUT') {
        if (failNext) {
          failNext = false;
          return json(500, { error: { code: 'internal', message: 'Сбой' } });
        }
        ratings.push(call.body?.rating);
        const rating = call.body?.rating;
        return json(200, { message: { ...answer, ...(rating ? { rating } : {}) } });
      }
      if (path === '/b1/conversations/c1') {
        return json(200, {
          messages: [
            {
              id: 'm1',
              conversationId: 'c1',
              role: 'user',
              content: 'Работаете в праздники?',
              model: null,
              offerContact: false,
              status: 'complete',
              chargedCredits: 0,
              createdAt: '2026-11-01T10:00:00.000Z',
            },
            answer,
          ],
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');
    fireEvent.click(await screen.findByRole('button', { name: /Сообщений: 2/ }));
    expect(await screen.findByText(/Ответа не было в ваших данных/)).toBeVisible();
    const group = screen.getByRole('group', { name: 'Оценка ответа' });
    const good = within(group).getByRole('button', { name: 'Хороший ответ' });
    const bad = within(group).getByRole('button', { name: 'Плохой ответ' });
    // У сообщения клиента оценок нет.
    expect(screen.getAllByRole('group', { name: 'Оценка ответа' })).toHaveLength(1);

    fireEvent.click(good);
    await waitFor(() => expect(ratings).toEqual(['good']));
    expect(good).toHaveAttribute('aria-pressed', 'true');

    // 👎: оценка и сразу форма «как надо было ответить» с подсказкой.
    fireEvent.click(bad);
    await waitFor(() => expect(ratings).toEqual(['good', 'bad']));
    expect(bad).toHaveAttribute('aria-pressed', 'true');
    expect(good).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByLabelText(/Напишите, как агент должен был ответить/)).toBeVisible();

    // Повторное 👎 снимает оценку.
    fireEvent.click(bad);
    await waitFor(() => expect(ratings).toEqual(['good', 'bad', null]));
    expect(bad).toHaveAttribute('aria-pressed', 'false');

    // Не сохранилось — оценка возвращается, видна ошибка.
    failNext = true;
    fireEvent.click(good);
    await waitFor(() => expect(good).toHaveAttribute('aria-pressed', 'false'));
    expect(await screen.findByText('Сбой')).toBeVisible();
    expect(
      calls.filter((call) => call.path === '/api/solutions/b1/conversations/c1/messages/m2/rating'),
    ).toHaveLength(4);
  });

  it('👎 → исправление и вопрос «Проверки агента» одной кнопкой (флажок включён по умолчанию)', async () => {
    let details = botDetails();
    let overview = botOverview();
    const cases: Array<Record<string, unknown> | null> = [];
    const answer = {
      id: 'm2',
      conversationId: 'c1',
      role: 'assistant',
      content: 'Не знаю.',
      model: { id: 'auto', name: 'Auto' },
      offerContact: false,
      status: 'complete',
      chargedCredits: 0,
      createdAt: '2026-11-01T10:00:01.000Z',
    };
    stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot' && call.method === 'PUT') {
        overview = {
          ...overview,
          settings: { ...overview.settings, ...(call.body as object) },
        } as BotOverview;
        return json(200, overview);
      }
      if (path === '/b1/bot') return json(200, overview);
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') {
        return json(200, {
          conversations: [
            {
              id: 'c1',
              solutionId: 'b1',
              messageCount: 2,
              createdAt: '2026-11-01T10:00:00.000Z',
              updatedAt: '2026-11-01T10:00:01.000Z',
            },
          ],
        });
      }
      if (path === '/b1/conversations/c1/messages/m2/rating') {
        return json(200, { message: { ...answer, rating: call.body?.rating } });
      }
      if (path === '/b1/cases' && call.method === 'POST') {
        cases.push(call.body);
        details = {
          ...details,
          cases: [
            ...details.cases,
            { id: `k${cases.length}`, ...(call.body as { input: string; criteria: string[] }) },
          ],
        } as SolutionDetails;
        return json(200, details);
      }
      if (path === '/b1/conversations/c1') {
        return json(200, {
          messages: [
            {
              id: 'm1',
              conversationId: 'c1',
              role: 'user',
              content: 'Работаете в праздники?',
              model: null,
              offerContact: false,
              status: 'complete',
              chargedCredits: 0,
              createdAt: '2026-11-01T10:00:00.000Z',
            },
            answer,
          ],
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');
    fireEvent.click(await screen.findByRole('button', { name: /Сообщений: 2/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Плохой ответ' }));
    const box = await screen.findByRole('checkbox', {
      name: /Добавить вопрос в «Проверку агента»/,
    });
    expect(box).toBeChecked();
    fireEvent.change(screen.getByLabelText(/Напишите, как агент должен был ответить/), {
      target: { value: 'Да, в праздники с 10 до 18. 1 января выходной.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить исправление' }));
    expect(
      await screen.findByText('Сохранено. Вопрос добавлен в «Проверку агента».'),
    ).toBeVisible();
    expect(cases).toEqual([
      {
        input: 'Работаете в праздники?',
        criteria: ['По смыслу говорит: «Да, в праздники с 10 до 18. 1 января выходной.»'],
      },
    ]);
    expect(overview.settings.corrections).toEqual([
      {
        question: 'Работаете в праздники?',
        answer: 'Да, в праздники с 10 до 18. 1 января выходной.',
      },
    ]);
  });

  it('«Удалить разговор»: подтверждение, отмена, удаление — разговора и заявки из него больше нет', async () => {
    const details = botDetails();
    let conversations = [
      {
        id: 'c1',
        solutionId: 'b1',
        messageCount: 1,
        createdAt: '2026-11-01T10:00:00.000Z',
        updatedAt: '2026-11-01T10:00:00.000Z',
      },
    ];
    let leads = [
      {
        id: 'l1',
        solutionId: 'b1',
        conversationId: 'c1',
        name: 'Анна',
        contact: '+7 700 000 00 00',
        question: 'Букет на завтра',
        status: 'new',
        createdAt: '2026-11-01T10:00:00.000Z',
        updatedAt: '2026-11-01T10:00:00.000Z',
      },
    ];
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot') return json(200, botOverview());
      if (path === '/b1/leads') return json(200, { leads });
      if (path === '/b1/conversations') return json(200, { conversations });
      if (path === '/b1/conversations/c1' && call.method === 'DELETE') {
        conversations = [];
        leads = [];
        return json(200, { deleted: true, leads: 1 });
      }
      if (path === '/b1/conversations/c1') {
        return json(200, {
          messages: [
            {
              id: 'm1',
              conversationId: 'c1',
              role: 'user',
              content: 'Есть доставка?',
              model: null,
              offerContact: false,
              status: 'complete',
              chargedCredits: 0,
              createdAt: '2026-11-01T10:00:00.000Z',
            },
          ],
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');
    expect(await screen.findByText('Букет на завтра')).toBeVisible();

    fireEvent.click(await screen.findByRole('button', { name: /Сообщений: 1/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить разговор' }));
    const confirm = screen.getByText(/Удалить разговор без возврата\?/);
    expect(confirm.closest('[role="alert"]')).not.toBeNull();
    expect(confirm).toHaveTextContent(/Копии заявок.*останутся у вас/);
    // Записей агента-работника нет (раздел закрыт) — строки о записях нет.
    expect(screen.queryByText(/Записи клиента из этого разговора/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Удалить разговор' }));
    const overviewLoads = calls.filter((call) => call.path === '/api/solutions/b1/bot').length;
    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }));
    expect(await screen.findByText('Разговор удалён, заявок из него удалено: 1.')).toBeVisible();
    expect(
      calls.filter(
        (call) => call.method === 'DELETE' && call.path === '/api/solutions/b1/conversations/c1',
      ),
    ).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Сообщений: 1/ })).toBeNull();
    // Заявки и счётчики загружаются заново: заявки из разговора больше нет.
    await waitFor(() => expect(screen.queryByText('Букет на завтра')).toBeNull());
    await waitFor(() =>
      expect(calls.filter((call) => call.path === '/api/solutions/b1/bot').length).toBeGreaterThan(
        overviewLoads,
      ),
    );
  });

  it('«Удалить разговор» с записями агента-работника: окно говорит, что записи останутся в «Записях»', async () => {
    const details = botDetails();
    const conversation = (id: string) => ({
      id,
      solutionId: 'b1',
      messageCount: 1,
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z',
    });
    const workday = [{ from: '10:00', to: '19:00' }];
    stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot') return json(200, botOverview());
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') {
        return json(200, { conversations: [conversation('c1'), conversation('c2')] });
      }
      if (path === '/b1/conversations/c1' || path === '/b1/conversations/c2') {
        return json(200, { messages: [] });
      }
      if (path === '/b1/worker') {
        return json(200, {
          worker: {
            available: true,
            platform: true,
            google: 'connected',
            problems: [],
            settings: {
              enabled: true,
              timeZone: 'Europe/Moscow',
              services: [{ key: 's1', name: 'Стрижка', minutes: 60 }],
              hours: {
                mon: workday,
                tue: workday,
                wed: workday,
                thu: workday,
                fri: workday,
                sat: [],
                sun: [],
              },
              slotStepMinutes: 30,
              bufferMinutes: 0,
              minLeadHours: 2,
              horizonDays: 30,
              perCustomerActive: 2,
              requirePhone: false,
              confirm: {
                create: 'auto',
                change: 'auto_before',
                changeBeforeHours: 24,
                autoPerDay: 20,
              },
              reminders: { enabled: false, hour: 18 },
            },
          },
        });
      }
      if (path === '/b1/bookings') {
        return json(200, {
          bookings: [
            {
              id: 'bk' + 'c'.repeat(24),
              conversationId: 'c1',
              serviceKey: 's1',
              serviceName: 'Стрижка',
              startsAt: '2026-12-20T07:00:00.000Z',
              endsAt: '2026-12-20T08:00:00.000Z',
              customerName: 'Вера',
              customerContact: null,
              channel: 'telegram',
              status: 'confirmed',
              confirmedBy: 'auto',
              rescheduledFrom: null,
              calendarSynced: true,
              conversationDeleted: false,
              calendar: 'synced',
              createdAt: '2026-12-13T10:00:00.000Z',
            },
          ],
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');
    expect(await screen.findByRole('heading', { name: 'Запись клиентов' })).toBeVisible();
    expect(await screen.findByText(/Вера/)).toBeVisible();
    const [first, second] = await screen.findAllByRole('button', { name: /Сообщений: 1/ });
    fireEvent.click(first!);
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить разговор' }));
    expect(
      screen.getByText(
        'Записи клиента из этого разговора останутся в «Записях» — удалить их можно там.',
      ),
    ).toBeVisible();
    fireEvent.click(second!);
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить разговор' }));
    expect(screen.queryByText(/Записи клиента из этого разговора/)).toBeNull();
  });

  it('развёртывание: ссылка и QR первыми, шаги под конструктор, письмо разработчику, проверка установки', async () => {
    const details = botDetails();
    let overview: BotOverview = { ...botOverview(), install: { sites: [] } };
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot') return json(200, overview);
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') return json(200, { conversations: [] });
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');

    const link = await screen.findByText('https://ketner.org/b/lisa-shop');
    const embed = screen.getByText(
      '<script src="https://ketner.org/widget.js" data-bot="lisa-shop" async></script>',
    );
    // Ссылка и QR — раньше кода для сайта: у многих клиентов сайта нет.
    expect(link.compareDocumentPosition(embed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Скачать PNG' })).toBeVisible();
    const svg = screen.getByRole('link', { name: 'Скачать SVG для печати' });
    expect(svg).toHaveAttribute('download', 'ketner-bot-lisa-shop.svg');
    const svgMarkup = decodeURIComponent(svg.getAttribute('href')!.split(',')[1]!);
    expect(svgMarkup).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svgMarkup).toMatch(/fill="#ffffff"/);

    // Шаги меняются вместе с конструктором; где код не вставить — кнопка-ссылка.
    const builder = screen.getByLabelText('На чём сделан сайт');
    expect(screen.getByRole('list', { name: 'Tilda' })).toHaveTextContent(
      'HTML-код для вставки внутрь HEAD',
    );
    fireEvent.change(builder, { target: { value: 'taplink' } });
    expect(screen.getByText(/кнопка со ссылкой на страницу агента/)).toBeVisible();
    expect(screen.getByRole('list', { name: 'Taplink' })).toHaveTextContent('блок «Ссылка»');
    fireEvent.change(builder, { target: { value: 'shopify' } });
    expect(screen.getByRole('list', { name: 'Shopify' })).toHaveTextContent('layout/theme.liquid');

    // Письмо разработчику: код, куда вставить и как проверить; данных аккаунта нет.
    const mail = screen.getByRole('link', { name: 'Написать письмо' });
    const href = mail.getAttribute('href')!;
    expect(href.startsWith('mailto:?subject=')).toBe(true);
    const body = decodeURIComponent(href.split('&body=')[1]!);
    expect(body).toContain('data-bot="lisa-shop"');
    expect(body).toContain('перед </body>');
    expect(body).toContain('https://ketner.org/b/lisa-shop');
    expect(body).not.toContain('owner@example.com');
    expect(screen.getByRole('button', { name: 'Скопировать текст' })).toBeVisible();

    // Тариф не назначен — строки обращений нет (до включения тарифов владельца это не касается).
    expect(screen.queryByText(/Обращений посетителей в этом месяце/)).toBeNull();

    // Проверка установки: пока не найден; после «Проверить ещё раз» — адрес сайта.
    expect(screen.getByText(/Пока не найден/)).toBeVisible();
    overview = {
      ...overview,
      requests: {
        tier: 'growth',
        used: 42,
        included: 5_000,
        limit: 5_500,
        state: 'ok',
        periodEnd: '2026-12-01T00:00:00.000Z',
      },
      install: {
        sites: [
          {
            origin: 'https://shop.example',
            firstSeenAt: '2026-11-15T10:00:00.000Z',
            lastSeenAt: '2026-11-15T10:05:00.000Z',
          },
        ],
      },
    };
    const before = calls.filter((call) => call.path === '/api/solutions/b1/bot').length;
    fireEvent.click(screen.getByRole('button', { name: 'Проверить ещё раз' }));
    expect(await screen.findByText('Виджет открывали на shop.example')).toBeVisible();
    // Отметка — подсказка, а не доказательство: панель так и говорит.
    expect(screen.getByText(/Это подсказка, а не проверка/)).toBeVisible();
    expect(screen.getByText(/Обращений посетителей в этом месяце: 42 из 5\s000/)).toBeVisible();
    expect(screen.queryByText(/Пока не найден/)).toBeNull();
    expect(calls.filter((call) => call.path === '/api/solutions/b1/bot').length).toBe(before + 1);
  });
});

describe('страница бота: форма заявки и прокрутка', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    // jsdom не умеет scrollIntoView; тест подставляет шпиона — убираем, чтобы не мешал другим.
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  /** Ответ бота по номеру; `offers` — номера ответов, после которых бот предлагает оставить контакт. */
  function botReplies(offers: number[]) {
    let replies = 0;
    return stubFetch((call) => {
      if (call.path === '/api/b/lisa-shop') return json(200, { bot: BOT });
      if (call.path === '/api/b/lisa-shop/messages') {
        replies += 1;
        return json(200, {
          conversationId: 'conv-1',
          message: {
            id: `a${replies}`,
            role: 'assistant',
            content: `Ответ ${replies}.`,
            offerContact: offers.includes(replies),
            status: 'complete',
            createdAt: '2026-11-01T10:00:00.000Z',
          },
        });
      }
      if (call.path === '/api/b/lisa-shop/leads') return json(201, { ok: true });
      return json(404, { error: { code: 'not_found' } });
    });
  }

  async function ask(text: string, reply: string) {
    fireEvent.change(screen.getByLabelText('Ваше сообщение'), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    expect(await screen.findByText(reply)).toBeVisible();
  }

  it('форма свёрнута; кнопка под ответом раскрывает её на месте и сворачивает без прокрутки', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    botReplies([1, 2]);
    renderRoute('/b/lisa-shop');
    await screen.findByRole('heading', { level: 1, name: 'Лиса' });

    await ask('Возите в Астану?', 'Ответ 1.');
    expect(screen.queryByRole('form')).toBeNull();
    const inline = offerButton('Ответ 1.');
    expect(inline).toHaveAttribute('aria-expanded', 'false');

    scroll.mockClear();
    fireEvent.click(inline);
    const form = await screen.findByRole('form', { name: 'Оставьте контакт — вам ответят' });
    // На месте: внутри того же сообщения, а не поверх чата и не в конце переписки.
    expect(screen.getByText('Ответ 1.').closest('li')!.contains(form)).toBe(true);
    expect(inline).toHaveAttribute('aria-expanded', 'true');
    expect(inline).toHaveAttribute('aria-controls', form.id);
    // Раскрытие не перескакивает к концу переписки (прокрутка к концу — только на новые сообщения;
    // сдвиг на высоту формы проверен в браузере, см. PR).
    expect(scroll).not.toHaveBeenCalled();
    expect(within(form).getByLabelText('Имя')).toHaveFocus();
    expect(within(form).getByLabelText('Вопрос')).toHaveValue('Возите в Астану?');
    fireEvent.change(within(form).getByLabelText('Имя'), { target: { value: 'Айгерим' } });

    scroll.mockClear();
    fireEvent.click(within(form).getByRole('button', { name: 'Свернуть' }));
    expect(screen.queryByRole('form')).toBeNull();
    expect(inline).toHaveAttribute('aria-expanded', 'false');
    expect(scroll).not.toHaveBeenCalled();
    await waitFor(() => expect(inline).toHaveFocus());

    // Снова раскрыли — имя на месте. Новый ответ с предложением не двигает открытую форму.
    fireEvent.click(inline);
    expect(within(await screen.findByRole('form')).getByLabelText('Имя')).toHaveValue('Айгерим');
    await ask('Можно оплатить картой?', 'Ответ 2.');
    expect(screen.getByText('Ответ 1.').closest('li')!.contains(screen.getByRole('form'))).toBe(
      true,
    );
    // Кнопка под вторым ответом раскрывает форму уже там, со своим вопросом.
    fireEvent.click(offerButton('Ответ 2.'));
    const second = screen.getByRole('form');
    expect(screen.getByText('Ответ 2.').closest('li')!.contains(second)).toBe(true);
    expect(within(second).getByLabelText('Вопрос')).toHaveValue('Можно оплатить картой?');
    expect(within(second).getByLabelText('Имя')).toHaveValue('Айгерим');
    expect(offerButton('Ответ 1.')).toHaveAttribute('aria-expanded', 'false');
  });

  it('кнопка в шапке есть всегда: форма в конце переписки с последним вопросом; повторное нажатие сворачивает', async () => {
    botReplies([]);
    renderRoute('/b/lisa-shop');
    await screen.findByRole('heading', { level: 1, name: 'Лиса' });
    expect(headerButton()).toHaveAttribute('aria-expanded', 'false');

    await ask('Есть доставка?', 'Ответ 1.');
    // Бот не предлагал форму — под ответом кнопки нет.
    expect(within(screen.getByText('Ответ 1.').closest('li')!).queryByRole('button')).toBeNull();
    fireEvent.click(headerButton());
    const form = await screen.findByRole('form', { name: 'Оставьте контакт — вам ответят' });
    expect(form.closest('li')).toBeNull();
    expect(within(form).getByLabelText('Вопрос')).toHaveValue('Есть доставка?');
    expect(headerButton()).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(headerButton());
    expect(screen.queryByRole('form')).toBeNull();
    await ask('Сколько стоит?', 'Ответ 2.');
    fireEvent.click(headerButton());
    expect(within(await screen.findByRole('form')).getByLabelText('Вопрос')).toHaveValue(
      'Сколько стоит?',
    );
  });

  it('после заявки: «отправлено» на месте формы, кнопок под ответами нет, кнопка в шапке работает', async () => {
    const calls = botReplies([1, 2]);
    renderRoute('/b/lisa-shop');
    await screen.findByRole('heading', { level: 1, name: 'Лиса' });
    await ask('Нужен букет на завтра', 'Ответ 1.');
    fireEvent.click(offerButton('Ответ 1.'));
    const form = await screen.findByRole('form');
    fireEvent.change(within(form).getByLabelText('Имя'), { target: { value: 'Анна' } });
    fireEvent.change(within(form).getByLabelText('Телефон, мессенджер или почта'), {
      target: { value: '+7 700 000 00 00' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Отправить заявку' }));
    const sent = await screen.findByText('Спасибо! Заявка отправлена — с вами свяжутся.');
    expect(screen.getByText('Ответ 1.').closest('li')!.contains(sent)).toBe(true);
    expect(calls.find((call) => call.path === '/api/b/lisa-shop/leads')?.body).toMatchObject({
      name: 'Анна',
      question: 'Нужен букет на завтра',
    });

    await ask('А ещё один?', 'Ответ 2.');
    for (const reply of ['Ответ 1.', 'Ответ 2.']) {
      expect(
        within(screen.getByText(reply).closest('li')!).queryByRole('button', {
          name: 'Оставить заявку',
        }),
      ).toBeNull();
    }
    fireEvent.click(headerButton());
    expect(within(await screen.findByRole('form')).getByLabelText('Имя')).toHaveValue('Анна');
  });

  it('виджет (embed=1) — то же: форма свёрнута, раскрывается под ответом', async () => {
    botReplies([1]);
    renderRoute('/b/lisa-shop?embed=1');
    await screen.findByRole('heading', { level: 1, name: 'Лиса' });
    expect(document.querySelector('[data-embed]')).not.toBeNull();
    // Узкое окно: пометка об ИИ — короткая и в одну строку, полная — на широком экране.
    const short = screen.getByText('Отвечает ИИ, может ошибаться');
    expect(short).toHaveClass('sm:hidden');
    expect(short.parentElement).toHaveClass('truncate');
    expect(
      screen.getByText('Отвечает ИИ — он может ошибаться. Важное уточняйте у сотрудника.'),
    ).toHaveClass('max-sm:hidden');
    await ask('Возите в Астану?', 'Ответ 1.');
    expect(screen.queryByRole('form')).toBeNull();
    expect(headerButton()).toBeVisible();
    fireEvent.click(offerButton('Ответ 1.'));
    const form = await screen.findByRole('form');
    expect(screen.getByText('Ответ 1.').closest('li')!.contains(form)).toBe(true);
  });

  it('бот на паузе: форма тоже свёрнута, кнопка под отметкой «не отвечает»', async () => {
    stubFetch((call) =>
      call.path === '/api/b/lisa-shop'
        ? json(200, { bot: { ...BOT, status: 'paused' } })
        : json(404, { error: { code: 'not_found' } }),
    );
    renderRoute('/b/lisa-shop');
    const note = await screen.findByText('Бот сейчас не отвечает. Оставьте контакт — вам ответят.');
    expect(screen.queryByRole('form')).toBeNull();
    const box = note.parentElement!;
    fireEvent.click(within(box).getByRole('button', { name: 'Оставить заявку' }));
    expect(box.contains(await screen.findByRole('form'))).toBe(true);
  });

  it('прокрутка: подписи сообщений для экранных чтецов внутри позиционированной области переписки', async () => {
    // jsdom не считает раскладку, поэтому сам перерасход высоты здесь не измерить (он проверен в
    // браузере, см. описание PR). Тест держит условие исправления: подписи sr-only (position:
    // absolute) лежат внутри области прокрутки, и она — их содержащий блок (relative), иначе они
    // отсчитываются от страницы и растягивают документ на длину переписки.
    botReplies([1]);
    renderRoute('/b/lisa-shop?embed=1');
    await screen.findByRole('heading', { level: 1, name: 'Лиса' });
    await ask('Возите в Астану?', 'Ответ 1.');
    fireEvent.click(offerButton('Ответ 1.'));
    await screen.findByRole('form', { name: 'Оставьте контакт — вам ответят' });

    const main = document.querySelector('main')!;
    expect(main).toHaveClass('relative', 'overflow-y-auto', 'overscroll-contain', 'min-h-0');
    const labels = [...document.querySelectorAll('ol .sr-only')];
    expect(labels.length).toBeGreaterThanOrEqual(3);
    for (const label of labels) expect(main.contains(label)).toBe(true);
    // Ничего между подписью и областью прокрутки не задаёт position (иначе проверка выше неполна).
    for (const label of labels) {
      for (let node = label.parentElement; node && node !== main; node = node.parentElement) {
        expect(node.className).not.toMatch(/\b(relative|absolute|fixed|sticky)\b/);
      }
    }
  });
});

describe('«Ответить самому» (docs/OWNER_TAKEOVER.md)', () => {
  const at = (second: number) => `2026-12-14T10:00:${String(second).padStart(2, '0')}.000Z`;
  const visitorMessage = (id: string, content: string, second: number, extra = {}) => ({
    id,
    role: 'user',
    content,
    offerContact: false,
    status: 'complete',
    createdAt: at(second),
    ...extra,
  });

  beforeEach(() => {
    resetPreferences();
    resetAuth();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('страница бота: отвечает сотрудник — агент молчит, опрос раз в 5 с, подпись «Сотрудник», возврат', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-14T10:01:00.000Z'));
    let history: { messages: unknown[]; humanReplying: boolean } = {
      messages: [],
      humanReplying: true,
    };
    const calls = stubFetch((call) => {
      if (call.path === '/api/b/lisa-shop') return json(200, { bot: BOT });
      if (call.path === '/api/b/lisa-shop/messages') {
        return json(200, {
          conversationId: 'conv-h',
          message: null,
          humanReplying: true,
          notices: [],
        });
      }
      if (call.path.startsWith('/api/b/lisa-shop/conversations/conv-h')) {
        return json(200, history);
      }
      return json(404, { error: { code: 'bot_not_found' } });
    });
    renderRoute('/b/lisa-shop');
    fireEvent.change(await screen.findByLabelText('Ваше сообщение'), {
      target: { value: 'Есть кто живой?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    expect(await screen.findByText('Вам отвечает сотрудник. Ответ появится здесь.')).toBeVisible();
    expect(screen.getByText('Сейчас отвечает сотрудник')).toBeVisible();
    expect(screen.queryByText('Бот печатает…')).toBeNull();

    // Сотрудник ответил: через 5 секунд страница забирает историю.
    history = {
      humanReplying: true,
      messages: [
        visitorMessage('u1', 'Есть кто живой?', 1),
        {
          ...visitorMessage(
            'n1',
            'К разговору подключился сотрудник «Лиса». Дальше вам отвечает человек.',
            2,
          ),
          role: 'assistant',
          author: 'notice',
        },
        {
          ...visitorMessage('o1', 'Да, это Алиса. Чем помочь?', 3),
          role: 'assistant',
          author: 'owner',
        },
      ],
    };
    await vi.advanceTimersByTimeAsync(5_000);
    const reply = await screen.findByText('Да, это Алиса. Чем помочь?');
    expect(within(reply.closest('li')!).getByText('Сотрудник')).toBeVisible();
    expect(screen.getByText(/Дальше вам отвечает человек/).closest('li')).not.toHaveClass(
      'items-start',
    );
    const polls = () =>
      calls.filter((call) => call.path.startsWith('/api/b/lisa-shop/conversations/')).length;
    expect(polls()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(polls()).toBe(2);

    // Вернули агенту: отметка исчезает, опрос редкий (30 с).
    history = {
      humanReplying: false,
      messages: [
        ...history.messages,
        {
          ...visitorMessage('n2', 'Дальше снова отвечает ИИ-помощник «Лиса».', 4),
          role: 'assistant',
          author: 'notice',
        },
      ],
    };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await screen.findByText('Дальше снова отвечает ИИ-помощник «Лиса».')).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByText('Вам отвечает сотрудник. Ответ появится здесь.')).toBeNull(),
    );
    const afterRelease = polls();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(polls()).toBe(afterRelease);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(polls()).toBe(afterRelease + 1);
  });

  it('кабинет: «Ответить самому» → ответ клиенту → «Вернуть агенту»; ответ не оценивается', async () => {
    setSiteFeatures({ discovery: true });
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'owner@example.com', name: 'Owner' } as never,
    });
    const details = botDetails();
    const takeover = { since: '2026-12-14T10:00:00.000Z', until: '2026-12-14T10:30:00.000Z' };
    const ownerMessage = (id: string, content: string, extra = {}) => ({
      id,
      conversationId: 'c1',
      role: 'assistant',
      content,
      model: null,
      offerContact: false,
      status: 'complete',
      chargedCredits: 0,
      createdAt: '2026-12-14T10:00:02.000Z',
      ...extra,
    });
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot') return json(200, botOverview());
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') {
        return json(200, {
          conversations: [
            {
              id: 'c1',
              solutionId: 'b1',
              messageCount: 1,
              createdAt: '2026-12-14T10:00:00.000Z',
              updatedAt: '2026-12-14T10:00:00.000Z',
              takeover: null,
              channel: 'telegram',
            },
            {
              id: 'c2',
              solutionId: 'b1',
              messageCount: 1,
              createdAt: '2026-12-14T09:00:00.000Z',
              updatedAt: '2026-12-14T09:00:00.000Z',
              takeover: null,
              channel: 'whatsapp',
            },
          ],
        });
      }
      if (path === '/b1/conversations/c1/takeover' && call.method === 'POST') {
        return json(200, {
          takeover,
          notice: ownerMessage(
            'n1',
            'К разговору подключился сотрудник «Лиса». Дальше вам отвечает человек.',
            { author: 'notice', delivery: 'sent' },
          ),
        });
      }
      if (path === '/b1/conversations/c1/replies' && call.method === 'POST') {
        return json(200, {
          message: ownerMessage('own_1', String(call.body?.content), {
            author: 'owner',
            delivery: 'blocked',
          }),
          notice: null,
          takeover,
          duplicate: false,
        });
      }
      if (path === '/b1/conversations/c1/takeover' && call.method === 'DELETE') {
        return json(200, {
          notice: ownerMessage('n2', 'Дальше снова отвечает ИИ-помощник «Лиса».', {
            author: 'notice',
            delivery: 'sent',
          }),
        });
      }
      if (path === '/b1/conversations/c1' || path === '/b1/conversations/c2') {
        return json(200, {
          messages: [
            {
              id: 'm1',
              conversationId: path.slice(-2),
              role: 'user',
              content: 'Можно поговорить с человеком?',
              model: null,
              offerContact: false,
              status: 'complete',
              chargedCredits: 0,
              createdAt: '2026-12-14T10:00:00.000Z',
            },
          ],
          takeover: null,
          channel: path.endsWith('c1') ? 'telegram' : 'whatsapp',
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');

    // WhatsApp: взять можно; клиент писал давно — подсказка, что окно 24 часа закрыто.
    const [telegram, whatsapp] = await screen.findAllByRole('button', { name: /Сообщений: 1/ });
    fireEvent.click(whatsapp!);
    expect(await screen.findByText(/WhatsApp: клиент писал больше 24 часов назад/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Ответить самому' })).toBeEnabled();

    fireEvent.click(telegram!);
    fireEvent.click(await screen.findByRole('button', { name: 'Ответить самому' }));
    expect(await screen.findByText(/Разговор ведёте вы, агент молчит/)).toBeVisible();
    expect(screen.getByText(/Дальше вам отвечает человек/)).toBeVisible();
    expect(screen.getByText('Ведёте вы')).toBeVisible();

    const field = screen.getByLabelText('Ваш ответ клиенту');
    fireEvent.change(field, { target: { value: 'Здравствуйте, это Алиса.' } });
    fireEvent.click(within(field.closest('form')!).getByRole('button', { name: 'Отправить' }));
    const sent = await screen.findByText('Здравствуйте, это Алиса.');
    const item = sent.closest('li')!;
    expect(within(item).getByText('Вы')).toBeVisible();
    expect(within(item).getByText('Не доставлено: клиент заблокировал бота.')).toBeVisible();
    // Ваш ответ — не ответ агента: ни оценки, ни «Исправить».
    expect(within(item).queryByRole('group', { name: 'Оценка ответа' })).toBeNull();
    const reply = calls.find((call) => call.path === '/api/solutions/b1/conversations/c1/replies');
    expect(reply?.body?.content).toBe('Здравствуйте, это Алиса.');
    expect(String(reply?.body?.clientMessageId)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть агенту' }));
    expect(await screen.findByText('Дальше снова отвечает ИИ-помощник «Лиса».')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Ответить самому' })).toBeEnabled();
    expect(screen.queryByText('Ведёте вы')).toBeNull();
  });
  it('кабинет: разговор из личного Telegram — метка и «Не отвечать в этом чате»', async () => {
    setSiteFeatures({ discovery: true });
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'owner@example.com', name: 'Owner' } as never,
    });
    const details = botDetails();
    const conversation = (id: string, personalTelegram: boolean) => ({
      id,
      solutionId: 'b1',
      messageCount: 1,
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z',
      takeover: null,
      channel: 'telegram',
      personalTelegram,
    });
    const calls = stubFetch((call) => {
      if (call.path === '/api/telegram-business/conversations/c1/ignore') {
        return json(200, { ok: true });
      }
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot') return json(200, botOverview());
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/conversations') {
        return json(200, { conversations: [conversation('c1', true), conversation('c2', false)] });
      }
      if (path === '/b1/conversations/c1' || path === '/b1/conversations/c2') {
        return json(200, {
          messages: [
            {
              id: 'm1',
              conversationId: path.slice(-2),
              role: 'user',
              content: 'Здравствуйте, сколько стоит стрижка?',
              model: null,
              offerContact: false,
              status: 'complete',
              chargedCredits: 0,
              createdAt: '2026-12-14T10:00:00.000Z',
            },
          ],
          takeover: null,
          channel: 'telegram',
          personalTelegram: path.endsWith('c1'),
          draft: null,
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');

    const [personal, bot] = await screen.findAllByRole('button', { name: /Сообщений: 1/ });
    expect(within(personal!).getByText('Личный Telegram')).toBeVisible();
    expect(within(bot!).queryByText('Личный Telegram')).toBeNull();

    // Обычный Telegram-бот: кнопки нет.
    fireEvent.click(bot!);
    await screen.findByText('Здравствуйте, сколько стоит стрижка?');
    expect(screen.queryByRole('button', { name: 'Не отвечать в этом чате' })).toBeNull();

    fireEvent.click(personal!);
    expect(await screen.findByText('Это чат из вашего личного Telegram.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Не отвечать в этом чате' }));
    expect(await screen.findByText(/Агент больше не отвечает в этом чате/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Не отвечать в этом чате' })).toBeNull();
    expect(
      calls.filter(
        (call) =>
          call.method === 'POST' && call.path === '/api/telegram-business/conversations/c1/ignore',
      ),
    ).toHaveLength(1);
  });
});

describe('«Черновик» (docs/DRAFT_MODE.md)', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    setSiteFeatures(null);
    vi.unstubAllGlobals();
  });

  it('страница бота: «Ответ проверяет сотрудник», опрос раз в 5 с, ответ появляется — отметка уходит', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-14T10:01:00.000Z'));
    const question = {
      id: 'u1',
      role: 'user',
      content: 'Сколько стоит доставка?',
      offerContact: false,
      status: 'complete',
      createdAt: '2026-12-14T10:00:01.000Z',
    };
    let history: { messages: unknown[]; humanReplying: boolean; awaitingReview: boolean } = {
      messages: [question],
      humanReplying: false,
      awaitingReview: true,
    };
    const calls = stubFetch((call) => {
      if (call.path === '/api/b/lisa-shop') return json(200, { bot: BOT });
      if (call.path === '/api/b/lisa-shop/messages') {
        return json(200, {
          conversationId: 'conv-d',
          message: null,
          humanReplying: false,
          awaitingReview: true,
          notices: [],
        });
      }
      if (call.path.startsWith('/api/b/lisa-shop/conversations/conv-d')) {
        return json(200, history);
      }
      return json(404, { error: { code: 'bot_not_found' } });
    });
    renderRoute('/b/lisa-shop');
    fireEvent.change(await screen.findByLabelText('Ваше сообщение'), {
      target: { value: 'Сколько стоит доставка?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    expect(
      await screen.findByText('Ответ проверяет сотрудник — обычно это несколько минут.'),
    ).toBeVisible();
    expect(screen.queryByText('Бот печатает…')).toBeNull();
    const polls = () =>
      calls.filter((call) => call.path.startsWith('/api/b/lisa-shop/conversations/')).length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(polls()).toBe(1);

    // Владелец отправил черновик: ответ на странице, без подписи «Сотрудник», отметка уходит.
    history = {
      humanReplying: false,
      awaitingReview: false,
      messages: [
        question,
        {
          id: 'a1',
          role: 'assistant',
          content: 'Доставка — 300 ₽, бесплатно от 3000 ₽.',
          offerContact: false,
          status: 'complete',
          createdAt: '2026-12-14T10:01:04.000Z',
        },
      ],
    };
    await vi.advanceTimersByTimeAsync(5_000);
    const reply = await screen.findByText('Доставка — 300 ₽, бесплатно от 3000 ₽.');
    expect(within(reply.closest('li')!).queryByText('Сотрудник')).toBeNull();
    await waitFor(() =>
      expect(
        screen.queryByText('Ответ проверяет сотрудник — обычно это несколько минут.'),
      ).toBeNull(),
    );
  });

  it('кабинет: предел скидки — виден, когда умения открыты; пустой процент убирает правило', async () => {
    setSiteFeatures({ discovery: true });
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'owner@example.com', name: 'Owner' } as never,
    });
    let overview: BotOverview = { ...botOverview(), discountOpen: true };
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, botDetails());
      if (path === '/b1/bot') {
        if (call.method === 'PUT') overview = { ...overview, settings: { ...overview.settings } };
        return json(200, overview);
      }
      if (path === '/b1/conversations') return json(200, { conversations: [] });
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    const puts = () => calls.filter((call) => call.method === 'PUT').map((call) => call.body);
    renderRoute('/solutions/b1');
    const form = within(await screen.findByRole('form', { name: 'Скидка' }));
    const save = form.getByRole('button', { name: 'Сохранить скидку' });
    const fill = (label: string, value: string) =>
      fireEvent.change(form.getByLabelText(label), { target: { value } });
    fill('Не больше, %', '100');
    expect(save).toBeDisabled();
    expect(form.getByRole('alert')).toBeVisible();
    fill('Не больше, %', '10');
    fill('При заказе от', '50 000');
    fill('Только на эти услуги, через запятую', 'окна, двери,');
    fireEvent.click(save);
    expect(await form.findByText('Сохранено.')).toBeVisible();
    fill('Не больше, %', '');
    fireEvent.click(save);
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts()).toEqual([
      { discount: { percent: 10, from: 50_000, services: ['окна', 'двери'] } },
      { discount: null },
    ]);
  });

  it('кабинет: переключатель и срок, счётчики; «Исправить» с флажком «Проверки агента»; 409 — понятный отказ', async () => {
    setSiteFeatures({ discovery: true });
    useAuth.setState({
      status: 'authenticated',
      token: 'mock-token',
      user: { id: 'u1', email: 'owner@example.com', name: 'Owner' } as never,
    });
    const details = botDetails();
    let overview = botOverview();
    const draft = (id: string, content: string) => ({
      id,
      conversationId: 'c1',
      questionMessageId: 'm1',
      content,
      status: 'pending',
      decideUntil: '2026-12-14T10:15:00.000Z',
      createdAt: '2026-12-14T10:00:00.000Z',
    });
    const userMessage = {
      id: 'm1',
      conversationId: 'c1',
      role: 'user',
      content: 'Можно <b>оплатить</b> картой?',
      model: null,
      offerContact: false,
      status: 'complete',
      chargedCredits: 0,
      createdAt: '2026-12-14T10:00:00.000Z',
    };
    let conversationDraft: unknown = draft('dr1', 'Да, принимаем карты.');
    const calls = stubFetch((call) => {
      const path = call.path.replace(/^\/api\/solutions/, '');
      if (path === '/b1') return json(200, details);
      if (path === '/b1/bot' && call.method === 'GET') return json(200, overview);
      if (path === '/b1/bot' && call.method === 'PUT') {
        overview = {
          ...overview,
          settings: { ...overview.settings, ...(call.body as Partial<BotOverview['settings']>) },
        };
        return json(200, overview);
      }
      if (path === '/b1/leads') return json(200, { leads: [] });
      if (path === '/b1/drafts') {
        return json(200, {
          enabled: overview.settings.draftMode?.enabled === true,
          drafts: conversationDraft ? [conversationDraft] : [],
          stats: { days: 7, total: 4, sentAsIs: 3 },
        });
      }
      if (path === '/b1/cases' && call.method === 'POST') return json(200, details);
      if (path === '/b1/conversations') {
        return json(200, {
          conversations: [
            {
              id: 'c1',
              solutionId: 'b1',
              messageCount: 1,
              createdAt: '2026-12-14T10:00:00.000Z',
              updatedAt: '2026-12-14T10:00:00.000Z',
              takeover: null,
              channel: 'web',
            },
          ],
        });
      }
      if (path === '/b1/conversations/c1') {
        return json(200, {
          messages: [userMessage],
          takeover: null,
          channel: 'web',
          draft: conversationDraft,
        });
      }
      if (path === '/b1/drafts/dr1/edit' && call.method === 'POST') {
        conversationDraft = draft('dr2', 'Наличные тоже.');
        return json(200, {
          message: {
            ...userMessage,
            id: 'a1',
            role: 'assistant',
            content: String(call.body?.content),
            reviewed: 'edited',
          },
          draft: { ...draft('dr1', 'Да, принимаем карты.'), status: 'edited' },
        });
      }
      if (path === '/b1/drafts/dr2/send' && call.method === 'POST') {
        return json(409, {
          error: {
            code: 'draft_expired',
            message: 'Срок решения вышел — клиенту уже предложили оставить контакт.',
          },
        });
      }
      return json(404, { error: { code: 'not_found', message: '' } });
    });
    renderRoute('/solutions/b1');

    // Включить «Черновик» со сроком 5 минут; неверный срок — «Сохранить» неактивна.
    const settings = await screen.findByRole('group', { name: 'Режим «Черновик»' });
    expect(within(settings).queryByLabelText('Время на решение, минут:')).toBeNull();
    fireEvent.click(
      within(settings).getByLabelText('Черновик: ответы агента сначала проверяете вы'),
    );
    const minutes = within(settings).getByLabelText('Время на решение, минут:');
    expect(minutes).toHaveValue(15);
    const saveButton = within(settings).getByRole('button', { name: 'Сохранить режим' });
    fireEvent.change(minutes, { target: { value: '4' } });
    expect(saveButton).toBeDisabled();
    fireEvent.change(minutes, { target: { value: '5' } });
    fireEvent.click(saveButton);
    expect(await screen.findByText('Сохранено.')).toBeVisible();
    const put = calls.find(
      (call) => call.path === '/api/solutions/b1/bot' && call.method === 'PUT',
    );
    expect(put?.body).toEqual({ draftMode: { enabled: true, minutes: 5 } });
    expect(
      await screen.findByText(
        'За 7 дней черновиков: 4, отправлено без правок: 3. Если почти все уходят без правок — режим можно выключить.',
      ),
    ).toBeVisible();
    expect(screen.getByText('Ждут решения: 1 — откройте разговор ниже.')).toBeVisible();

    // Черновик в разговоре: «Исправить» → свой текст, флажок включён — вопрос в «Проверку агента».
    fireEvent.click(await screen.findByRole('button', { name: /Сообщений: 1/ }));
    const card = await screen.findByRole('group', {
      name: 'Черновик ответа — клиент его ещё не видел',
    });
    expect(within(card).getByText('Да, принимаем карты.')).toBeVisible();
    fireEvent.click(within(card).getByRole('button', { name: 'Исправить' }));
    const field = within(card).getByLabelText('Исправленный ответ клиенту');
    expect(field).toHaveValue('Да, принимаем карты.');
    expect(within(card).getByRole('checkbox')).toBeChecked();
    fireEvent.change(field, { target: { value: 'Да, картой и по СБП.' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Отправить исправленный' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('group', { name: 'Черновик ответа — клиент его ещё не видел' }),
      ).toBeNull(),
    );
    expect(screen.getByText('Да, картой и по СБП.').closest('li')).toBeVisible();
    const edit = calls.find((call) => call.path === '/api/solutions/b1/drafts/dr1/edit');
    expect(edit?.body).toEqual({ content: 'Да, картой и по СБП.' });
    const addedCase = calls.find(
      (call) => call.path === '/api/solutions/b1/cases' && call.method === 'POST',
    );
    expect(String(addedCase?.body?.input)).toContain('Можно <b>оплатить</b> картой?');

    // Новый черновик (опрос раз в 5 с не ждём — переоткрываем разговор); срок вышел — отказ сервера.
    const conversation = screen.getByRole('button', { name: /Сообщений: 1/ });
    fireEvent.click(conversation);
    fireEvent.click(conversation);
    const next = await screen.findByRole('group', {
      name: 'Черновик ответа — клиент его ещё не видел',
    });
    fireEvent.click(within(next).getByRole('button', { name: 'Отправить' }));
    expect(
      await within(next).findByText(
        'Срок решения вышел — клиенту уже предложили оставить контакт.',
      ),
    ).toBeVisible();
  });
});
