import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookingView, WorkerSettings, WorkerView } from '@/features/builder/api';
import { BookingSection } from '@/pages/solutions/booking-section';
import { resetAuth, resetPreferences } from './test-utils';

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

const workday = [{ from: '10:00', to: '19:00' }];
const settings = (patch: Partial<WorkerSettings> = {}): WorkerSettings => ({
  enabled: false,
  timeZone: 'Europe/Moscow',
  services: [{ key: 's1', name: 'Стрижка', minutes: 60 }],
  hours: { mon: workday, tue: workday, wed: workday, thu: workday, fri: workday, sat: [], sun: [] },
  slotStepMinutes: 30,
  bufferMinutes: 0,
  minLeadHours: 2,
  horizonDays: 30,
  perCustomerActive: 2,
  requirePhone: false,
  confirm: { create: 'auto', change: 'auto_before', changeBeforeHours: 24, autoPerDay: 20 },
  reminders: { enabled: false, hour: 18 },
  ...patch,
});
const view = (patch: Partial<WorkerView> = {}): WorkerView => ({
  available: true,
  platform: true,
  google: 'connected',
  settings: settings(),
  problems: [],
  ...patch,
});
const future = new Date(Date.now() + 3 * 86_400_000).toISOString();
const futureEnd = new Date(Date.parse(future) + 3_600_000).toISOString();
const booking = (patch: Partial<BookingView> = {}): BookingView => ({
  id: 'bk' + 'a'.repeat(24),
  conversationId: 'c1',
  serviceKey: 's1',
  serviceName: 'Стрижка',
  startsAt: future,
  endsAt: futureEnd,
  customerName: 'Анна',
  customerContact: '+79161234567',
  channel: 'telegram',
  status: 'confirmed',
  confirmedBy: 'auto',
  rescheduledFrom: null,
  pendingChange: null,
  decisionUntil: null,
  reminder: 'none',
  remindAt: null,
  calendarSynced: true,
  conversationDeleted: false,
  calendar: 'synced',
  createdAt: '2026-12-13T10:00:00.000Z',
  ...patch,
});

describe('«Запись клиентов» в кабинете бота', () => {
  beforeEach(() => {
    resetAuth();
    resetPreferences();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('не пилот или сервер без раздела — ничего не показывается, список не грузится', async () => {
    for (const response of [
      () => json(200, { worker: view({ available: false }) }),
      () => json(404, { error: { code: 'not_found', message: '' } }),
    ]) {
      const calls = stubFetch(response);
      const { container, unmount } = render(<BookingSection id="b1" onConversations={() => {}} />);
      await waitFor(() => expect(calls.length).toBe(1));
      await waitFor(() => expect(container.innerHTML).toBe(''));
      expect(calls.some((call) => call.path.endsWith('/bookings'))).toBe(false);
      unmount();
    }
  });

  it('нет тарифа с записью: строка «входит в тарифы Start, Growth, Business и Scale», ссылка на «Тарифы», записи видны, настроек нет', async () => {
    const calls = stubFetch((call) =>
      call.path.endsWith('/bookings')
        ? json(200, { bookings: [booking()] })
        : json(200, {
            worker: view({
              available: false,
              access: 'tier_required',
              problems: ['tier_required'],
            }),
          }),
    );
    render(
      <MemoryRouter>
        <BookingSection id="b1" onConversations={() => {}} />
      </MemoryRouter>,
    );
    const notice = await screen.findByTestId('booking-tier-required');
    expect(notice).toHaveTextContent(
      'Запись клиентов входит в тарифы Start, Growth, Business и Scale.',
    );
    expect(notice).toHaveTextContent(/Уже созданные работают/);
    expect(within(notice).getByRole('link', { name: 'Тарифы' })).toHaveAttribute(
      'href',
      '/pricing',
    );
    await waitFor(() => expect(calls.some((call) => call.path.endsWith('/bookings'))).toBe(true));
    expect(await screen.findByText(/Анна/)).toBeInTheDocument();
    expect(screen.queryByText('Настройки записи')).toBeNull();
  });

  it('раздел выключен (AGENT_WORKER=off) — ничего не показывается', async () => {
    const calls = stubFetch(() =>
      json(200, { worker: view({ available: false, access: 'off', problems: ['not_available'] }) }),
    );
    const { container } = render(<BookingSection id="b1" onConversations={() => {}} />);
    await waitFor(() => expect(calls.length).toBe(1));
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });

  it('включение: сервер отказал — список того, что мешает; календарь в запросе не уходит', async () => {
    const calls = stubFetch((call) => {
      if (call.path === '/b1/worker' && call.method === 'GET') {
        return json(200, {
          worker: view({ settings: settings({ calendar: { id: 'x@group.calendar.google.com' } }) }),
        });
      }
      if (call.path === '/b1/bookings') return json(200, { bookings: [] });
      if (call.path === '/b1/worker' && call.method === 'PUT') {
        return json(409, {
          error: {
            code: 'cannot_enable',
            message: 'Агента-работника пока нельзя включить.',
            details: { problems: ['google_not_connected', 'no_hours'] },
          },
        });
      }
      return json(404, {});
    });
    render(<BookingSection id="b1" onConversations={() => {}} />);
    expect(await screen.findByText('Записей пока нет.')).toBeVisible();
    // Запись выключена — пустой список подсказывает, как её включить.
    expect(screen.getByText(/Запись выключена\. Включите её ниже/)).toBeVisible();
    const save = screen.getByRole('button', { name: 'Сохранить настройки записи' });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Агент записывает клиентов/));
    fireEvent.click(save);
    expect(await screen.findByText('Агента-работника пока нельзя включить.')).toBeVisible();
    expect(screen.getByText(/подключите Google \(Автоматизации → Google\)/)).toBeVisible();
    expect(screen.getByText(/укажите рабочие часы/)).toBeVisible();
    const put = calls.find((call) => call.method === 'PUT')!;
    expect(put.body?.enabled).toBe(true);
    expect('calendar' in (put.body ?? {})).toBe(false);
  });

  it('услуги и часы: новая услуга получает свободный ключ, выходной получает часы; сохраняется целиком', async () => {
    const calls = stubFetch((call) => {
      if (call.path === '/b1/worker' && call.method === 'GET') return json(200, { worker: view() });
      if (call.path === '/b1/bookings') return json(200, { bookings: [] });
      if (call.path === '/b1/worker' && call.method === 'PUT') {
        return json(200, { worker: view({ settings: call.body as unknown as WorkerSettings }) });
      }
      return json(404, {});
    });
    render(<BookingSection id="b1" onConversations={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить услугу' }));
    fireEvent.change(screen.getByLabelText('Название услуги 2'), {
      target: { value: 'Окрашивание' },
    });
    fireEvent.change(screen.getByLabelText('Минут 2'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Добавить часы Сб' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить настройки записи' }));
    expect(await screen.findByText(/^Сохранено./)).toBeVisible();
    const put = calls.find((call) => call.method === 'PUT')!;
    expect(put.body?.services).toEqual([
      { key: 's1', name: 'Стрижка', minutes: 60 },
      { key: 's2', name: 'Окрашивание', minutes: 120 },
    ]);
    expect((put.body?.hours as WorkerSettings['hours']).sat).toEqual([
      { from: '10:00', to: '19:00' },
    ]);
    expect(screen.getByRole('button', { name: 'Сохранить настройки записи' })).toBeDisabled();
  });

  it('запись в Altegio: неясную просят проверить в журнале, отмена — и там', async () => {
    const pending = {
      status: 'awaiting_owner',
      pendingChange: 'create',
      decisionUntil: future,
    } as const;
    let answer: Record<string, unknown> = {};
    stubFetch((call) => {
      if (call.path === '/b1/worker') return json(200, { worker: view({ settings: settings() }) });
      if (call.path.endsWith('/cancel')) return json(200, { booking: booking(), ...answer });
      return json(200, {
        bookings: [
          booking({ ...pending, id: 'x1', external: true }),
          booking({ id: 'x2', customerName: 'Олег', external: true }),
        ],
      });
    });
    render(<BookingSection id="b1" onConversations={() => {}} />);
    const unclear = (await screen.findByText(/Анна/)).closest('li')!;
    expect(within(unclear).getByText(/Откройте журнал Altegio/)).toBeVisible();
    expect(within(unclear).getByRole('button', { name: 'Подтвердить' })).toBeVisible();

    const item = screen.getByText(/Олег/).closest('li')!;
    const cancel = () => {
      fireEvent.click(within(item).getByRole('button', { name: 'Отменить' }));
      expect(within(item).getByText(/Она отменится и в Altegio/)).toBeVisible();
      fireEvent.click(within(item).getByRole('button', { name: 'Отменить запись' }));
    };
    cancel();
    expect(await within(item).findByText('Запись отменена и в Altegio.')).toBeVisible();
    answer = { message: 'В Altegio эту запись уберите сами.' };
    cancel();
    expect(await within(item).findByText('В Altegio эту запись уберите сами.')).toBeVisible();
  });

  it('«Записи»: отмена с подтверждением, отказ удаления 409 — текст сервера у записи, не ошибка', async () => {
    let current = [booking()];
    const conversations: Array<ReadonlySet<string>> = [];
    const calls = stubFetch((call) => {
      if (call.path === '/b1/worker')
        return json(200, { worker: view({ settings: settings({ enabled: true }) }) });
      if (call.path === '/b1/bookings') return json(200, { bookings: current });
      if (call.path.endsWith('/cancel')) {
        current = [booking({ status: 'cancelled', calendarSynced: false, calendar: 'pending' })];
        return json(200, { booking: current[0], clientNotified: false });
      }
      if (call.method === 'DELETE') {
        return json(409, {
          error: {
            code: 'cancel_first',
            message: 'Это предстоящая подтверждённая запись. Сначала отмените её.',
          },
        });
      }
      return json(404, {});
    });
    render(<BookingSection id="b1" onConversations={(ids) => conversations.push(ids)} />);
    const item = (await screen.findByText(/Анна/)).closest('li')!;
    expect(within(item).getByText('Подтверждена')).toBeVisible();
    await waitFor(() => expect(conversations.at(-1)?.has('c1')).toBe(true));

    fireEvent.click(within(item).getByRole('button', { name: 'Удалить' }));
    fireEvent.click(within(item).getByRole('button', { name: 'Удалить' }));
    const refusal = await within(item).findByText(/Сначала отмените её/);
    expect(refusal.closest('[role="alert"]')).not.toBeNull();

    fireEvent.click(within(item).getByRole('button', { name: 'Отменить' }));
    expect(within(item).getByText(/клиенту придёт сообщение об отмене/)).toBeVisible();
    fireEvent.click(within(item).getByRole('button', { name: 'Не надо' }));
    expect(calls.some((call) => call.path.endsWith('/cancel'))).toBe(false);
    fireEvent.click(within(item).getByRole('button', { name: 'Отменить' }));
    fireEvent.click(within(item).getByRole('button', { name: 'Отменить запись' }));
    expect(await screen.findByText('Отменена')).toBeVisible();
    expect(screen.getByText('Записывается в Google')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Отменить' })).toBeNull();
  });

  it('«Записи»: прошедший визит — отметка «пришёл / не пришёл», её можно снять', async () => {
    const past = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    let current = [
      booking({ startsAt: past(3), endsAt: past(2) }),
      booking({ id: 'bk' + 'c'.repeat(24), customerName: 'Борис' }),
    ];
    const marks: unknown[] = [];
    stubFetch((call) => {
      if (call.path === '/b1/worker')
        return json(200, { worker: view({ settings: settings({ enabled: true }) }) });
      if (call.path === '/b1/bookings') return json(200, { bookings: current });
      if (call.path.endsWith('/visit')) {
        const outcome = (call.body as { outcome: 'came' | 'no_show' | null }).outcome;
        marks.push(outcome);
        current = [{ ...current[0]!, visitOutcome: outcome }, current[1]!];
        return json(200, { outcome });
      }
      return json(404, {});
    });
    render(<BookingSection id="b1" onConversations={() => {}} />);
    const row = async (name: RegExp) => (await screen.findByText(name)).closest('li')!;
    const later = await row(/Борис/);
    expect(within(later).queryByRole('button', { name: 'Не пришёл' })).toBeNull();
    fireEvent.click(within(await row(/Анна/)).getByRole('button', { name: 'Не пришёл' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Снять отметку' }));
    expect(await screen.findByRole('button', { name: 'Клиент пришёл' })).toBeVisible();
    expect(marks).toEqual(['no_show', null]);
  });

  it('«Записи»: удаление — итог сервера; копия не удалась — «Записать в календарь»', async () => {
    let current = [
      booking({
        id: 'bk' + 'b'.repeat(24),
        status: 'cancelled',
        calendar: 'failed',
        calendarSynced: false,
        conversationDeleted: true,
        conversationId: null,
      }),
    ];
    const calls = stubFetch((call) => {
      if (call.path === '/b1/worker')
        return json(200, { worker: view({ settings: settings({ enabled: true }) }) });
      if (call.path === '/b1/bookings') return json(200, { bookings: current });
      if (call.path.endsWith('/sync')) {
        current = [{ ...current[0]!, calendar: 'synced', calendarSynced: true }];
        return json(200, { result: 'retrying', booking: current[0] });
      }
      if (call.method === 'DELETE') {
        current = [];
        return json(200, {
          deleted: true,
          declinedReschedule: true,
          message: 'Запись удалена. Ожидавший её перенос отклонён.',
        });
      }
      return json(404, {});
    });
    render(<BookingSection id="b1" onConversations={() => {}} />);
    const item = (await screen.findByText(/разговор удалён/)).closest('li')!;
    expect(within(item).getByText('Нет в Google Календаре')).toBeVisible();
    fireEvent.click(within(item).getByRole('button', { name: 'Записать в календарь' }));
    expect(await screen.findByText('Запись есть в Google Календаре.')).toBeVisible();
    expect(
      calls.filter((call) => call.method === 'POST' && call.path.endsWith('/sync')),
    ).toHaveLength(1);
    await waitFor(() => expect(screen.queryByText('Нет в Google Календаре')).toBeNull());

    const again = screen.getByText(/разговор удалён/).closest('li')!;
    fireEvent.click(within(again).getByRole('button', { name: 'Удалить' }));
    expect(within(again).getByText(/Удалить запись без возврата\?/)).toBeVisible();
    fireEvent.click(within(again).getByRole('button', { name: 'Удалить' }));
    expect(await screen.findByText('Запись удалена. Ожидавший её перенос отклонён.')).toBeVisible();
    expect(await screen.findByText('Записей пока нет.')).toBeVisible();
    // Запись включена — подсказка, где появятся записи.
    expect(screen.getByText(/Клиент запишется прямо в разговоре с агентом/)).toBeVisible();
  });

  it('«Записи»: ждёт решения — срок, «Подтвердить» и «Отклонить»; отмены и удаления у такой записи нет', async () => {
    const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
    let current = [
      booking({
        status: 'awaiting_owner',
        confirmedBy: null,
        pendingChange: 'create',
        decisionUntil: until,
        calendarSynced: false,
        calendar: null,
      }),
      booking({
        id: 'bk' + 'c'.repeat(24),
        customerName: 'Борис',
        pendingChange: 'cancel',
        decisionUntil: until,
      }),
    ];
    const calls = stubFetch((call) => {
      if (call.path === '/b1/worker')
        return json(200, { worker: view({ settings: settings({ enabled: true }) }) });
      if (call.path === '/b1/bookings') return json(200, { bookings: current });
      if (call.path.endsWith('/decision')) {
        const confirmed = booking({ confirmedBy: 'owner', calendar: 'pending' });
        current = [confirmed, current[1]!];
        return json(200, {
          booking: confirmed,
          outcome: 'confirmed',
          delivery: 'sent',
          message: 'Подтверждено. Клиенту отправлено сообщение.',
        });
      }
      return json(404, {});
    });
    render(<BookingSection id="b1" onConversations={() => {}} />);
    const item = (await screen.findByText(/Анна/)).closest('li')!;
    expect(within(item).getByText('Ждёт вас')).toBeVisible();
    expect(within(item).getByText(/Новая запись ждёт вашего решения до/)).toBeVisible();
    expect(within(item).queryByRole('button', { name: 'Удалить' })).toBeNull();
    expect(within(item).queryByRole('button', { name: 'Отменить' })).toBeNull();

    const other = screen.getByText(/Борис/).closest('li')!;
    expect(within(other).getByText(/Клиент просит отменить запись/)).toBeVisible();
    expect(within(other).queryByRole('button', { name: 'Отменить' })).toBeNull();

    fireEvent.click(within(item).getByRole('button', { name: 'Подтвердить' }));
    expect(await screen.findByText('Подтверждено. Клиенту отправлено сообщение.')).toBeVisible();
    const decision = calls.find((call) => call.path.endsWith('/decision'))!;
    expect(decision.method).toBe('POST');
    expect(decision.path).toBe(`/b1/bookings/${'bk' + 'a'.repeat(24)}/decision`);
    expect(decision.body).toEqual({ decision: 'confirm' });
    await waitFor(() => expect(screen.getAllByText('Подтверждена')).toHaveLength(2));
  });

  it('«Записи»: срок решения прошёл — кнопок нет, «изменение не применится»', async () => {
    stubFetch((call) => {
      if (call.path === '/b1/worker')
        return json(200, { worker: view({ settings: settings({ enabled: true }) }) });
      if (call.path === '/b1/bookings')
        return json(200, {
          bookings: [
            booking({
              status: 'awaiting_owner',
              pendingChange: 'reschedule',
              rescheduledFrom: 'bk' + 'd'.repeat(24),
              decisionUntil: new Date(Date.now() - 60_000).toISOString(),
              calendar: null,
            }),
          ],
        });
      return json(404, {});
    });
    render(<BookingSection id="b1" onConversations={() => {}} />);
    const item = (await screen.findByText(/Анна/)).closest('li')!;
    expect(within(item).getByText(/Срок решения истёк/)).toBeVisible();
    expect(within(item).queryByRole('button', { name: 'Подтвердить' })).toBeNull();
  });

  it('напоминания: галочка и час уходят в настройках; у записей — срок и итог напоминания', async () => {
    const remindAt = new Date(Date.parse(future) - 86_400_000).toISOString();
    const calls = stubFetch((call) => {
      if (call.path === '/b1/worker' && call.method === 'GET') return json(200, { worker: view() });
      if (call.path === '/b1/bookings')
        return json(200, {
          bookings: [
            booking({ reminder: 'scheduled', remindAt }),
            booking({
              id: 'bk' + 'b'.repeat(24),
              customerName: 'Борис',
              reminder: 'skipped_window',
            }),
            booking({ id: 'bk' + 'c'.repeat(24), customerName: 'Вера', reminder: 'sent' }),
            booking({
              id: 'bk' + 'd'.repeat(24),
              customerName: 'Глеб',
              channel: 'telegram_business',
              reminder: 'skipped_window',
            }),
          ],
        });
      if (call.path === '/b1/worker' && call.method === 'PUT') {
        return json(200, { worker: view({ settings: call.body as unknown as WorkerSettings }) });
      }
      return json(404, {});
    });
    render(<BookingSection id="b1" onConversations={() => {}} />);
    const anna = (await screen.findByText(/Анна/)).closest('li')!;
    expect(within(anna).getByText(/^Напоминание клиенту — /)).toBeVisible();
    const boris = screen.getByText(/Борис/).closest('li')!;
    expect(
      within(boris).getByText('Без напоминания: клиент не писал в WhatsApp больше суток'),
    ).toBeVisible();
    const vera = screen.getByText(/Вера/).closest('li')!;
    expect(within(vera).getByText('Напоминание отправлено')).toBeVisible();
    const gleb = screen.getByText(/Глеб/).closest('li')!;
    expect(within(gleb).getByText(/Личный Telegram/)).toBeVisible();
    expect(
      within(gleb).getByText('Напоминание отправляете вы: готовый текст — в боте Ketner'),
    ).toBeVisible();

    expect(screen.queryByLabelText('Во сколько напоминать')).toBeNull();
    fireEvent.click(screen.getByLabelText(/Напоминать клиентам накануне/));
    expect(screen.getByText(/На сайте напоминаний нет/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('Во сколько напоминать'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить настройки записи' }));
    expect(await screen.findByText(/^Сохранено./)).toBeVisible();
    const put = calls.find((call) => call.method === 'PUT')!;
    expect(put.body?.reminders).toEqual({ enabled: true, hour: 10 });
  });

  it('записи ведёт Altegio: расписание Ketner скрыто, остаются правила; они сохраняются и без Google', async () => {
    const calls = stubFetch((call) => {
      if (call.path.endsWith('/bookings')) return json(200, { bookings: [] });
      if (call.path.endsWith('/booking-system')) {
        return json(200, {
          available: true,
          connected: true,
          system: 'altegio',
          status: 'connected',
          formId: 123,
          lastErrorCode: null,
        });
      }
      return json(200, {
        worker: view({
          settings: settings({ enabled: true, ...(call.body as Partial<WorkerSettings> | null) }),
          problems: ['google_not_connected'],
        }),
      });
    });
    render(
      <MemoryRouter>
        <BookingSection id="b1" onConversations={() => {}} />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/появится здесь и в журнале Altegio/)).toBeInTheDocument();
    expect(screen.queryByText('Агент записывает клиентов')).toBeNull();
    expect(screen.queryByText('Часовой пояс')).toBeNull();
    expect(screen.queryByText(/Напоминать клиентам/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Записей в день без вас'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить настройки записи' }));
    await waitFor(() => expect(calls.some(({ method }) => method === 'PUT')).toBe(true));
    const { body } = calls.find(({ method }) => method === 'PUT')!;
    expect(body).toMatchObject({ enabled: false, confirm: { autoPerDay: 5 } });
  });
});
