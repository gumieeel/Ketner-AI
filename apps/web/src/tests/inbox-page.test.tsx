import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/features/auth/auth-store';
import type { InboxItem, InboxView } from '@/features/builder/api';
import { setSiteFeatures } from '@/lib/features';
import { INBOX_POLL_MS } from '@/pages/inbox/inbox-page';
import { renderRoute, resetAuth, resetPreferences } from './test-utils';

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stubFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const call = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname.replace(/^\/api\/solutions/, ''),
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    return handler(call);
  });
  return calls;
}

function signIn(): void {
  useAuth.setState({
    status: 'authenticated',
    token: 'mock-token',
    user: {
      id: 'u1',
      email: 'owner@example.com',
      name: 'Owner',
      plan: 'credits',
      createdAt: '2026-01-01T00:00:00.000Z',
    } as never,
  });
}

const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const HOSTILE = '<b>Срочно</b> <a href="https://evil.example">жми</a> <img src=x onerror=alert(1)>';

const draft: InboxItem = {
  kind: 'draft',
  id: 'd1',
  solutionId: 'b1',
  solutionName: 'Салон «Лиса»',
  at: soon(10),
  conversationId: 'c1',
  channel: 'telegram',
  question: HOSTILE,
  proposal: 'Да, завтра в 12:00 свободно.',
  offerContact: false,
  decideUntil: soon(10),
};
const booking: InboxItem = {
  kind: 'booking',
  id: 'bk1',
  solutionId: 'b1',
  solutionName: 'Салон «Лиса»',
  at: soon(30),
  conversationId: 'c2',
  channel: 'web',
  change: 'create',
  customerName: 'Анна',
  serviceName: 'Стрижка',
  startsAt: soon(24 * 60),
  endsAt: soon(25 * 60),
  decideUntil: soon(30),
};
const reply: InboxItem = {
  kind: 'reply',
  solutionId: 'b2',
  solutionName: 'Магазин',
  at: soon(-2),
  conversationId: 'c3',
  channel: 'whatsapp',
  lastMessage: 'Вы тут?',
  lastAt: soon(-2),
  until: soon(28),
};
const lead: InboxItem = {
  kind: 'lead',
  id: 'l1',
  solutionId: 'b2',
  solutionName: 'Магазин',
  at: soon(-60),
  conversationId: null,
  name: 'Борис',
  contact: '+7 700 000 00 00',
  question: 'Перезвоните по доставке',
  createdAt: soon(-60),
};

const followup = (extra: Partial<Extract<InboxItem, { kind: 'followup' }>> = {}): InboxItem => ({
  kind: 'followup',
  id: 'fu1',
  solutionId: 'b1',
  solutionName: 'Салон «Лиса»',
  at: soon(60),
  conversationId: 'c4',
  channel: 'telegram',
  step: 1,
  delivery: 'bot',
  question: HOSTILE,
  proposal: 'Здравствуйте! Ваш вопрос ещё актуален?',
  chatUrl: 'tg://user?id=777',
  decideUntil: soon(60),
  ...extra,
});

const letter = (extra: Partial<Extract<InboxItem, { kind: 'mail' }>> = {}): InboxItem => ({
  kind: 'mail',
  id: 'em1',
  at: soon(-30),
  account: 'owner@gmail.com',
  fromName: 'Дарья',
  fromAddress: 'daria@example.com',
  replyTo: 'daria@example.com',
  subject: 'Цена?',
  sorted: true,
  summary: 'Дарья спрашивает цену',
  text: HOSTILE,
  proposal: 'Здравствуйте! Стрижка — 5 000 ₸.',
  ...extra,
});

const feed = (items: InboxItem[]): InboxView => ({
  items,
  counts: {
    draft: items.filter((item) => item.kind === 'draft').length,
    booking: items.filter((item) => item.kind === 'booking').length,
    followup: items.filter((item) => item.kind === 'followup').length,
    reply: items.filter((item) => item.kind === 'reply').length,
    lead: items.filter((item) => item.kind === 'lead').length,
    mail: items.filter((item) => item.kind === 'mail').length,
  },
  truncated: false,
});

/** Сервер с лентой: решённая карточка из следующих ответов уходит. */
function server(initial: InboxItem[], respond?: (call: Call) => Response | null) {
  let items = initial;
  const drop = (key: string) => {
    items = items.filter((item) => ('id' in item ? item.id : item.conversationId) !== key);
  };
  const calls = stubFetch((call) => {
    const custom = respond?.(call);
    if (custom) return custom;
    if (call.path === '/inbox') return json(200, feed(items));
    const draftAction = /^\/b1\/drafts\/(\w+)\/(send|edit)$/.exec(call.path);
    if (draftAction && call.method === 'POST') {
      drop(draftAction[1]!);
      return json(200, { message: { id: 'm9', role: 'assistant' }, draft: { id: draftAction[1] } });
    }
    if (call.path === '/b1/bookings/bk1/decision' && call.method === 'POST') {
      drop('bk1');
      return json(200, {
        booking: { id: 'bk1' },
        outcome: 'confirmed',
        delivery: 'in_chat',
        message: 'Запись подтверждена, клиенту написали.',
      });
    }
    if (call.path === '/b2/conversations/c3/replies' && call.method === 'POST') {
      drop('c3');
      return json(200, {
        message: { id: 'm10', role: 'assistant', author: 'owner', delivery: 'sent' },
        notice: null,
        takeover: { since: soon(0), until: soon(30) },
        duplicate: false,
      });
    }
    if (call.path === '/b2/conversations/c3/takeover' && call.method === 'DELETE') {
      drop('c3');
      return json(200, { notice: null });
    }
    if (call.path === '/inbox/mail/em1/replied' && call.method === 'POST') {
      drop('em1');
      return json(200, { ok: true });
    }
    if (call.path === '/b2/leads/l1' && call.method === 'PATCH') {
      drop('l1');
      return json(200, { lead: { id: 'l1', status: 'done' } });
    }
    return json(404, { error: { code: 'not_found', message: '' } });
  });
  return calls;
}

const card = (name: string) => screen.getByRole('article', { name });
/** Строка над лентой: что сделано. */
const notice = () => screen.getByTestId('inbox-notice');
const inboxReads = (calls: Call[]) => calls.filter((call) => call.path === '/inbox').length;

describe('«Входящие» /inbox (docs/PRODUCT_V2.md, раздел 3)', () => {
  beforeEach(() => {
    resetPreferences();
    resetAuth();
    setSiteFeatures({ discovery: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setSiteFeatures(null);
  });

  it('без входа — предложение войти, лента не запрашивается', async () => {
    const calls = server([draft]);
    renderRoute('/inbox');
    await screen.findByText(/Войдите/);
    expect(
      screen.getAllByRole('link', { name: 'Войти' }).map((link) => link.getAttribute('href')),
    ).toContain('/login?redirect=%2Finbox');
    expect(inboxReads(calls)).toBe(0);
  });

  it('карточки в порядке сервера; текст клиента — только текстом, без ссылок и картинок', async () => {
    signIn();
    server([draft, booking, reply, lead]);
    renderRoute('/inbox');

    const articles = await screen.findAllByRole('article');
    expect(articles.map((article) => article.getAttribute('aria-label'))).toEqual([
      'Агент предлагает ответ',
      'Запись ждёт решения',
      'Клиент ждёт вашего ответа',
      'Новая заявка',
    ]);
    expect(screen.getByText('Решить: 2. Ждут человека: 2.')).toBeVisible();

    const draftCard = card('Агент предлагает ответ');
    expect(within(draftCard).getByText(HOSTILE)).toBeVisible();
    expect(draftCard.querySelector('a[href^="https://evil"], img, b')).toBeNull();
    expect(within(draftCard).getByText(/Салон «Лиса», Telegram/)).toBeVisible();
    expect(within(draftCard).getByText(/^решить до /)).toBeVisible();
    expect(within(draftCard).getByRole('link', { name: 'Открыть разговор' })).toHaveAttribute(
      'href',
      '/solutions/b1?conversation=c1',
    );

    expect(within(card('Запись ждёт решения')).getByText(/^Новая запись: Стрижка, /)).toBeVisible();
    expect(within(card('Запись ждёт решения')).getByText('Клиент: Анна')).toBeVisible();
    expect(within(card('Клиент ждёт вашего ответа')).getByText('Вы тут?')).toBeVisible();
    expect(within(card('Клиент ждёт вашего ответа')).getByText(/WhatsApp/)).toBeVisible();
    const leadCard = card('Новая заявка');
    expect(within(leadCard).getByText('Борис')).toBeVisible();
    expect(within(leadCard).getByText('+7 700 000 00 00')).toBeVisible();
    // У заявки без разговора — ссылка на агента.
    expect(within(leadCard).getByRole('link', { name: 'Открыть агента' })).toHaveAttribute(
      'href',
      '/solutions/b2',
    );
  });

  it('пусто — понятное объяснение и ссылка на агентов', async () => {
    signIn();
    server([]);
    renderRoute('/inbox');
    expect(await screen.findByText('Ничего не ждёт вашего решения')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Мои агенты' })).toHaveAttribute('href', '/solutions');
  });

  it('черновик: «Отправить» — как есть, «Исправить» — ваш текст; карточка уходит', async () => {
    signIn();
    const second: InboxItem = { ...draft, id: 'd2', conversationId: 'c9', question: 'Второй?' };
    const calls = server([draft, second]);
    renderRoute('/inbox');
    await screen.findByText('Второй?');

    const [first, other] = screen.getAllByRole('article', { name: 'Агент предлагает ответ' });
    fireEvent.click(within(first!).getByRole('button', { name: 'Отправить' }));
    await waitFor(() => expect(screen.queryByText(HOSTILE)).toBeNull());
    expect(notice()).toHaveTextContent('Ответ отправлен клиенту.');
    expect(calls.some((call) => call.path === '/b1/drafts/d1/send')).toBe(true);

    fireEvent.click(within(other!).getByRole('button', { name: 'Исправить' }));
    const field = within(other!).getByLabelText('Исправленный ответ клиенту');
    expect(field).toHaveValue('Да, завтра в 12:00 свободно.');
    fireEvent.change(field, { target: { value: '  Да, ждём в 12:00.  ' } });
    fireEvent.click(within(other!).getByRole('button', { name: 'Отправить исправленный' }));
    await waitFor(() => expect(screen.queryByText('Второй?')).toBeNull());
    expect(calls.find((call) => call.path === '/b1/drafts/d2/edit')?.body).toEqual({
      content: 'Да, ждём в 12:00.',
    });
    expect(await screen.findByText('Ничего не ждёт вашего решения')).toBeVisible();
  });

  it('черновик уже решён в Telegram — отказ в карточке и свежая лента', async () => {
    signIn();
    let decided = false;
    const calls = server([draft], (call) => {
      if (call.path === '/inbox' && decided) return json(200, feed([]));
      if (call.path === '/b1/drafts/d1/send') {
        decided = true;
        return json(409, { error: { code: 'draft_decided', message: 'Черновик уже решён.' } });
      }
      return null;
    });
    renderRoute('/inbox');
    fireEvent.click(await screen.findByRole('button', { name: 'Отправить' }));
    expect(await screen.findByText('Ничего не ждёт вашего решения')).toBeVisible();
    expect(inboxReads(calls)).toBe(2);
  });

  it('запись: «Подтвердить» — решение уходит, над лентой — что сделано', async () => {
    signIn();
    const calls = server([booking]);
    renderRoute('/inbox');
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() =>
      expect(notice()).toHaveTextContent('Запись подтверждена, клиенту написали.'),
    );
    expect(calls.find((call) => call.path === '/b1/bookings/bk1/decision')?.body).toEqual({
      decision: 'confirm',
    });
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('клиент ждёт ответа: ответ уходит с id сообщения; не дошёл — предупреждение', async () => {
    signIn();
    const calls = server([reply], (call) =>
      call.path === '/b2/conversations/c3/replies'
        ? json(200, {
            message: { id: 'm10', role: 'assistant', delivery: 'outside_window' },
            notice: null,
            takeover: { since: soon(0), until: soon(30) },
            duplicate: false,
          })
        : null,
    );
    renderRoute('/inbox');
    const field = await screen.findByLabelText('Ваш ответ клиенту');
    fireEvent.change(field, { target: { value: 'Да, на связи.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    await waitFor(() => expect(notice()).toHaveTextContent(/Не доставлено/));
    const sent = calls.find((call) => call.path === '/b2/conversations/c3/replies');
    expect(sent?.body).toMatchObject({ content: 'Да, на связи.' });
    expect(String(sent?.body?.clientMessageId)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('«Вернуть агенту» и заявка «обработана» — прежние адреса кабинета', async () => {
    signIn();
    const calls = server([reply, lead]);
    renderRoute('/inbox');
    fireEvent.click(await screen.findByRole('button', { name: 'Вернуть агенту' }));
    await waitFor(() => expect(notice()).toHaveTextContent('Разговор снова ведёт агент.'));
    expect(
      calls.some((c) => c.path === '/b2/conversations/c3/takeover' && c.method === 'DELETE'),
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Отметить обработанной' }));
    expect(await screen.findByText('Ничего не ждёт вашего решения')).toBeVisible();
    expect(calls.find((call) => call.path === '/b2/leads/l1')?.body).toEqual({ status: 'done' });
  });

  it('напоминание: первое уходит по «Отправить», поздние отправляете вы; «Не напоминать»', async () => {
    signIn();
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', Object.assign(navigator, { clipboard: { writeText } }));
    let items = [
      followup(),
      followup({ id: 'fu2', step: 2, delivery: 'owner' }),
      followup({ id: 'fu3' }),
    ];
    const calls = stubFetch((call) => {
      if (call.path === '/inbox') return json(200, feed(items));
      const action = /^\/b1\/followups\/(\w+)\/([a-z-]+)$/.exec(call.path);
      if (!action) return json(404, { error: { code: 'not_found', message: '' } });
      if (action[1] === 'fu3') {
        items = items.filter((item) => !('id' in item) || item.id !== 'fu3');
        return json(409, {
          error: { code: 'followup_decided', message: 'Клиент уже написал — напоминание не нужно' },
        });
      }
      items = items.filter((item) => !('id' in item) || item.id !== action[1]);
      return json(200, { ok: true, message: 'ok' });
    });
    renderRoute('/inbox');
    const cards = await screen.findAllByRole('article', { name: 'Клиент замолчал' });
    expect(cards).toHaveLength(3);
    expect(screen.getByText(/Решить: 3/)).toBeVisible();
    // Текст клиента — только текстом.
    expect(within(cards[0]!).getByText(HOSTILE)).toBeVisible();
    expect(cards[0]!.querySelector('img, b')).toBeNull();
    expect(within(cards[0]!).queryByText('Скопировать')).toBeNull();

    // Шаг владельца: скопировать, открыть чат, отметить; «Отправить» ботом нет.
    const own = within(cards[1]!);
    expect(own.queryByRole('button', { name: 'Отправить' })).toBeNull();
    expect(own.getByRole('link', { name: 'Открыть чат' })).toHaveAttribute(
      'href',
      'tg://user?id=777',
    );
    fireEvent.click(own.getByRole('button', { name: 'Скопировать' }));
    expect(await own.findByRole('button', { name: 'Скопировано' })).toBeVisible();
    expect(writeText).toHaveBeenCalledWith('Здравствуйте! Ваш вопрос ещё актуален?');
    fireEvent.click(own.getByRole('button', { name: 'Я отправил' }));
    expect(await screen.findByText('Отмечено: вы отправили сами.')).toBeVisible();
    expect(calls.some((call) => call.path === '/b1/followups/fu2/owner-sent')).toBe(true);

    fireEvent.click(
      within(screen.getAllByRole('article', { name: 'Клиент замолчал' })[0]!).getByRole('button', {
        name: 'Отправить',
      }),
    );
    expect(await screen.findByText('Напоминание отправлено клиенту.')).toBeVisible();
    expect(calls.some((call) => call.path === '/b1/followups/fu1/send')).toBe(true);

    // Клиент успел ответить: отказ, лента перечитана — карточка ушла.
    fireEvent.click(await screen.findByRole('button', { name: 'Не напоминать' }));
    await waitFor(() =>
      expect(screen.queryByRole('article', { name: 'Клиент замолчал' })).toBeNull(),
    );
    expect(calls.some((call) => call.path === '/b1/followups/fu3/dismiss')).toBe(true);
  });

  it('лента обновляется раз в 15 секунд, пока вкладка видима', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signIn();
    let items: InboxItem[] = [];
    const calls = server([], (call) => (call.path === '/inbox' ? json(200, feed(items)) : null));
    renderRoute('/inbox');
    expect(await screen.findByText('Ничего не ждёт вашего решения')).toBeVisible();
    const before = inboxReads(calls);

    items = [lead];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_POLL_MS);
    });
    expect(await screen.findByText('+7 700 000 00 00')).toBeVisible();
    expect(inboxReads(calls)).toBe(before + 1);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_POLL_MS * 2);
    });
    expect(inboxReads(calls)).toBe(before + 1);
    visibility.mockRestore();
  });

  it('письмо: текст без ссылок, скопировать ответ, «Я ответил» убирает карточку', async () => {
    signIn();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal(
      'navigator',
      Object.assign(Object.create(navigator), { clipboard: { writeText } }),
    );
    const calls = server([letter()]);
    renderRoute('/inbox');
    const mail = within(await screen.findByRole('article', { name: 'Письмо ждёт вас' }));
    expect(mail.getByText('Дарья, daria@example.com')).toBeVisible();
    expect(mail.getByText('Дарья спрашивает цену')).toBeVisible();
    expect(mail.getByText('Отвечать на адрес daria@example.com')).toBeVisible();
    expect(mail.getByText(HOSTILE)).toBeInTheDocument();
    expect(card('Письмо ждёт вас').querySelector('a[href^="https://evil"], img, b')).toBeNull();
    expect(mail.getByRole('link', { name: 'Написать письмо' })).toHaveAttribute(
      'href',
      `mailto:daria@example.com?subject=${encodeURIComponent('Re: Цена?')}`,
    );
    fireEvent.click(mail.getByRole('button', { name: 'Скопировать ответ' }));
    expect(await mail.findByRole('button', { name: 'Скопировано' })).toBeVisible();
    expect(writeText).toHaveBeenCalledWith('Здравствуйте! Стрижка — 5 000 ₸.');
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);

    fireEvent.click(mail.getByRole('button', { name: 'Я ответил' }));
    await waitFor(() => expect(notice()).toHaveTextContent('Отмечено: вы ответили.'));
    expect(screen.queryByRole('article', { name: 'Письмо ждёт вас' })).toBeNull();
  });

  it('письмо без разбора и без адреса для ответа', async () => {
    signIn();
    server([
      letter({ sorted: false, summary: null, proposal: null }),
      letter({ id: 'em2', fromAddress: 'no-reply@site.example', replyTo: null, proposal: null }),
    ]);
    renderRoute('/inbox');
    const [raw, robot] = (await screen.findAllByRole('article')).map((item) => within(item));
    expect(raw!.getByText(/не разобрал это письмо/)).toBeVisible();
    expect(raw!.getByText(HOSTILE)).toBeVisible();
    expect(raw!.queryByRole('button', { name: 'Скопировать ответ' })).toBeNull();
    expect(robot!.getByText(/Готового ответа нет/)).toBeVisible();
    expect(robot!.getByText(/Ответить письмом нельзя/)).toBeVisible();
    expect(robot!.queryByRole('link', { name: 'Написать письмо' })).toBeNull();
  });
});
