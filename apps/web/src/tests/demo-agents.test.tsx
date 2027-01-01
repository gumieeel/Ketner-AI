import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePreferences } from '@/features/preferences/preferences-store';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

interface Call {
  method: string;
  path: string;
  body: { language?: string; messages?: { role: string; content: string }[] } | null;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const AGENTS = [
  {
    id: 'beauty',
    label: 'Салон красоты',
    name: 'Салон «Лаванда» (демо)',
    greeting: 'Здравствуйте! Я ИИ-помощник салона «Лаванда».',
    quickReplies: ['Сколько стоит стрижка?', 'Как записаться?'],
  },
  {
    id: 'clinic',
    label: 'Клиника',
    name: 'Клиника «Здоровье+» (демо)',
    greeting: 'Здравствуйте! Я ИИ-помощник клиники.',
    quickReplies: [],
  },
];

type Reply = (call: Call) => Response;

function stubDemo(reply: Reply, catalog: () => Response = () => json(200, { agents: AGENTS })) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const call: Call = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname + url.search,
      body: init.body ? (JSON.parse(String(init.body)) as Call['body']) : null,
    };
    if (url.pathname.startsWith('/api/demo')) calls.push(call);
    if (url.pathname === '/api/demo/agents') return catalog();
    if (/^\/api\/demo\/agents\/[a-z]+\/messages$/.test(url.pathname)) return reply(call);
    return json(404, { error: { code: 'not_found', message: '' } });
  });
  return calls;
}

const section = () => screen.getByRole('region', { name: 'Попробуйте агента' });
const field = () => within(section()).getByRole('textbox', { name: 'Вопрос демо-агенту' });

async function ask(text: string) {
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.click(within(section()).getByRole('button', { name: 'Отправить' }));
}

describe('главная: «Попробуйте агента» (демо-агенты, очередь E)', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('ниши из каталога, пометка «демо», ответ агента; «заявка» — пояснение, а не форма', async () => {
    const calls = stubDemo(() =>
      json(200, { reply: 'Стрижка — 9 000 ₸, около часа.', offerContact: true }),
    );
    renderRoute('/');

    expect(await screen.findByRole('heading', { name: 'Попробуйте агента' })).toBeInTheDocument();
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/demo/agents?language=ru' });
    expect(within(section()).getByRole('tab', { name: 'Салон красоты' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(section()).getByRole('tab', { name: 'Клиника' })).toBeInTheDocument();
    expect(within(section()).getByText('Демо, вымышленный бизнес')).toBeInTheDocument();
    expect(within(section()).getByText(/Не пишите настоящие имена и телефоны/)).toBeInTheDocument();
    expect(within(section()).getByText(AGENTS[0]!.greeting)).toBeInTheDocument();

    fireEvent.click(within(section()).getByRole('button', { name: 'Сколько стоит стрижка?' }));
    expect(
      await within(section()).findByText('Стрижка — 9 000 ₸, около часа.'),
    ).toBeInTheDocument();
    expect(calls[1]).toEqual({
      method: 'POST',
      path: '/api/demo/agents/beauty/messages',
      body: { language: 'ru', messages: [{ role: 'user', content: 'Сколько стоит стрижка?' }] },
    });
    expect(within(section()).getByText(/здесь появилась бы форма заявки/)).toBeInTheDocument();
    // Контакты в демо не собираются: полей для имени и телефона нет.
    expect(within(section()).getAllByRole('textbox')).toHaveLength(1);
    expect(within(section()).getByText('Вопросов: 1 из 6')).toBeInTheDocument();

    // Следующий вопрос уходит вместе с историей.
    await ask('А маникюр?');
    await within(section()).findByText('Вопросов: 2 из 6');
    expect(calls[2]?.body?.messages).toEqual([
      { role: 'user', content: 'Сколько стоит стрижка?' },
      { role: 'assistant', content: 'Стрижка — 9 000 ₸, около часа.' },
      { role: 'user', content: 'А маникюр?' },
    ]);
  });

  it('ответ модели — обычный текст: разметка не превращается в ссылки и теги', async () => {
    const hostile =
      '<b>жирно</b> <a href="javascript:alert(1)">ссылка</a> <img src=x onerror=alert(1)>';
    stubDemo(() => json(200, { reply: hostile, offerContact: false }));
    renderRoute('/');
    await screen.findByRole('heading', { name: 'Попробуйте агента' });

    await ask('Привет');
    expect(await within(section()).findByText(hostile)).toBeInTheDocument();
    expect(section().querySelector('a[href^="javascript"], img, b')).toBeNull();
  });

  it('разговор с нишей сохраняется при переключении вкладок', async () => {
    stubDemo((call) =>
      json(200, { reply: `Ответ для ${call.path.split('/')[4]}`, offerContact: false }),
    );
    renderRoute('/');
    await screen.findByRole('heading', { name: 'Попробуйте агента' });

    await ask('Вопрос салону');
    await within(section()).findByText('Ответ для beauty');

    fireEvent.click(within(section()).getByRole('tab', { name: 'Клиника' }));
    expect(within(section()).getByText(AGENTS[1]!.greeting)).toBeInTheDocument();
    expect(within(section()).queryByText('Вопрос салону')).not.toBeInTheDocument();
    expect(within(section()).getByText('Вопросов: 0 из 6')).toBeInTheDocument();

    fireEvent.click(within(section()).getByRole('tab', { name: 'Салон красоты' }));
    expect(within(section()).getByText('Вопрос салону')).toBeInTheDocument();
    expect(within(section()).getByText('Ответ для beauty')).toBeInTheDocument();
  });

  it('лимит и «занято»: понятное сообщение, вопрос возвращается в поле и не остаётся в истории', async () => {
    let status = 429;
    stubDemo(() =>
      status === 429
        ? json(429, { error: { code: 'rate_limited', message: 'Слишком много сообщений.' } })
        : json(502, { error: { code: 'demo_busy', message: 'internal details' } }),
    );
    renderRoute('/');
    await screen.findByRole('heading', { name: 'Попробуйте агента' });

    await ask('Сколько стоит?');
    expect(await within(section()).findByRole('alert')).toHaveTextContent(
      'Слишком много вопросов подряд. Попробуйте через несколько минут.',
    );
    expect(field()).toHaveValue('Сколько стоит?');
    expect(within(section()).getByText('Вопросов: 0 из 6')).toBeInTheDocument();

    status = 502;
    fireEvent.click(within(section()).getByRole('button', { name: 'Отправить' }));
    await waitFor(() =>
      expect(within(section()).getByRole('alert')).toHaveTextContent(
        'Демо сейчас занято. Попробуйте через минуту.',
      ),
    );
    expect(section()).not.toHaveTextContent('internal details');
  });

  it('после шести вопросов — конец демо, «Начать заново» и путь к своему агенту', async () => {
    const calls = stubDemo(() => json(200, { reply: 'Ответ', offerContact: false }));
    renderRoute('/');
    await screen.findByRole('heading', { name: 'Попробуйте агента' });

    for (let index = 1; index <= 6; index += 1) {
      await ask(`Вопрос ${index}`);
      await within(section()).findByText(`Вопросов: ${index} из 6`);
    }
    // Последний запрос — 11 сообщений: сервер принимает до 12.
    expect(calls.at(-1)?.body?.messages).toHaveLength(11);
    expect(within(section()).getByText(/Демо-разговор закончился/)).toBeInTheDocument();
    expect(within(section()).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(section()).getByRole('link', { name: 'Создать своего агента' })).toHaveAttribute(
      'href',
      '/solutions/new',
    );

    fireEvent.click(within(section()).getByRole('button', { name: 'Начать заново' }));
    expect(within(section()).getByText('Вопросов: 0 из 6')).toBeInTheDocument();
    expect(within(section()).queryByText('Вопрос 1')).not.toBeInTheDocument();
  });

  it('демо выключено или сервер недоступен — раздела нет', async () => {
    const calls = stubDemo(
      () => json(500, {}),
      () => json(503, { error: { code: 'demo_unavailable', message: '' } }),
    );
    renderRoute('/');
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.queryByRole('heading', { name: 'Попробуйте агента' })).not.toBeInTheDocument();
  });

  it('английский интерфейс — каталог на английском', async () => {
    usePreferences.setState({ language: 'en' });
    const calls = stubDemo(() => json(200, { reply: 'Hi', offerContact: false }));
    renderRoute('/');
    expect(await screen.findByRole('heading', { name: 'Try an agent' })).toBeInTheDocument();
    expect(calls[0]?.path).toBe('/api/demo/agents?language=en');
  });
});
