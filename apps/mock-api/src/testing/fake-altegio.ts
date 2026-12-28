/**
 * Поддельный Altegio для тестов (docs/ONLINE_BOOKING.md): одна форма, один филиал, записи в памяти.
 * Без сети. Время филиала — UTC+5.
 */

export const FAKE_ALTEGIO = {
  key: 'ag_bk_pub_test_key_1',
  formId: 123,
  link: 'https://n123.alteg.io/',
  locationId: 760920,
  haircut: 3412,
  mia: 1700,
  leo: 1701,
} as const;

export interface FakeAltegioRecord {
  id: number;
  hash: string;
  phone: string;
  name: string;
  services: number[];
  staffId: number;
  /** Местное время без смещения. */
  datetime: string;
}

export interface FakeAltegio {
  fetchImpl: typeof fetch;
  requests: Array<{ method: string; path: string; key: string; body: Record<string, unknown> }>;
  /** Действующий ключ; `null` — его перевыпустили. */
  key: string | null;
  /** Свободное время каждого сотрудника, местное: `2027-01-16T11:00:00`. */
  free: string[];
  form: Record<string, unknown>;
  services: Array<Record<string, unknown>>;
  records: Map<number, FakeAltegioRecord>;
  /** Следующий ответ вместо обычного; `lost` — связь оборвалась до выполнения. */
  next: { status: number; body?: unknown; headers?: Record<string, string> } | 'lost' | null;
  /** Следующий запрос выполнится, а ответ не дойдёт. */
  loseAnswer: boolean;
  /**
   * То же, но для ближайшего запроса, который меняет записи (создать, перенести, отменить): ответ
   * потерян, запрос не дошёл или отказ.
   */
  onChange: 'lose_answer' | 'drop' | { status: number; meta: Record<string, unknown> } | null;
  /** Разрешает ли бизнес клиентам переносить и отменять. */
  allowChanges: boolean;
}

export function createFakeAltegio(): FakeAltegio {
  const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(data === undefined ? null : JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  const ok = (data: unknown, status = 200) => json(status, { success: true, data, meta: [] });
  const fail = (status: number, message: string, code?: number | string) =>
    json(status, {
      success: false,
      data: null,
      meta: { message, ...(code === undefined ? {} : { error_code: code }) },
    });
  const staff = [
    { id: FAKE_ALTEGIO.mia, name: 'Мия', specialization: 'Стилист' },
    { id: FAKE_ALTEGIO.leo, name: 'Лео', specialization: 'Барбер' },
  ];
  const isFree = (staffId: number, datetime: string) =>
    fake.free.includes(datetime) &&
    ![...fake.records.values()].some(
      (record) => record.staffId === staffId && record.datetime === datetime,
    );
  const pick = (staffId: number, datetime: string) =>
    staff.map(({ id }) => id).find((id) => (!staffId || id === staffId) && isFree(id, datetime));
  const refusal = (body: Record<string, unknown>) => {
    const [visit] = body.appointments as Array<Record<string, unknown>>;
    const datetime = String(visit?.datetime);
    if (!(visit?.services as number[]).every((id) => fake.services.some((s) => s.id === id))) {
      return fail(422, 'Услуга недоступна');
    }
    return pick(Number(visit?.staff_id), datetime) ? null : fail(422, 'Время занято', 433);
  };

  const answer = (method: string, url: URL, body: Record<string, unknown>): Response => {
    const [, kind, first, second, third] = url.pathname.replace('/api/v1', '').split('/');
    const location = String(FAKE_ALTEGIO.locationId);
    if (kind === 'bookform') {
      return Number(first) === FAKE_ALTEGIO.formId ? ok(fake.form) : fail(404, 'Не найдено');
    }
    if (method === 'DELETE' && kind === 'user' && first === 'records') {
      const record = fake.records.get(Number(second));
      if (!record) return fail(404, 'Не найдено');
      if (record.hash !== third) return fail(403, 'Нет доступа');
      fake.records.delete(record.id);
      return json(200, undefined);
    }
    if (first !== location) return fail(404, 'Не найдено');
    switch (`${method} ${kind}`) {
      case 'GET book_services':
        return ok({ events: [], services: fake.services, category: [] });
      case 'GET book_staff':
        return ok(staff.map((item) => ({ ...item, bookable: fake.free.length > 0 })));
      case 'GET book_dates':
        return ok({ booking_dates: [...new Set(fake.free.map((time) => time.slice(0, 10)))] });
      case 'GET book_times':
        return ok(
          fake.free
            .filter((time) => time.startsWith(third!) && pick(Number(second), time))
            .map((time) => ({
              time: time.slice(11, 16),
              seance_length: 3_600,
              sum_length: 3_600,
              datetime: `${time}+05:00`,
            })),
        );
      case 'POST book_check':
        return refusal(body) ?? ok(null, 201);
      case 'POST book_record': {
        if (body.bookform_id !== FAKE_ALTEGIO.formId || typeof body.email !== 'string') {
          return fail(422, 'Не хватает полей');
        }
        const refused = refusal(body);
        if (refused) return refused;
        const [visit] = body.appointments as Array<Record<string, unknown>>;
        const id = 2_820_000 + fake.requests.length;
        const datetime = String(visit!.datetime);
        const record: FakeAltegioRecord = {
          id,
          hash: `hash${id}`,
          phone: String(body.phone),
          name: String(body.fullname),
          services: visit!.services as number[],
          staffId: pick(Number(visit!.staff_id), datetime)!,
          datetime,
        };
        fake.records.set(id, record);
        return ok([{ id: visit!.id, record_id: id, record_hash: record.hash }], 201);
      }
      case 'GET book_record':
      case 'PUT book_record': {
        const record = fake.records.get(Number(second));
        if (!record) return fail(404, 'Не найдено');
        if (record.hash !== third) return fail(403, 'Нет доступа');
        if (method === 'PUT') {
          const datetime = String(body.datetime);
          if (datetime !== record.datetime && !isFree(record.staffId, datetime)) {
            return fail(409, 'Время занято');
          }
          record.datetime = datetime;
        }
        return ok({
          id: record.id,
          datetime: `${record.datetime}+05:00`,
          length: 3_600,
          deleted: false,
          staff: staff.find(({ id }) => id === record.staffId),
          company: {
            id: location,
            allow_change_record: fake.allowChanges,
            allow_delete_record: fake.allowChanges,
          },
        });
      }
      default:
        return fail(404, 'Не найдено');
    }
  };

  const fake: FakeAltegio = {
    requests: [],
    key: FAKE_ALTEGIO.key,
    free: ['2027-01-16T11:00:00', '2027-01-16T14:00:00', '2027-01-18T10:00:00'],
    form: { group_id: 0, company_id: FAKE_ALTEGIO.locationId, phone_confirmation: false },
    services: [
      {
        id: FAKE_ALTEGIO.haircut,
        title: 'Стрижка',
        price_min: 5_000,
        price_max: 7_000,
        active: 1,
        seance_length: null,
      },
    ],
    records: new Map(),
    next: null,
    loseAnswer: false,
    onChange: null,
    allowChanges: true,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const key = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      fake.requests.push({ method, path: `${url.pathname}${url.search}`, key, body });
      if (url.origin !== 'https://api.alteg.io') throw new Error(`чужой адрес: ${url.origin}`);
      const { next, loseAnswer } = fake;
      fake.next = null;
      fake.loseAnswer = false;
      if (next === 'lost') throw new TypeError('fetch failed');
      if (next) return json(next.status, next.body, next.headers);
      if (key !== fake.key) return fail(401, 'Нужна авторизация');
      const change =
        method !== 'GET' && !url.pathname.includes('/book_check/') ? fake.onChange : null;
      if (change) fake.onChange = null;
      if (change === 'drop') throw new TypeError('fetch failed');
      if (change && change !== 'lose_answer') {
        return json(change.status, { success: false, data: null, meta: change.meta });
      }
      const done = answer(method, url, body);
      if (loseAnswer || change) throw new TypeError('fetch failed');
      return done;
    }) as typeof fetch,
  };
  return fake;
}
