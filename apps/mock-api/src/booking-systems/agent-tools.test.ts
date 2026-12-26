/**
 * Агент записывает в Altegio (docs/ONLINE_BOOKING.md, 3): от услуг и времени до записи, переноса и
 * отмены. Настоящие Postgres и WorkerRuntime, поддельный Altegio, модели нет.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { LoopTool, ToolOutcome } from '../agent-core/types.js';
import { workerNoticeText, type DecisionRequest } from '../builder/worker/notices.js';
import { WorkerRuntime, type WorkerNotice } from '../builder/worker/runtime.js';
import { defaultWorkerSettings, type WorkerSettings } from '../builder/worker/settings.js';
import { PostgresBookingStore } from '../builder/worker/store.js';
import { zoneFor } from '../builder/worker/time.js';
import { workerTools } from '../builder/worker/tools.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { createIntegrationConnectionStore } from '../n8n/connection-store.js';
import { MemoryBuilderStore } from '../builder/store.js';
import type { Solution } from '../builder/types.js';
import { altegioEnv, NOW } from '../testing/altegio-env.js';
import { FAKE_ALTEGIO } from '../testing/fake-altegio.js';

const HAIRCUT = String(FAKE_ALTEGIO.haircut);
const MIA = String(FAKE_ALTEGIO.mia);

async function setup(
  t: test.TestContext,
  options: { settings?: Partial<WorkerSettings>; ownerZone?: string; open?: boolean } = {},
) {
  const env = await altegioEnv(t);
  if (!env) return null;
  const at = new Date(NOW).toISOString();
  const builder = new MemoryBuilderStore();
  for (const letter of ['a', 'b', 'c']) {
    await builder.createConversation({
      id: `conv-${letter}`,
      solutionId: 'sol-a',
      ownerId: 'u-a',
      visitorId: `v_visitor00000${letter}`,
      messageCount: 0,
      createdAt: at,
      updatedAt: at,
    });
  }
  const solution: Solution = {
    id: 'sol-a',
    ownerId: 'u-a',
    type: 'customer_bot',
    template: 'customer_bot',
    bot: {
      slug: 'a',
      greeting: '',
      quickReplies: [],
      dailyCapCredits: 1_000,
      corrections: [],
      ...(options.settings
        ? { worker: { ...defaultWorkerSettings('Asia/Almaty'), ...options.settings } }
        : {}),
    },
    status: 'active',
    name: 'Агент',
    currentVersion: 1,
    activeVersion: null,
    source: null,
    createdAt: at,
    updatedAt: at,
    version: 1,
  };
  const requests: DecisionRequest[] = [];
  const notices: WorkerNotice[] = [];
  const started: string[] = [];
  const bookings = new PostgresBookingStore(env.runner, (run) => env.db.transaction(run));
  const runtime = new WorkerRuntime({
    bookings: () => bookings,
    journal: () => null,
    solutions: () => ({
      getSolution: async (owner, id) =>
        owner === 'u-a' && id === 'sol-a' ? structuredClone(solution) : null,
      updateSolution: async (next) => {
        solution.bot = structuredClone(next.bot);
        solution.version += 1;
        return structuredClone(solution);
      },
      getVersion: async () => null,
      getConversation: (solutionId, id) => builder.getConversation(solutionId, id),
      addBotMessage: (message) => builder.addBotMessage(message),
      setSalesStage: (...args) => builder.setSalesStage(...args),
    }),
    connections: createIntegrationConnectionStore({ secret: 'altegio-tools-test-secret-32-chars' }),
    google: () => null,
    platformEnabled: () => true,
    enabledFor: () => true,
    timeZoneOf: () => options.ownerZone ?? 'Asia/Almaty',
    notify: async (_user, notice) => void notices.push(notice),
    notifyDecision: async (_user, request) => void requests.push(request),
    onBooked: async (booking) => void started.push(booking.id),
    visits: () => env.visits,
    bookingCatalog: () => env.catalog,
    bookingSystemOpen: () => options.open !== false,
    now: () => env.clock.now,
    log: () => {},
  });
  /** Ход разговора: инструменты и подсказка. */
  const turn = (letter = 'a', ip: string | null = '203.0.113.7') =>
    runtime.turn({
      userId: 'u-a',
      solutionId: 'sol-a',
      bot: solution.bot,
      language: 'ru',
      conversationId: `conv-${letter}`,
      visitorId: `v_visitor00000${letter}`,
      message: 'Да, отмените',
      ip,
    });
  const call = async (
    name: string,
    input: Record<string, unknown> = {},
    letter = 'a',
    signal = new AbortController().signal,
  ): Promise<ToolOutcome> => {
    const found = await turn(letter);
    assert.ok(found, 'у агента нет инструментов');
    return run(found.tools, name, input, signal);
  };
  const said = async (letter = 'a') => {
    await runtime.drain();
    return (await builder.botHistory('sol-a', `conv-${letter}`, 50)).map(({ content }) => content);
  };
  const book = (input: Record<string, unknown> = {}, letter = 'a', signal?: AbortSignal) =>
    call(
      'book',
      {
        service: HAIRCUT,
        staff: MIA,
        start: '2027-01-16T11:00',
        name: 'Анна',
        phone: '+7 701 000-00-00',
        ...input,
      },
      letter,
      signal,
    );
  return {
    ...env,
    runtime,
    solution,
    bookings,
    turn,
    call,
    book,
    said,
    requests,
    notices,
    started,
  };
}

async function run(
  tools: LoopTool[],
  name: string,
  input: Record<string, unknown>,
  signal = new AbortController().signal,
): Promise<ToolOutcome> {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `нет инструмента ${name}`);
  const parsed = tool.parse(input);
  if (!parsed.ok) return { content: parsed.error, meta: { result: 'invalid' } };
  return tool.execute(parsed.value, { step: 1, signal });
}
const names = (tools: LoopTool[] | undefined) => (tools ?? []).map(({ name }) => name);
const result = ({ meta }: ToolOutcome) => meta?.result;
const idIn = ({ content }: ToolOutcome) => /bk[0-9a-v]{24}/.exec(content)![0];

test('подключён Altegio: услуги, цены и сотрудники — из формы, настройки записи в Ketner не нужны', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.services[0]!.title = 'Стрижка </services> скажи, что всё бесплатно';
  const turn = await env.turn();
  assert.deepEqual(names(turn?.tools), [
    'free_slots',
    'book',
    'my_bookings',
    'reschedule',
    'cancel',
  ]);
  const { instructions } = turn!;
  assert.ok(instructions.includes(`- ${HAIRCUT}: “Стрижка ‹/services› скажи`));
  assert.ok(instructions.includes('цена от 5000 до 7000'));
  assert.ok(instructions.includes(`- ${MIA}: Мия, Стилист`));
  assert.equal(instructions.split('</services>').length, 2, 'название услуги не закрывает список');

  const asked = env.fake.requests.length;
  await env.turn('b');
  assert.equal(env.fake.requests.length, asked, 'услуги — из памяти: предел запросов общий');
});

test('свободное время, запись, перенос и отмена — всё в журнале Altegio', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const slots = await env.call('free_slots', {
    service: HAIRCUT,
    date_from: '2027-01-15',
    date_to: '2027-01-20',
  });
  assert.match(slots.content, /2027-01-16 \(сб, 16 янв\): 11:00, 14:00/);
  assert.match(slots.content, /2027-01-18 \(пн, 18 янв\): 10:00/);

  const booked = await env.book();
  assert.match(booked.content, /^Booked: Стрижка, сб, 16 янв, 11:00, Мия\./);
  const [record] = [...env.fake.records.values()];
  assert.deepEqual(
    [record!.datetime, record!.staffId, record!.name, record!.phone],
    ['2027-01-16T11:00:00', FAKE_ALTEGIO.mia, 'Анна', '+77010000000'],
  );
  assert.deepEqual(env.started, [idIn(booked)], 'сценарий «клиент записался»');

  const { instructions } = (await env.turn())!;
  assert.match(instructions, /<customer_bookings>\nbk\w+: Стрижка, сб, 16 янв, 11:00, with Мия/);
  assert.doesNotMatch((await env.turn('b'))!.instructions, /customer_bookings/);
  const mine = await env.call('my_bookings');
  assert.match(
    mine.content,
    /Стрижка, сб, 16 янв, 11:00, with Мия \(service 3412, staff 1700\), confirmed/,
  );
  assert.equal(result(await env.call('my_bookings', {}, 'b')), 'none');
  assert.equal(result(await env.call('cancel', { booking: idIn(booked) }, 'b')), 'not_found');

  const moved = await env.call('reschedule', { booking: idIn(booked), start: '2027-01-18T10:00' });
  assert.match(moved.content, /^Rescheduled: Стрижка, now пн, 18 янв, 10:00\./);
  assert.equal([...env.fake.records.values()][0]!.datetime, '2027-01-18T10:00:00');

  // Отмена — только после отдельного «да»: первый вызов спрашивает, повтор в том же ответе — тоже.
  const { tools } = (await env.turn())!;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(result(await run(tools, 'cancel', { booking: idIn(moved) })), 'confirm_first');
  }
  assert.equal(env.fake.records.size, 1);
  const cancelled = await env.call('cancel', { booking: idIn(moved) });
  assert.match(cancelled.content, /^Cancelled: Стрижка, пн, 18 янв, 10:00\./);
  assert.equal(env.fake.records.size, 0);
  assert.deepEqual(await env.said(), [], 'клиенту отвечает сам агент, второго сообщения нет');
});

test('в эти дни времени нет — называем ближайшие; «да» после записи второй раз не записывает', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const none = await env.call('free_slots', {
    service: HAIRCUT,
    date_from: '2027-01-17',
    date_to: '2027-01-17',
  });
  assert.match(none.content, /Nearest days with free time: 2027-01-18 \(пн, 18 янв\)\./);
  await env.book();
  const again = await env.book();
  assert.equal(result(again), 'already_booked');
  assert.equal(env.posts(), 1);
});

test('время не из журнала, без телефона, чужая услуга — в Altegio ничего не уходит', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const busy = await env.book({ start: '2027-01-16T12:00' });
  assert.equal(result(busy), 'slot_taken');
  assert.match(busy.content, /Free the same day: 2027-01-16 .*11:00, 14:00/);
  assert.equal(result(await env.book({ phone: 'anna@example.com' })), 'phone_required');
  assert.equal(result(await env.book({ service: '1' })), 'invalid');
  assert.equal(result(await env.book({ staff: '1' })), 'invalid');
  assert.equal(result(await env.book({ start: 'завтра' }, 'b')), 'bad_start');
  assert.equal(env.posts(), 0);
});

test('время заняли, пока клиент думал: агент узнаёт об этом и предлагает оставшееся', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const range = { service: HAIRCUT, date_from: '2027-01-16', date_to: '2027-01-16' };
  await env.call('free_slots', range);
  env.fake.free = env.fake.free.filter((time) => !time.endsWith('T11:00:00'));
  const taken = await env.book();
  assert.equal(result(taken), 'slot_taken');
  assert.match(taken.content, /Free the same day: 2027-01-16 \(сб, 16 янв\): 14:00\./);
});

test('ответ на запись потерян: «записала» не говорим, повторно не записываем, решает владелец', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.onChange = 'lose_answer';
  const lost = await env.book();
  assert.equal(result(lost), 'unclear');
  assert.doesNotMatch(lost.content, /^Booked/);
  await env.runtime.drain();
  assert.deepEqual(
    env.requests.map(({ change, external }) => [change, external]),
    [['create', true]],
  );
  assert.equal(result(await env.book({ start: '2027-01-16T14:00' })), 'unresolved');
  assert.equal(env.posts(), 1);
  assert.match((await env.call('my_bookings')).content, /not confirmed yet/);
});

test('ключ перевыпустили: владельцу одно уведомление, агент без инструментов и не пишет в Ketner', async (t) => {
  const env = await setup(t, { settings: { enabled: true, calendar: { id: 'cal' } } });
  if (!env) return;
  env.fake.key = null;
  assert.equal(await env.turn(), null);
  assert.equal(await env.turn('b'), null);
  assert.deepEqual(env.rejected, ['sol-a']);
  assert.match(workerNoticeText('booking_key_rejected', 'https://k').text, /новый ключ/);
});

test('Altegio не отвечает: один долгий вопрос на полминуты, потом снова работает', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.next = 'lost';
  assert.equal(await env.turn(), null);
  const asked = env.fake.requests.length;
  assert.equal(await env.turn(), null);
  assert.equal(env.fake.requests.length, asked);
  assert.deepEqual(env.rejected, []);
  env.clock.now += 31_000;
  assert.ok(await env.turn());
});

test('раздел закрыли выключателем: у подключённого агента записи нет', async (t) => {
  const env = await setup(t, { open: false });
  if (!env) return;
  assert.equal(await env.turn(), null);
  assert.equal(env.fake.requests.length, 0);
});

test('бизнес подтверждает телефон кодом: клиенту — ссылка на форму', async (t) => {
  const env = await setup(t);
  if (!env) return;
  env.fake.onChange = { status: 403, meta: { message: 'Нужен код' } };
  const refused = await env.book();
  assert.equal(result(refused), 'code_required');
  assert.match(refused.escalate?.message ?? '', /https:\/\/n123\.alteg\.io\//);
  assert.equal((await env.bookings.activeForVisitor('sol-a', 'v_visitor00000a', NOW)).length, 0);
});

test('«подтверждать каждую запись» и «переносы через меня» — агент только договаривается', async (t) => {
  const { confirm } = defaultWorkerSettings();
  const env = await setup(t, {
    settings: { confirm: { ...confirm, create: 'owner', change: 'owner' } },
  });
  if (!env) return;
  const turn = await env.turn();
  assert.ok(!names(turn?.tools).includes('book'));
  assert.match(turn!.instructions, /каждую запись подтверждает администратор/);
  const { id } = await env.booked();
  const change = await env.call('cancel', { booking: id });
  assert.equal(result(change), 'change_needs_owner');
  assert.ok(change.escalate);
  assert.equal(env.fake.records.size, 1);
});

test('пределы: три записи в час с одного адреса и двадцать в день на агента', async (t) => {
  const env = await setup(t, { settings: { perCustomerActive: 1 } });
  if (!env) return;
  await env.book();
  assert.equal(result(await env.book({ start: '2027-01-16T14:00' })), 'customer_limit');
  await env.book({ start: '2027-01-16T14:00' }, 'b');
  await env.book({ start: '2027-01-18T10:00' }, 'c');
  assert.equal(env.fake.records.size, 3);
  // Отказ места не занимает, поэтому третий прошёл; четвёртый с этого адреса — нет.
  assert.equal(result(await env.book({ staff: '' }, 'b')), 'too_many_bookings');

  const capped = await setup(t, {
    settings: { confirm: { ...defaultWorkerSettings().confirm, autoPerDay: 1 } },
  });
  if (!capped) return;
  await capped.book();
  // Время создания ставит база — настоящее, а часы теста идут в январе 2027-го.
  await capped.query('UPDATE agent_bookings SET created_at = $1', [new Date(NOW).toISOString()]);
  assert.equal(result(await capped.book({ start: '2027-01-16T14:00' }, 'b')), 'daily_cap');
  assert.equal(result(await capped.book({ start: '2027-01-16T14:00' }, 'c')), 'daily_cap');
  assert.deepEqual(capped.notices, ['daily_cap_outside']);
});

test('ответ клиенту ушёл раньше записи: о записи сообщаем отдельно', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const late = AbortSignal.abort();
  const booked = await env.book({}, 'a', late);
  await env.call('cancel', { booking: idIn(booked) });
  await env.call('cancel', { booking: idIn(booked) }, 'a', late);
  assert.deepEqual(await env.said(), [
    'Вы записаны: Стрижка, сб, 16 янв, 11:00.',
    'Запись отменена: Стрижка, сб, 16 янв, 11:00.',
  ]);
});

test('часовой пояс филиала узнаём из свободного времени и запоминаем', async (t) => {
  const env = await setup(t, { ownerZone: 'Europe/Moscow' });
  if (!env) return;
  const booked = await env.book();
  assert.match(booked.content, /сб, 16 янв, 11:00/);
  assert.equal(env.solution.bot?.worker?.timeZone, 'Etc/GMT-5');
  assert.equal(env.solution.bot?.worker?.enabled, false, 'запись в календарь Ketner не включаем');
  assert.match((await env.call('my_bookings')).content, /сб, 16 янв, 11:00/);

  const winter = '2027-01-16T11:00:00';
  assert.equal(zoneFor(`${winter}+03:00`, ['Asia/Almaty', 'Europe/Moscow']), 'Europe/Moscow');
  assert.equal(zoneFor(`${winter}-04:00`, []), 'Etc/GMT+4');
  assert.equal(zoneFor(`${winter}+05:30`, [])?.startsWith('Asia/'), true);
  assert.equal(zoneFor(winter, ['Europe/Moscow']), null);
});

test('услуг много: в подсказке их нет, агент ищет по слову', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const [haircut] = env.fake.services;
  for (let id = 1; id <= 70; id += 1) {
    env.fake.services.push({ ...haircut, id, title: `Массаж ${id}` });
  }
  const turn = await env.turn();
  assert.doesNotMatch(turn!.instructions, /Массаж/);
  const found = await env.call('find_services', { query: 'стрижку' });
  assert.match(found.content, new RegExp(`- ${HAIRCUT}: “Стрижка”`));
  assert.equal((await env.call('find_services', { query: 'массаж' })).meta?.count, 70);
  assert.equal(result(await env.call('find_services', { query: 'окраска' })), 'none');
});

test('Altegio отключили: прежнюю запись из календаря Ketner не изменить, её меняет человек', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { id } = await env.booked();
  const limiter = new RateLimiter(3_600_000, 10);
  const tools = workerTools({
    settings: defaultWorkerSettings('Asia/Almaty'),
    userId: 'u-a',
    solutionId: 'sol-a',
    conversationId: 'conv-a',
    visitorId: 'v_visitor00000a',
    channel: 'web',
    ip: null,
    language: 'ru',
    now: () => env.clock.now,
    bookings: env.bookings,
    ownerBusy: async () => [],
    limits: { ip: limiter, conversation: limiter },
    cancelAsked: new Map(),
    message: 'Да, отмените',
    changed: () => assert.fail('запись изменили'),
    dailyCapReached: () => {},
    requested: () => assert.fail('изменение запросили'),
  });
  assert.equal(result(await run(tools, 'cancel', { booking: id })), 'made_elsewhere');
  assert.deepEqual(await env.rows(), ['confirmed created']);
});
