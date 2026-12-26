import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeAltegio, FAKE_ALTEGIO } from '../testing/fake-altegio.js';
import {
  AltegioError,
  createAltegioClient,
  parseAltegioForm,
  parseAltegioKey,
  type AltegioErrorCode,
} from './altegio.js';
import { createRequestQueue, MAX_PAUSE_MS } from './queue.js';

/** Клиент Altegio (docs/ONLINE_BOOKING.md, 3) против подделки: формат запросов, отказы, обрывы. */

const { key, locationId, formId, haircut, mia, leo } = FAKE_ALTEGIO;
const access = { key, locationId, formId };
const visit = { serviceIds: [haircut], staffId: 0, datetime: '2027-01-16T11:00:00+05:00' };
const anna = { visit, name: 'Анна', phone: '+77010000000' };

function setup() {
  const fake = createFakeAltegio();
  const queue = createRequestQueue({ sleep: async () => {}, perSecond: 1_000 });
  return { fake, queue, client: createAltegioClient({ queue, fetchImpl: fake.fetchImpl }) };
}
const fails = (run: Promise<unknown>, code: AltegioErrorCode, message?: string | null) =>
  assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof AltegioError);
    assert.equal(error.code, code);
    if (message !== undefined) assert.equal(error.customerMessage, message);
    return true;
  });

test('ключ и ссылка: только форма Altegio', () => {
  assert.equal(parseAltegioKey(` ${key} `), key);
  for (const value of ['', 'ag_bk_pub_', 'sk_live_123456', `${key} x`, `${key}\r\nX: 1`]) {
    assert.equal(parseAltegioKey(value), null, value);
  }
  for (const value of [
    'https://n123.alteg.io/',
    'n123.alteg.io',
    'https://b123.alteg.io/company/1?x=1',
  ]) {
    assert.equal(parseAltegioForm(value), 123, value);
  }
  for (const value of [
    '',
    'https://alteg.io',
    'https://n123.alteg.io.example.com',
    'https://n123.alteg.io:8443',
    'https://example.com/n123.alteg.io',
    'ftp://n123.alteg.io',
    'https://api.alteg.io',
    'https://n0.alteg.io',
    '127.0.0.1',
  ]) {
    assert.equal(parseAltegioForm(value), null, value);
  }
});

test('чтение: форма, услуги, сотрудники, дни и время', async () => {
  const { fake, client } = setup();
  assert.deepEqual(await client.form(key, formId), {
    locationId,
    chain: false,
    phoneConfirmation: false,
  });
  fake.form = { ...fake.form, group_id: 4510, phone_confirmation: true };
  const chain = await client.form(key, formId);
  assert.deepEqual([chain.chain, chain.phoneConfirmation], [true, true]);

  fake.services.push(
    { id: 1, title: 'Выключена', active: 0 },
    { id: 2, title: ' Укладка\n<b>', price_min: 0, price_max: 0, active: 1, seance_length: 1_800 },
    { id: 'x', title: 'Без номера' },
  );
  assert.deepEqual(await client.services(access), [
    { id: haircut, title: 'Стрижка', priceMin: 5_000, priceMax: 7_000, seconds: null },
    { id: 2, title: 'Укладка <b>', priceMin: 0, priceMax: 0, seconds: 1_800 },
  ]);
  assert.deepEqual(
    (await client.staff(access, [haircut])).map(({ id, name, bookable }) => [id, name, bookable]),
    [
      [mia, 'Мия', true],
      [leo, 'Лео', true],
    ],
  );
  const range = { serviceIds: [haircut], staffId: 0, from: '2027-01-16', to: '2027-01-17' };
  // Лишний день в ответе не проходит.
  assert.deepEqual(await client.days(access, range), ['2027-01-16']);
  assert.deepEqual(
    await client.times(access, { serviceIds: [haircut], staffId: mia, day: '2027-01-16' }),
    [
      { datetime: '2027-01-16T11:00:00+05:00', seconds: 3_600 },
      { datetime: '2027-01-16T14:00:00+05:00', seconds: 3_600 },
    ],
  );
  assert.ok(fake.requests.at(-1)!.path.includes('service_ids%5B%5D=3412'));
  assert.ok(fake.requests.every((request) => request.key === key));
});

test('запись: проверка, создание, просмотр, перенос, отмена', async () => {
  const { fake, client } = setup();
  await client.check(access, visit);
  assert.equal(fake.records.size, 0, 'проверка ничего не создаёт');

  const record = await client.create(access, anna);
  const sent = fake.requests.at(-1)!.body;
  assert.equal(sent.bookform_id, formId);
  assert.equal(sent.email, '');
  // Местное время филиала, без смещения.
  assert.deepEqual(sent.appointments, [
    { id: 1, services: [haircut], staff_id: 0, datetime: '2027-01-16T11:00:00' },
  ]);
  const seen = await client.record(access, record);
  assert.deepEqual(
    [seen.datetime, seen.seconds, seen.staffId, seen.staffName, seen.canMove, seen.canCancel],
    ['2027-01-16T11:00:00+05:00', 3_600, mia, 'Мия', true, true],
  );

  // Второй клиент достаётся второму сотруднику, третьему места нет.
  await client.create(access, anna);
  await fails(client.check(access, visit), 'taken');
  await fails(client.create(access, anna), 'taken');
  await fails(client.move(access, record, '2027-01-16T12:00:00+05:00'), 'taken');

  await client.move(access, record, '2027-01-16T14:00:00+05:00');
  await client.move(access, record, '2027-01-16T14:00:00+05:00');
  assert.equal((await client.record(access, record)).datetime, '2027-01-16T14:00:00+05:00');
  await fails(client.cancel(access, { ...record, code: 'чужой' }), 'forbidden');
  await client.cancel(access, record);
  await fails(client.cancel(access, record), 'not_found');
  await fails(client.record(access, record), 'not_found');
  await assert.rejects(client.create(access, { ...anna, visit: { ...visit, datetime: 'завтра' } }));
  assert.equal(fake.records.size, 1);
});

test('обрыв при записи: исход неясен и запрос не повторяется', async () => {
  const { fake, client } = setup();
  fake.loseAnswer = true;
  await fails(client.create(access, anna), 'unclear');
  assert.equal(fake.records.size, 1, 'запись создалась, а мы об этом не знаем');
  assert.equal(fake.requests.length, 1);

  const answers = [
    { status: 500, body: {} },
    { status: 302, headers: { Location: 'https://example.com/' } },
    { status: 200, body: { success: true, data: [{ record_id: 1, record_hash: 'x' }] } },
    { status: 201, body: { success: true, data: [] } },
    { status: 201, body: { success: true, data: [{ record_id: 1, record_hash: 'a/../b' }] } },
  ];
  for (const next of answers) {
    fake.next = next;
    await fails(client.create(access, anna), 'unclear');
  }
  assert.equal(fake.requests.length, 1 + answers.length);
  // Чтение того же не пугает: ничего не менялось.
  fake.next = 'lost';
  await fails(client.services(access), 'unavailable');
  fake.next = { status: 302, headers: { Location: 'https://example.com/' } };
  await fails(client.services(access), 'bad_response');
});

test('отказы: коды Altegio, текст — только предназначенный клиенту', async () => {
  const { fake, client } = setup();
  const refuse = (status: number, meta: Record<string, unknown>) => {
    fake.next = { status, body: { success: false, data: null, meta } };
    return client.create(access, anna);
  };
  await fails(refuse(422, { message: 'x', error_code: 433 }), 'taken', null);
  await fails(refuse(409, { message: 'x' }), 'taken');
  await fails(refuse(422, { errors: { code: 436 } }), 'no_staff');
  await fails(refuse(422, { code: '431' }), 'bad_phone');
  await fails(refuse(403, { message: 'x' }), 'code_required');
  // Чёрный список: ни причины, ни текста.
  await fails(refuse(403, { message: 'Клиент в чёрном списке', error_code: 434 }), 'refused', null);
  await fails(refuse(400, { message: 'Нужна почта' }), 'rejected', null);
  await fails(
    refuse(422, {
      message: 'Позвоните нам: <a href="https://example.com">+7&nbsp;701</a>',
      error_code: 'online_booking_refused',
    }),
    'refused',
    'Позвоните нам: +7 701',
  );
  fake.key = null;
  await fails(client.create(access, anna), 'unauthorized');
  assert.equal(fake.records.size, 0);
});

test('очередь: 4 в секунду и 180 в минуту на всех; долго ждать — запрос не уходит', async () => {
  let now = 0;
  const waits: number[] = [];
  const queue = createRequestQueue({
    now: () => now,
    sleep: async (ms) => void waits.push(ms),
  });
  const enter = async (count: number) => {
    const results = [];
    for (let i = 0; i < count; i += 1) results.push(await queue.enter());
    return results.filter(Boolean).length;
  };
  assert.equal(await enter(4), 4);
  assert.deepEqual(waits, []);
  // Шестая секунда ожидания — уже отказ: 4 сразу и по 4 на каждую из пяти секунд.
  assert.equal(await enter(100), 20);
  assert.deepEqual([waits[0], waits.at(-1)], [1_000, 5_000]);

  // Минутный предел: в любую минуту начинается не больше 180 запросов, в любую секунду — 4.
  const starts: number[] = [];
  for (now = 100_000; now < 300_000; now += 1_000) {
    for (let i = 0; i < 6; i += 1) {
      waits.length = 0;
      if (await queue.enter()) starts.push(now + (waits[0] ?? 0));
    }
  }
  const most = (ms: number) =>
    Math.max(...starts.map((from) => starts.filter((at) => at >= from && at < from + ms).length));
  assert.deepEqual([most(1_000), most(60_000)], [4, 180]);

  // Altegio просит подождать — ждут все, но не дольше минуты.
  now = 600_000;
  queue.pause(3_000);
  waits.length = 0;
  assert.equal(await queue.enter(), true);
  assert.deepEqual(waits, [3_000]);
  now = 700_000;
  queue.pause(86_400_000);
  assert.equal(await queue.enter(), false);
  now += MAX_PAUSE_MS;
  assert.equal(await queue.enter(), true);
});

test('429 останавливает общую очередь; полная очередь — `busy`, запрос не ушёл', async () => {
  const fake = createFakeAltegio();
  const queue = createRequestQueue({ sleep: async () => {} });
  const client = createAltegioClient({ queue, fetchImpl: fake.fetchImpl });
  fake.next = { status: 429, body: {}, headers: { 'Retry-After': '30' } };
  await fails(client.services(access), 'busy');
  await fails(client.create(access, anna), 'busy');
  assert.equal(fake.requests.length, 1);
});
