/**
 * Онлайн-запись Altegio ключом формы (docs/ONLINE_BOOKING.md, 3). Формат — по документации Altegio на
 * 26.12.2026: https://developer.alteg.io/en/online-booking/booking-site.
 *
 * - Адрес сервера постоянный: из ссылки владельца берётся только номер формы. Перенаправления не
 *   выполняются.
 * - Наружу выходят только коды ошибок. Текст ответа попадает в ошибку в одном случае — когда бизнес
 *   просит связаться с ним напрямую (`refused`): Altegio предназначает его клиенту.
 * - Создание записи не повторяется никогда. Ответа нет или он непонятен — `unclear`: запись могла
 *   создаться.
 */

import { htmlToText } from '../mail/html-text.js';
import type { RequestQueue } from './queue.js';

const API = 'https://api.alteg.io/api/v1';
const TIMEOUT_MS = 15_000;
const MESSAGE_MAX = 300;

/** Куда и чем обращаться. `formId` обязателен при записи ключом формы. */
export interface AltegioAccess {
  key: string;
  locationId: number;
  formId: number;
}

const KEY = /^ag_bk_pub_[A-Za-z0-9_-]{4,200}$/;
/** `n123.alteg.io`: буква и номер формы. */
const FORM_HOST = /^[a-z]{0,2}([1-9]\d{0,11})\.alteg\.io$/;

export function parseAltegioKey(value: string): string | null {
  const key = value.trim();
  return KEY.test(key) ? key : null;
}

/** Номер формы из её ссылки; `null` — это не ссылка на форму Altegio. */
export function parseAltegioForm(value: string): number | null {
  const text = value.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const id = FORM_HOST.exec(url.host)?.[1];
  return id ? Number(id) : null;
}

export type AltegioErrorCode =
  /** Ключ перевыпущен, удалён или неверен. */
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  /** Своя очередь полна или Altegio просит подождать: запрос не выполнен. */
  | 'busy'
  /** Не ответил; запрос ничего не менял. */
  | 'unavailable'
  /** Запрос на запись ушёл, а чем кончился — неизвестно. */
  | 'unclear'
  | 'bad_response'
  /** Время уже заняли. */
  | 'taken'
  /** На это время нет свободных сотрудников. */
  | 'no_staff'
  | 'bad_phone'
  /** Бизнес подтверждает телефон кодом из SMS. */
  | 'code_required'
  /** Запись онлайн закрыта этому клиенту или для этого визита: дальше — человек. */
  | 'refused'
  /** Остальное: данные не приняты, запись не создана. */
  | 'rejected';

export class AltegioError extends Error {
  constructor(
    readonly code: AltegioErrorCode,
    /** Только у `refused`: что Altegio просит передать клиенту, простым текстом. */
    readonly customerMessage: string | null = null,
  ) {
    super(`Altegio: ${code}`);
    this.name = 'AltegioError';
  }
}

export interface AltegioForm {
  locationId: number;
  /** Форма сети: филиалов несколько. */
  chain: boolean;
  phoneConfirmation: boolean;
}

export interface AltegioService {
  id: number;
  title: string;
  priceMin: number;
  priceMax: number;
  /** Длительность у выбранного сотрудника; без него Altegio её не сообщает. */
  seconds: number | null;
}

export interface AltegioStaff {
  id: number;
  name: string;
  specialization: string;
  /** Есть ли у него свободное время. */
  bookable: boolean;
}

export interface AltegioTime {
  /** Начало со смещением пояса филиала, как прислал Altegio. */
  datetime: string;
  seconds: number;
}

export interface AltegioVisit {
  serviceIds: number[];
  /** 0 — любой свободный сотрудник. */
  staffId: number;
  /** `datetime` из `times()`. */
  datetime: string;
}

export interface AltegioRecord {
  recordId: number;
  /** Код записи: по нему её можно перенести и отменить. */
  code: string;
}

export interface AltegioRecordView {
  datetime: string;
  seconds: number;
  staffId: number | null;
  staffName: string | null;
  deleted: boolean;
  canMove: boolean;
  canCancel: boolean;
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): Json[] => {
  if (!Array.isArray(value)) throw new AltegioError('bad_response');
  return value.map(object);
};
const positive = (value: unknown): number | null => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};
const amount = (value: unknown): number => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
};
/** Чужой текст: одна строка без управляющих знаков, ограниченной длины. */
const line = (value: unknown, max: number): string =>
  String(value ?? '')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim()
    .slice(0, max);

const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:?\d{2}|Z)$/;
/** При записи Altegio ждёт местное время филиала без смещения. */
const localTime = (datetime: string): string => {
  if (!DATETIME.test(datetime)) throw new AltegioError('rejected');
  return datetime.slice(0, 19);
};

/** Числовой код отказа: документация не говорит, где он стоит, поэтому смотрим все места. */
function refusalCode(meta: Json): string {
  const errors = object(meta.errors);
  return [meta.error_code, meta.code, errors.code, errors.error_code]
    .filter((value) => typeof value === 'string' || typeof value === 'number')
    .join(' ');
}

const REFUSALS: ReadonlyArray<[RegExp, AltegioErrorCode]> = [
  [/online_booking_refused/, 'refused'],
  // 409 — время заняли или оно вне рабочих часов. В запросе всегда одна запись, поэтому не создано ничего.
  [/\b(409|433|437)\b/, 'taken'],
  [/\b436\b/, 'no_staff'],
  [/\b431\b/, 'bad_phone'],
  [/\b432\b/, 'code_required'],
  // Чёрный список: причину клиенту не называем, поэтому и текста нет.
  [/\b434\b/, 'refused'],
];

function classify(status: number, data: unknown, { writing = false }: SendOptions): AltegioError {
  const meta = object(object(data).meta);
  if (status === 401) return new AltegioError('unauthorized');
  if (status === 429) return new AltegioError('busy');
  if (status >= 400 && status < 500 && status !== 408) {
    const codes = `${refusalCode(meta)} ${status}`;
    const code = REFUSALS.find(([pattern]) => pattern.test(codes))?.[1];
    if (code === 'refused' && /online_booking_refused/.test(codes)) {
      const text = line(htmlToText(String(meta.message ?? '')), MESSAGE_MAX);
      return new AltegioError('refused', text || null);
    }
    if (code) return new AltegioError(code);
    if (status === 404) return new AltegioError('not_found');
    if (status === 403) return new AltegioError('forbidden');
    return new AltegioError('rejected');
  }
  if (writing) return new AltegioError('unclear');
  return new AltegioError(status >= 500 || status === 408 ? 'unavailable' : 'bad_response');
}

interface SendOptions {
  body?: Json;
  /** Запрос создаёт или меняет запись: неизвестный исход остаётся неизвестным. */
  writing?: boolean;
}

export interface AltegioOptions {
  queue: RequestQueue;
  fetchImpl?: typeof fetch;
}

export type AltegioClient = ReturnType<typeof createAltegioClient>;

export function createAltegioClient({ queue, fetchImpl = fetch }: AltegioOptions) {
  const send = async (
    key: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    options: SendOptions = {},
  ): Promise<{ status: number; data: unknown }> => {
    if (!(await queue.enter())) throw new AltegioError('busy');
    let response: Response;
    let data: unknown;
    try {
      response = await fetchImpl(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/vnd.api.v2+json',
          'Content-Type': 'application/json',
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await response.text();
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new AltegioError(options.writing ? 'unclear' : 'unavailable');
    }
    if (response.status === 429) {
      queue.pause((Number(response.headers.get('Retry-After')) || 10) * 1_000);
    }
    if (!response.ok || object(data).success === false) {
      throw classify(response.status, data, options);
    }
    return { status: response.status, data };
  };
  const read = async (key: string, path: string) =>
    object((await send(key, 'GET', path)).data).data;
  const query = (serviceIds: readonly number[], extra: Record<string, string> = {}) => {
    const params = new URLSearchParams(extra);
    for (const id of serviceIds) params.append('service_ids[]', String(id));
    const text = params.toString();
    return text ? `?${text}` : '';
  };
  const appointments = (visit: AltegioVisit) => [
    {
      id: 1,
      services: visit.serviceIds,
      staff_id: visit.staffId,
      datetime: localTime(visit.datetime),
    },
  ];
  const recordPath = (access: AltegioAccess, record: AltegioRecord) =>
    `/book_record/${access.locationId}/${record.recordId}/${encodeURIComponent(record.code)}`;

  return {
    async form(key: string, formId: number): Promise<AltegioForm> {
      const data = object(await read(key, `/bookform/${formId}`));
      const locationId = positive(data.company_id);
      if (!locationId) throw new AltegioError('bad_response');
      return {
        locationId,
        chain: positive(data.group_id) !== null,
        phoneConfirmation: data.phone_confirmation === true,
      };
    },

    /** Услуги, открытые для онлайн-записи. С сотрудником — только его, вместе с длительностью. */
    async services(
      { key, locationId }: Pick<AltegioAccess, 'key' | 'locationId'>,
      staffId = 0,
    ): Promise<AltegioService[]> {
      const extra = { without_seances: '1', ...(staffId ? { staff_id: String(staffId) } : {}) };
      const data = object(await read(key, `/book_services/${locationId}${query([], extra)}`));
      return list(data.services).flatMap((item) => {
        const id = positive(item.id);
        const title = line(item.title, 200);
        // `active: 0` — услуга выключена.
        if (!id || !title || Number(item.active ?? 1) === 0) return [];
        const priceMin = amount(item.price_min);
        return [
          {
            id,
            title,
            priceMin,
            priceMax: Math.max(priceMin, amount(item.price_max)),
            seconds: positive(item.seance_length),
          },
        ];
      });
    },

    async staff(
      { key, locationId }: Pick<AltegioAccess, 'key' | 'locationId'>,
      serviceIds: readonly number[] = [],
    ): Promise<AltegioStaff[]> {
      const data = await read(key, `/book_staff/${locationId}${query(serviceIds)}`);
      return list(data).flatMap((item) => {
        const id = positive(item.id);
        const name = line(item.name, 200);
        if (!id || !name) return [];
        return [
          {
            id,
            name,
            specialization: line(item.specialization, 200),
            bookable: item.bookable === true,
          },
        ];
      });
    },

    /** Дни со свободным временем, `ГГГГ-ММ-ДД`, от `from` до `to` включительно. */
    async days(
      { key, locationId }: AltegioAccess,
      input: { serviceIds: readonly number[]; staffId: number; from: string; to: string },
    ): Promise<string[]> {
      const extra = {
        staff_id: String(input.staffId),
        date_from: input.from,
        date_to: input.to,
      };
      const data = object(
        await read(key, `/book_dates/${locationId}${query(input.serviceIds, extra)}`),
      );
      if (!Array.isArray(data.booking_dates)) throw new AltegioError('bad_response');
      return data.booking_dates
        .filter((day): day is string => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day))
        .filter((day) => day >= input.from && day <= input.to)
        .sort();
    },

    async times(
      { key, locationId }: AltegioAccess,
      input: { serviceIds: readonly number[]; staffId: number; day: string },
    ): Promise<AltegioTime[]> {
      const path = `/book_times/${locationId}/${input.staffId}/${encodeURIComponent(input.day)}`;
      return list(await read(key, `${path}${query(input.serviceIds)}`)).flatMap((item) => {
        const datetime = String(item.datetime ?? '');
        const seconds = positive(item.sum_length) ?? positive(item.seance_length);
        return DATETIME.test(datetime) && seconds ? [{ datetime, seconds }] : [];
      });
    },

    /** Можно ли записать на это время; ничего не создаёт. Нельзя — ошибка с причиной. */
    async check({ key, locationId }: AltegioAccess, visit: AltegioVisit): Promise<void> {
      await send(key, 'POST', `/book_check/${locationId}`, {
        body: { appointments: appointments(visit) },
      });
    },

    /** Записать клиента. `unclear` — запись могла создаться: не повторять. */
    async create(
      { key, locationId, formId }: AltegioAccess,
      input: { visit: AltegioVisit; name: string; phone: string; email?: string; comment?: string },
    ): Promise<AltegioRecord> {
      const body = {
        phone: input.phone,
        fullname: input.name,
        // Поле обязательно, даже пустое: почту требуют не все.
        email: input.email ?? '',
        ...(input.comment ? { comment: input.comment } : {}),
        bookform_id: formId,
        appointments: appointments(input.visit),
      };
      let answer;
      try {
        answer = await send(key, 'POST', `/book_record/${locationId}`, { body, writing: true });
      } catch (error) {
        // Так Altegio отвечает, когда бизнес подтверждает телефон кодом из SMS.
        if (error instanceof AltegioError && error.code === 'forbidden') {
          throw new AltegioError('code_required');
        }
        throw error;
      }
      const [record] = Array.isArray(object(answer.data).data)
        ? (object(answer.data).data as unknown[]).map(object)
        : [];
      const recordId = positive(record?.record_id);
      const code = String(record?.record_hash ?? '');
      if (answer.status !== 201 || !recordId || !/^[\w-]{1,200}$/.test(code)) {
        throw new AltegioError('unclear');
      }
      return { recordId, code };
    },

    async record(access: AltegioAccess, record: AltegioRecord): Promise<AltegioRecordView> {
      const answer = object((await send(access.key, 'GET', recordPath(access, record))).data);
      // Пример ответа в документации — без обёртки `data`.
      const data = 'data' in answer ? object(answer.data) : answer;
      const company = object(data.company);
      const staff = object(data.staff);
      const datetime = String(data.datetime ?? '');
      const seconds = positive(data.length);
      if (!DATETIME.test(datetime) || !seconds) throw new AltegioError('bad_response');
      return {
        datetime,
        seconds,
        staffId: positive(staff.id),
        staffName: line(staff.name, 200) || null,
        deleted: data.deleted === true,
        canMove: company.allow_change_record === true,
        canCancel: company.allow_delete_record === true,
      };
    },

    /** Перенести на другое время. Повтор с тем же временем ничего не портит. */
    async move(access: AltegioAccess, record: AltegioRecord, datetime: string): Promise<void> {
      await send(access.key, 'PUT', recordPath(access, record), {
        body: { datetime: localTime(datetime) },
        writing: true,
      });
    },

    /** Отменить. Записи уже нет — тоже отменена. */
    async cancel(access: AltegioAccess, record: AltegioRecord): Promise<void> {
      try {
        await send(
          access.key,
          'DELETE',
          `/user/records/${record.recordId}/${encodeURIComponent(record.code)}`,
          { writing: true },
        );
      } catch (error) {
        if (error instanceof AltegioError && error.code === 'not_found') return;
        throw error;
      }
    },
  };
}
