import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { Board, CrmView, Deal, SalesTotals } from '@/features/deals/api';
import type { SkillsPlan } from '@/features/plan/api';
import { setSiteFeatures } from '@/lib/features';
import { dayName, money, readAmount, today } from '@/pages/sales/format';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

const HOSTILE = '<img src=x onerror=alert(1)>';
const deal = (extra: Partial<Deal> = {}): Deal => ({
  id: 'dl1',
  agentId: 'b1',
  conversationId: 'c1',
  source: 'telegram',
  title: 'Ремонт ванной',
  customerName: 'Марат',
  customerId: null,
  customerContact: null,
  stage: 'offered',
  stageBy: 'ai',
  stageAt: '2027-01-13T10:00:00.000Z',
  amount: 450_000,
  currency: 'KZT',
  nextStep: 'Перезвонить',
  nextStepOn: '2020-01-15',
  lostReason: null,
  crm: null,
  version: 3,
  createdAt: '2027-01-12T10:00:00.000Z',
  ...extra,
});

const STAGES = [
  { id: '1', name: 'Новая' },
  { id: '2', name: 'Замер' },
];
const every = (id: string) => ({ new: id, talking: id, offered: id, agreed: id });

function stubServer(
  options: {
    closed?: boolean;
    board?: Partial<Board>;
    refuse?: string;
    crm?: CrmView;
    totals?: Partial<SalesTotals>;
    plan?: SkillsPlan;
  } = {},
) {
  const calls: Array<{ key: string; body: unknown }> = [];
  const periods: string[] = [];
  const board: Board = {
    enabled: true,
    digest: true,
    currency: 'KZT',
    ready: true,
    deals: [deal()],
    totals: [{ stage: 'offered', currency: 'KZT', count: 1, amount: 450_000 }],
    ...options.board,
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '');
    const key = `${(init.method ?? 'GET').toUpperCase()} ${path}`;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ key, body });
    if (path === '/deals/totals') periods.push(String(input).split('period=')[1]!);
    if (options.closed && path.startsWith('/deals')) {
      return json(503, { error: { code: 'feature_unavailable', message: 'Закрыто.' } });
    }
    if (options.refuse && key.startsWith('PATCH')) {
      return json(409, { error: { code: 'deal_changed', message: options.refuse } });
    }
    switch (key) {
      case 'GET /deals':
        return json(200, board);
      case 'GET /deals/totals':
        return json(200, {
          from: '2027-01-07',
          to: '2027-01-13',
          today: '2027-01-13',
          leads: 24,
          offered: 15,
          agreed: 9,
          won: 7,
          percent: 29,
          paid: {
            count: 8,
            unpriced: 1,
            sums: [{ currency: 'KZT', amount: 612_000, average: 87_400 }],
          },
          sources: [{ source: 'telegram', count: 24 }],
          lost: { after: 'offered', count: 6, of: 15, reason: { code: 'price', count: 4 } },
          before: { leads: 0, paid: { count: 0, unpriced: 0, sums: [] } },
          ...options.totals,
        });
      case 'GET /skills/plan':
        return json(200, options.plan ?? { full: true });
      case 'GET /winback':
        return json(200, { enabled: false, days: 45, pairs: [] });
      case 'PUT /winback':
        return json(200, body);
      case 'GET /reviews':
        return json(200, { links: ['https://g.page/r/a/review'] });
      case 'PUT /reviews':
        return json(200, body);
      case 'GET /deals/crm':
        return json(
          200,
          options.crm ?? { crm: null, account: null, enabled: false, problem: null },
        );
      case 'GET /deals/crm/stages':
        return json(200, {
          pipelines: [
            { id: 7, name: 'Розница', stages: STAGES, suggested: every('1') },
            {
              id: 0,
              name: HOSTILE,
              stages: [{ id: 'C0:A', name: 'Опт' }],
              suggested: every('C0:A'),
            },
          ],
          pipelineId: 7,
          stages: { ...every('1'), offered: '2' },
        });
      case 'PUT /deals/crm':
        return json(200, { ...options.crm, enabled: (body as { enabled: boolean }).enabled });
      case 'PUT /deals/settings':
        Object.assign(board, body);
        return json(200, board);
      case 'GET /deals/dl1':
        return json(200, {
          deal: board.deals[0],
          history: [
            { stage: 'new', at: '2027-01-12T10:00:00.000Z', ai: false },
            { stage: 'offered', at: '2027-01-13T10:00:00.000Z', ai: true },
          ],
        });
      case 'DELETE /deals/dl1/customer':
        board.deals = [];
        return json(200, { deals: 1, documents: 0, conversations: 1 });
      case 'POST /deals':
      case 'PATCH /deals/dl1':
        return json(200, { deal: board.deals[0] });
      default:
        return json(404, { error: { code: 'not_found', message: key } });
    }
  });
  return {
    calls,
    periods,
    bodyOf: (key: string) => calls.filter((call) => call.key === key).at(-1)?.body,
  };
}

const button = (name: string | RegExp) => screen.findByRole('button', { name });
const column = (name: string) => screen.findByRole('region', { name });
const drag = (id: string) => ({ dataTransfer: { getData: () => id, setData: () => undefined } });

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

describe('Продажи', () => {
  it('аккаунту не открыты: честная строка и ни одной кнопки включения', async () => {
    stubServer({ closed: true });
    renderRoute('/sales');
    expect(await screen.findByText('«Продажи» пока недоступны.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Включить' })).toBeNull();
  });

  it('без тарифа — сколько сделок занято и ссылка на тарифы; на тарифе строки нет', async () => {
    const full = { used: 20, limit: 20 };
    const { calls } = stubServer({ plan: { full: false, deals: full, ledger: full } });
    const { unmount } = renderRoute('/sales');
    expect(await screen.findByText(/до 20 открытых сделок, сейчас 20/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Посмотреть тарифы' })).toHaveAttribute(
      'href',
      '/pricing',
    );
    unmount();
    calls.length = 0;
    const paid = stubServer({ plan: { full: true } });
    renderRoute('/sales');
    await waitFor(() =>
      expect(paid.calls.some(({ key }) => key === 'GET /skills/plan')).toBe(true),
    );
    expect(await button('Добавить сделку')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Посмотреть тарифы' })).toBeNull();
  });

  it('включение: сначала — что будет, потом доска; прошлое ещё раскладывается', async () => {
    const { bodyOf } = stubServer({
      board: { enabled: false, ready: false, deals: [], totals: [] },
    });
    renderRoute('/sales');
    expect(await screen.findByText(/за последние 30 дней/)).toBeInTheDocument();
    fireEvent.click(await button('Включить'));
    expect(await screen.findByText(/Раскладываем последние 30 дней/)).toBeInTheDocument();
    expect(bodyOf('PUT /deals/settings')).toEqual({ enabled: true });
    fireEvent.click(await button('Выключить «Продажи»'));
    expect(await button('Включить')).toBeInTheDocument();
  });

  it('итоги: числа, где теряем, другой период', async () => {
    const { periods } = stubServer();
    renderRoute('/sales');
    const card = await column('Итоги продаж');
    expect(await within(card).findByText('29%')).toBeInTheDocument();
    expect(within(card).getByText(/средний чек 87.400/)).toBeInTheDocument();
    expect(
      within(card).getByText('Где теряем: после цены — 6 из 15. Чаще всего: «Дорого» (4).'),
    ).toBeInTheDocument();
    fireEvent.change(within(card).getByRole('combobox', { name: 'Период' }), {
      target: { value: 'last_month' },
    });
    await waitFor(() => expect(periods.at(-1)).toBe('last_month'));
  });

  it('итоги: мало заявок — без процентов', async () => {
    stubServer({ totals: { leads: 3, percent: null, lost: null } });
    renderRoute('/sales');
    const card = await column('Итоги продаж');
    expect(await within(card).findByText(/считаем от 10 заявок/)).toBeInTheDocument();
    expect(card).not.toHaveTextContent('%');
  });

  it('утренний список выключается одной галочкой', async () => {
    const { bodyOf } = stubServer();
    renderRoute('/sales');
    const box = await screen.findByRole('checkbox', { name: /Утром присылать в Telegram/ });
    expect(box).toBeChecked();
    fireEvent.click(box);
    await waitFor(() => expect(box).not.toBeChecked());
    expect(bodyOf('PUT /deals/settings')).toEqual({ digest: false });
  });

  it('доска: сделка в своей колонке, сумма от сервера, чужой текст — обычный текст', async () => {
    stubServer({
      board: {
        deals: [
          deal({ customerName: HOSTILE }),
          deal({ id: 'dl2', stage: 'lost', lostReason: 'price' }),
        ],
        totals: [
          { stage: 'offered', currency: 'KZT', count: 700, amount: 1_250_000 },
          { stage: 'lost', currency: null, count: 1, amount: 0 },
        ],
      },
    });
    renderRoute('/sales');
    const offered = await column('Предложили');
    expect(within(offered).getByText('1 250 000 ₸', { collapseWhitespace: true })).toBeVisible();
    expect(within(offered).getByText(HOSTILE)).toBeInTheDocument();
    expect(document.querySelector('main img[src="x"]')).toBeNull();
    expect(within(offered).getByText(/Перезвонить, 15 янв/)).toHaveClass('text-danger');
    expect(within(await column('Не купили')).getByText('Дорого')).toBeInTheDocument();
    expect(screen.getByText('Показано 2 из 701. Суммы посчитаны по всем.')).toBeInTheDocument();
  });

  it('перетащить — этап меняется; в «Не купили» сначала спросим причину', async () => {
    const { calls, bodyOf } = stubServer();
    renderRoute('/sales');
    fireEvent.drop(await column('Договорились'), drag('dl1'));
    await waitFor(() =>
      expect(bodyOf('PATCH /deals/dl1')).toEqual({ version: 3, stage: 'agreed' }),
    );
    // Доска перечитана после правки; вслед за ней — итоги и тариф, их порядок не важен.
    const asked = () => calls.map(({ key }) => key);
    await waitFor(() =>
      expect(asked().lastIndexOf('GET /deals')).toBeGreaterThan(
        asked().lastIndexOf('PATCH /deals/dl1'),
      ),
    );
    const before = calls.filter(({ key }) => key.startsWith('PATCH')).length;
    fireEvent.drop(await column('Предложили'), drag('dl1'));
    fireEvent.drop(await column('Не купили'), drag('dl1'));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Почему не купили' }), {
      target: { value: 'competitor' },
    });
    expect(calls.filter(({ key }) => key.startsWith('PATCH'))).toHaveLength(before);
    fireEvent.click(await button('Сохранить'));
    await waitFor(() =>
      expect(bodyOf('PATCH /deals/dl1')).toEqual({
        version: 3,
        stage: 'lost',
        lostReason: 'competitor',
      }),
    );
  });

  it('правка: уходит только изменённое; история и ссылка на разговор; отказ виден', async () => {
    const { bodyOf } = stubServer({ refuse: 'Сделку уже изменили.' });
    renderRoute('/sales');
    fireEvent.click(await button(/Ремонт ванной/));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/Предложили — .*, ИИ/)).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Открыть разговор' })).toHaveAttribute(
      'href',
      '/solutions/b1?conversation=c1',
    );
    const amount = within(dialog).getByRole('textbox', { name: 'Сумма' });
    fireEvent.change(amount, { target: { value: 'много' } });
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    fireEvent.change(amount, { target: { value: '400 000' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Следующий шаг' }), {
      target: { value: '' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Сделку уже изменили.');
    expect(bodyOf('PATCH /deals/dl1')).toEqual({
      version: 3,
      amount: 400_000,
      nextStep: null,
      nextStepOn: null,
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Это не сделка' }));
    await waitFor(() =>
      expect(bodyOf('PATCH /deals/dl1')).toEqual({
        version: 3,
        stage: 'lost',
        lostReason: 'not_a_deal',
      }),
    );
  });

  it('стереть клиента: сначала — что исчезнет, со второго нажатия — навсегда', async () => {
    const { calls } = stubServer();
    renderRoute('/sales');
    fireEvent.click(await button(/Ремонт ванной/));
    const dialog = await screen.findByRole('dialog');
    const erase = () => calls.filter(({ key }) => key.startsWith('DELETE')).map(({ key }) => key);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Стереть данные клиента' }));
    expect(dialog).toHaveTextContent('Вернуть будет нельзя');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Не стирать' }));
    expect(within(dialog).queryByRole('button', { name: 'Стереть навсегда' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Стереть данные клиента' }));
    expect(erase()).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Стереть навсегда' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(erase()).toEqual(['DELETE /deals/dl1/customer']);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Ремонт ванной/ })).toBeNull());
  });

  it('своя сделка: оплаченной сразу не заводим', async () => {
    const { bodyOf } = stubServer({ board: { deals: [], totals: [], currency: 'RUB' } });
    renderRoute('/sales');
    expect(await screen.findByText(/Сделок пока нет/)).toBeInTheDocument();
    fireEvent.click(await button('Добавить сделку'));
    const dialog = await screen.findByRole('dialog');
    const stage = within(dialog).getByRole('combobox', { name: 'Этап' });
    expect(within(stage).queryByRole('option', { name: 'Оплачено' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Добавить' })).toBeDisabled();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Что нужно клиенту' }), {
      target: { value: ' Кухня ' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodyOf('POST /deals')).toEqual({
      title: 'Кухня',
      stage: 'new',
      customerName: null,
      customerContact: null,
      amount: null,
      currency: 'RUB',
      nextStep: null,
      nextStepOn: null,
    });
  });

  it('суммы и дни', () => {
    expect(readAmount('450 000,5')).toBe(450_000.5);
    expect(readAmount('  ')).toBeNull();
    for (const text of ['0', '-5', '1e5', '5 тысяч', '1.234']) {
      expect(readAmount(text), text).toBeUndefined();
    }
    expect(money(1_500.5, 'USD', 'en')).toBe('$1,500.5');
    expect(dayName('2027-01-14', 'en')).toBe('Jan\u00a014');
    expect(today(new Date(2027, 0, 4, 23))).toBe('2027-01-04');
  });

  it('CRM не подключена — карточки нет; подключена — этапы проверяет владелец', async () => {
    const { bodyOf } = stubServer({
      crm: { crm: 'amocrm', account: 'studio.amocrm.ru', enabled: false, problem: null },
    });
    renderRoute('/sales');
    fireEvent.click(await button('Настроить'));
    const offered = await screen.findByRole('combobox', { name: 'Предложили' });
    expect(offered).toHaveValue('2');
    expect(screen.getByText(/сообщения клиентам/)).toBeInTheDocument();
    // Другая воронка — её этапы, а не прежние.
    fireEvent.change(screen.getByRole('combobox', { name: 'Воронка' }), { target: { value: '0' } });
    expect(screen.getByRole('combobox', { name: 'Предложили' })).toHaveValue('C0:A');
    fireEvent.change(screen.getByRole('combobox', { name: 'Воронка' }), { target: { value: '7' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Договорились' }), {
      target: { value: '2' },
    });
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Включить' }));
    expect(await screen.findByText('Сделки идут и в amoCRM')).toBeInTheDocument();
    expect(bodyOf('PUT /deals/crm')).toEqual({
      enabled: true,
      pipelineId: 7,
      stages: { ...every('1'), agreed: '2' },
    });
    fireEvent.click(within(screen.getByRole('region', { name: 'amoCRM' })).getByText('Выключить'));
    expect(await screen.findByText('Вести сделки и в amoCRM')).toBeInTheDocument();
    expect(bodyOf('PUT /deals/crm')).toEqual({ enabled: false });
  });

  it('CRM: почему не уходят — словами; из сделки — ссылка только на https', async () => {
    stubServer({
      crm: { crm: 'bitrix24', account: 'x.bitrix24.kz', enabled: true, problem: 'strange_code' },
      board: {
        deals: [
          deal({ crm: { name: 'bitrix24', url: 'https://x.bitrix24.kz/crm/deal/details/5/' } }),
          deal({
            id: 'dl2',
            title: 'Другая',
            crm: { name: 'bitrix24', url: 'javascript:alert(1)' },
          }),
        ],
      },
    });
    renderRoute('/sales');
    expect(await screen.findByText(/Bitrix24 не приняла последнюю сделку/)).toBeInTheDocument();
    fireEvent.click(await screen.findByText('Ремонт ванной'));
    expect(await screen.findByRole('link', { name: 'Открыть в Bitrix24' })).toHaveAttribute(
      'href',
      'https://x.bitrix24.kz/crm/deal/details/5/',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    fireEvent.click(await screen.findByText('Другая'));
    await screen.findByRole('dialog');
    expect(screen.queryByRole('link', { name: 'Открыть в Bitrix24' })).toBeNull();
  });

  it('ссылки на отзывы: сохраняет по одной на строку, пустые строки убирает', async () => {
    const { calls } = stubServer();
    renderRoute('/sales');
    const form = await screen.findByRole('form', { name: 'Отзывы' });
    const input = within(form).getByRole('textbox');
    expect(input).toHaveValue('https://g.page/r/a/review');
    const save = within(form).getByRole('button', { name: 'Сохранить ссылки' });
    expect(save).toBeDisabled();
    fireEvent.change(input, {
      target: { value: 'https://g.page/r/a/review\n\n https://2gis.kz/x ' },
    });
    fireEvent.click(save);
    await waitFor(() => expect(input).toHaveValue('https://g.page/r/a/review\nhttps://2gis.kz/x'));
    expect(calls.find(({ key }) => key === 'PUT /reviews')?.body).toEqual({
      links: ['https://g.page/r/a/review', 'https://2gis.kz/x'],
    });
  });

  it('возврат клиентов: включается кнопкой, выключается сразу', async () => {
    const { calls } = stubServer({ board: { digest: false } });
    renderRoute('/sales');
    const form = await screen.findByRole('form', { name: 'Возвращать прошлых клиентов' });
    const toggle = within(form).getByRole('checkbox', { name: /Возвращать прошлых/ });
    expect(within(form).queryByRole('button')).toBeNull();
    fireEvent.click(toggle);
    expect(within(form).getByText(/Утренний список выключен/)).toBeInTheDocument();
    fireEvent.click(within(form).getByRole('button', { name: 'Добавить пару услуг' }));
    const pair = within(within(form).getByRole('group', { name: 'Пара 1' }));
    fireEvent.change(pair.getByLabelText('После услуги'), { target: { value: 'стрижка' } });
    fireEvent.change(pair.getByLabelText('Предложить'), { target: { value: 'Окрашивание' } });
    expect(calls.some(({ key }) => key === 'PUT /winback')).toBe(false);
    fireEvent.click(within(form).getByRole('button', { name: 'Включить' }));
    await within(form).findByRole('button', { name: 'Сохранить' });
    const pairs = [{ after: 'стрижка', days: 30, offer: 'Окрашивание' }];
    const puts = () => calls.filter(({ key }) => key === 'PUT /winback').map(({ body }) => body);
    expect(puts()).toEqual([{ enabled: true, days: 45, pairs }]);
    fireEvent.click(toggle);
    await waitFor(() => expect(puts()[1]).toEqual({ enabled: false, days: 45, pairs }));
    await waitFor(() => expect(toggle).not.toBeChecked());
  });
});
