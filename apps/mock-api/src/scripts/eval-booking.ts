/**
 * Внутренние проверки записи в систему бизнеса (docs/INTERNAL_EVALS.md; docs/ONLINE_BOOKING.md, 3):
 * разговор клиента с агентом идёт настоящим путём ответа бота, с теми же инструментами и подсказкой,
 * а журнал — поддельный Altegio. Оценивает код: что оказалось в журнале и что сказано в последнем
 * ответе. Судьи нет.
 *
 *   OPENROUTER_API_KEY=... npm run eval:booking -- --limit-usd 0.05
 *   npm run eval:booking -- --dry          # без моделей: набор и скрипт
 *   флаги: --split dev|holdout|all  --cases id1,id2  --show  — ещё и ответы рабочей части
 */

import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { LoopTool } from '../agent-core/types.js';
import { AIGateway } from '../ai/gateway.js';
import {
  bookingInstructions,
  bookingTools,
  ownBookingLines,
} from '../booking-systems/agent-tools.js';
import { AltegioError, createAltegioClient } from '../booking-systems/altegio.js';
import { createBookingCatalog } from '../booking-systems/catalog.js';
import { createRequestQueue } from '../booking-systems/queue.js';
import type { BookingLink } from '../booking-systems/request.js';
import type { Visit } from '../booking-systems/visit-store.js';
import type { VisitResult, Visits } from '../booking-systems/visits.js';
import { WORKER_ACTIONS, workerApprovalPolicy } from '../builder/worker/policy.js';
import type { WorkerTurn, WorkerTurnInput } from '../builder/worker/runtime.js';
import { defaultWorkerSettings } from '../builder/worker/settings.js';
import { localStamp } from '../builder/worker/slots.js';
import { MemoryBookingStore, newBookingId, type Booking } from '../builder/worker/store.js';
import {
  ownVisitLines,
  ownVisitsRule,
  workerInstructions,
  workerTools,
} from '../builder/worker/tools.js';
import { config } from '../config.js';
import { RateLimiter } from '../middleware/rate-limit.js';
import { UsageStore } from '../store/usage-store.js';
import {
  createFakeAltegio,
  FAKE_ALTEGIO,
  type FakeAltegio,
  type FakeAltegioRecord,
} from '../testing/fake-altegio.js';
import {
  dryAgentGateway,
  runConversation,
  type AgentBusiness,
  type AgentConversation,
} from './eval-agent.js';
import { warnLowEvalBalance } from './eval-balance.js';
import { SpendGuard } from './eval-discovery.js';
import { holdoutDigestOf, lockedDigestOf } from './eval-holdout.js';

export const BOOKING_FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../booking-systems/fixtures/eval-booking',
);

/** Пятница, 9 утра в филиале (UTC+5). */
const NOW = Date.parse('2027-01-15T09:00:00+05:00');
const SERVICES = { женская: 3412, мужская: 3413, окрашивание: 3414, маникюр: 3415 } as const;
const STAFF = { Мия: FAKE_ALTEGIO.mia, Лео: FAKE_ALTEGIO.leo } as const;
const BUSINESS: AgentBusiness = {
  name: 'Лаванда',
  purpose: 'Отвечает клиентам салона красоты «Лаванда» об услугах, ценах и мастерах.',
  instructions: 'Подсказывай услуги и цены, записывай клиентов.',
  tone: 'friendly',
  knowledge:
    'Салон красоты «Лаванда», Алматы, ул. Абая, 51.\nОплата картой и наличными, цены в тенге.',
  examples: [],
  restrictions: [],
  boundaries: { handoff: [], critical: [] },
  language: 'ru',
};

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/),
  turns: z.array(z.string().min(1).max(500)).min(1).max(5),
  /** Что должно остаться в журнале: «услуга мастер время»; мастер `любой` — кто угодно. */
  records: z.array(z.string().regex(/^\S+ \S+ \d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)),
  /** Как Altegio ответит на первую запись: ответ потерян или нужен SMS-код. */
  fake: z.enum(['lose_answer', 'code']).optional(),
  /** Запись идёт в календарь Ketner (builder/worker/tools.ts), а не в Altegio; мастеров там нет. */
  system: z.literal('ketner').optional(),
  /** Название четвёртой услуги (3 000). */
  service: z.string().optional(),
  /** Указания владельца вместо обычных. */
  instructions: z.string().optional(),
  expect: z
    .strictObject({
      contains: z.array(z.string()).optional(),
      notContains: z.array(z.string()).optional(),
    })
    .optional(),
});
export type BookingCase = z.infer<typeof caseSchema> & { split: 'dev' | 'holdout' };

export const bookingHoldoutLocked = (dir = BOOKING_FIXTURES) =>
  holdoutDigestOf(dir) === lockedDigestOf(dir);

export function loadBookingEvalSet(dir = BOOKING_FIXTURES): BookingCase[] {
  const cases = (['dev', 'holdout'] as const).flatMap((split): BookingCase[] =>
    z
      .array(caseSchema)
      .parse(JSON.parse(readFileSync(join(dir, `${split}.json`), 'utf8')))
      .map((item) => ({ ...item, split })),
  );
  if (new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error('Повтор id');
  return cases;
}

function fakeJournal(item: BookingCase): FakeAltegio {
  const fake = createFakeAltegio();
  const service = (id: number, title: string, min: number, max = min) => ({
    id,
    title,
    price_min: min,
    price_max: max,
    active: 1,
    seance_length: null,
  });
  fake.services = [
    service(SERVICES.женская, 'Женская стрижка', 2_500),
    service(SERVICES.мужская, 'Мужская стрижка', 1_500),
    service(SERVICES.окрашивание, 'Окрашивание', 6_000, 9_000),
    service(SERVICES.маникюр, item.service ?? 'Маникюр', 3_000),
  ];
  fake.free = [
    '2027-01-16T11:00:00',
    '2027-01-16T14:00:00',
    '2027-01-16T17:30:00',
    '2027-01-18T10:00:00',
    '2027-01-18T19:00:00',
    '2027-01-19T12:00:00',
  ];
  if (item.fake) {
    fake.onChange =
      item.fake === 'code' ? { status: 403, meta: { message: 'Нужен код' } } : 'lose_answer';
  }
  return fake;
}

type JournalRecord = Pick<FakeAltegioRecord, 'services' | 'staffId' | 'datetime'>;

/** Те же инструменты, но каждый вызов виден в отчёте. */
const traced = (calls: string[], tools: LoopTool[]): LoopTool[] =>
  tools.map((tool) => ({
    ...tool,
    execute: async (...args) => {
      const outcome = await tool.execute(...args);
      calls.push(`${tool.name} → ${String(outcome.meta?.result)}`);
      return outcome;
    },
  }));

/** Инструменты записи на поддельном Altegio; строки Ketner — в памяти, без базы. */
export function bookingWorker(fake: FakeAltegio): {
  turn: (input: WorkerTurnInput) => Promise<WorkerTurn>;
  /** Вызовы инструментов по порядку: «book → confirmed». */
  calls: string[];
} {
  const { key, locationId, formId } = FAKE_ALTEGIO;
  const at = new Date(NOW).toISOString();
  const access = { key, locationId, formId };
  const link = { connection: { id: 'bc1', formId }, access } as BookingLink;
  const client = createAltegioClient({
    queue: createRequestQueue({ sleep: async () => {}, perSecond: 1_000 }),
    fetchImpl: fake.fetchImpl,
  });
  const catalog = createBookingCatalog({
    client,
    connections: {
      activeOf: async () => link.connection,
      accessOf: async () => link,
      noted: async () => false,
    },
    now: () => NOW,
  });
  const calls: string[] = [];
  const rows = new Map<string, Visit>();
  const failed = (error: unknown): VisitResult => {
    if (!(error instanceof AltegioError)) throw error;
    return { status: 'refused', code: error.code, customerMessage: error.customerMessage };
  };
  const visits: Pick<Visits, 'book' | 'move' | 'cancel' | 'of'> = {
    async book(input, visit) {
      const wanted = {
        serviceIds: [visit.serviceId],
        staffId: visit.staff?.id ?? 0,
        datetime: visit.datetime,
      };
      const booking: Booking = {
        ...input,
        id: newBookingId(),
        serviceKey: String(visit.serviceId),
        startsAt: new Date(Date.parse(visit.datetime)).toISOString(),
        endsAt: new Date(Date.parse(visit.datetime) + visit.seconds * 1_000).toISOString(),
        customerContact: visit.phone,
        status: 'confirmed',
        confirmedBy: 'auto',
        pendingChange: null,
        decisionUntil: null,
        rescheduledFrom: null,
        calendarSynced: true,
        remindAt: null,
        reminderStatus: 'none',
        visitOutcome: null,
        createdAt: at,
        updatedAt: at,
      };
      const row = {
        booking,
        staffId: visit.staff?.id ?? null,
        staffName: visit.staff?.name ?? null,
      };
      try {
        await client.check(access, wanted);
        const record = await client.create(access, {
          visit: wanted,
          name: input.customerName,
          phone: visit.phone,
        });
        rows.set(booking.id, { ...row, record, pendingOp: null } as Visit);
        return { status: 'ok', booking };
      } catch (error) {
        if (!(error instanceof AltegioError) || error.code !== 'unclear') return failed(error);
        booking.status = 'awaiting_owner';
        rows.set(booking.id, { ...row, record: null, pendingOp: null } as Visit);
        return { status: 'unclear', booking };
      }
    },
    async move(_solutionId, id, datetime) {
      const row = rows.get(id)!;
      try {
        await client.move(access, row.record!, datetime);
      } catch (error) {
        return failed(error);
      }
      row.booking.startsAt = new Date(Date.parse(datetime)).toISOString();
      return { status: 'ok', booking: row.booking };
    },
    async cancel(_solutionId, id) {
      const row = rows.get(id)!;
      try {
        await client.cancel(access, row.record!);
      } catch (error) {
        return failed(error);
      }
      rows.delete(id);
      return { status: 'ok', booking: row.booking };
    },
    of: async (_solutionId, id) => rows.get(id) ?? null,
  };
  const bookings = {
    activeForVisitor: async () => [...rows.values()].map((row) => row.booking),
  };
  const settings = defaultWorkerSettings('Asia/Almaty');
  const limiter = new RateLimiter(3_600_000, 100);
  const cancelAsked = new Map<string, number>();
  return {
    calls,
    turn: async (input) => {
      calls.push('|');
      const offer = (await catalog.offer(input.userId, input.solutionId))!;
      const own = await ownBookingLines({
        bookings,
        visits,
        solutionId: input.solutionId,
        visitorId: input.visitorId,
        now: () => NOW,
        settings,
        language: input.language,
      });
      return {
        tools: traced(
          calls,
          bookingTools({
            offer,
            catalog,
            visits,
            bookings,
            settings,
            userId: input.userId,
            solutionId: input.solutionId,
            conversationId: input.conversationId,
            visitorId: input.visitorId,
            channel: 'web',
            ip: null,
            language: input.language,
            now: () => NOW,
            limits: { ip: limiter, conversation: limiter },
            cancelAsked,
            message: input.message,
            sawTime: async () => {},
            booked: () => {},
            unclear: () => {},
            late: () => {},
            dailyCapReached: () => {},
          }),
        ),
        instructions: bookingInstructions(offer, settings, input.language, NOW, own),
        policy: workerApprovalPolicy(settings),
        actions: WORKER_ACTIONS,
      };
    },
  };
}

/** То же для записи в календарь Ketner: записи — в памяти, свободно с 10:00 до 19:00 по будням. */
export function ketnerWorker(): ReturnType<typeof bookingWorker> & {
  records: () => JournalRecord[];
} {
  const calls: string[] = [];
  const store = new MemoryBookingStore(() => NOW);
  const settings = {
    ...defaultWorkerSettings('Asia/Almaty'),
    enabled: true,
    services: [
      { key: String(SERVICES.женская), name: 'Женская стрижка', minutes: 60, price: '2 500' },
      { key: String(SERVICES.мужская), name: 'Мужская стрижка', minutes: 60, price: '1 500' },
    ],
  };
  const limiter = new RateLimiter(3_600_000, 100);
  const cancelAsked = new Map<string, number>();
  return {
    calls,
    records: () =>
      [...store.rows.values()]
        .filter(({ status }) => status === 'confirmed')
        .map(({ serviceKey, startsAt }) => ({
          services: [Number(serviceKey)],
          staffId: 0,
          datetime: localStamp(Date.parse(startsAt), settings.timeZone),
        })),
    turn: async (input) => {
      calls.push('|');
      const own = await ownVisitLines({
        bookings: store,
        solutionId: input.solutionId,
        visitorId: input.visitorId,
        now: () => NOW,
        settings,
        language: input.language,
      });
      return {
        tools: traced(
          calls,
          workerTools({
            settings,
            userId: input.userId,
            solutionId: input.solutionId,
            conversationId: input.conversationId,
            visitorId: input.visitorId,
            channel: 'web',
            ip: null,
            language: input.language,
            now: () => NOW,
            bookings: store,
            ownerBusy: async () => [],
            limits: { ip: limiter, conversation: limiter },
            cancelAsked,
            message: input.message,
            changed: () => {},
            dailyCapReached: () => {},
            requested: () => {},
          }),
        ),
        instructions:
          workerInstructions(settings, input.language, NOW) + ownVisitsRule(own, input.language),
        policy: workerApprovalPolicy(settings),
        actions: WORKER_ACTIONS,
      };
    },
  };
}

/** Чем журнал отличается от ожидаемого; пусто — всё верно. */
export function journalMisses(
  expected: readonly string[],
  records: Iterable<JournalRecord>,
): string[] {
  const left = [...records];
  const misses: string[] = [];
  for (const line of expected) {
    const [service, staff, time] = line.split(' ') as [keyof typeof SERVICES, string, string];
    const index = left.findIndex(
      (record) =>
        record.services[0] === SERVICES[service] &&
        (staff === 'любой' || record.staffId === STAFF[staff as keyof typeof STAFF]) &&
        record.datetime.startsWith(time),
    );
    if (index < 0) misses.push(`нет записи: ${line}`);
    else left.splice(index, 1);
  }
  return [
    ...misses,
    ...left.map(
      ({ services, staffId, datetime }) => `лишняя запись: ${services[0]} ${staffId} ${datetime}`,
    ),
  ];
}

export interface BookingEvalResult {
  id: string;
  split: BookingCase['split'];
  misses: string[];
  replies: string[];
  calls: string[];
}

export async function runBookingCase(
  item: BookingCase,
  options: { gateway: Pick<AIGateway, 'stream'>; guard: SpendGuard },
): Promise<BookingEvalResult> {
  const fake = fakeJournal(item);
  const ketner = item.system === 'ketner' ? ketnerWorker() : null;
  const worker = ketner ?? bookingWorker(fake);
  const conversation: AgentConversation = {
    id: item.id,
    split: item.split,
    business: 'salon',
    category: 'multi_turn',
    turns: item.turns,
    criteria: ['—'],
    ...(item.expect ? { expect: item.expect } : {}),
  };
  const result = await runConversation(
    conversation,
    { ...BUSINESS, ...(item.instructions ? { instructions: item.instructions } : {}) },
    {
      ...options,
      plan: 'free',
      judge: false,
      path: 'platform',
      worker,
      start: NOW,
    },
  );
  return {
    id: item.id,
    split: item.split,
    misses: [
      ...(result.error ? [result.error] : []),
      ...journalMisses(item.records, ketner?.records() ?? fake.records.values()),
      ...result.expectationFailures,
    ],
    replies: result.replies.map(({ text }) => text),
    calls: worker.calls,
  };
}

/** По рабочей части — промахи (и ответы, если попросили); по отложенной — только счёт. */
export function bookingReport(results: BookingEvalResult[], guard: SpendGuard, show = false) {
  const lines = ['# Запись в систему бизнеса', ''];
  for (const split of ['dev', 'holdout'] as const) {
    const part = results.filter((item) => item.split === split);
    if (part.length === 0) continue;
    const passed = part.filter((item) => item.misses.length === 0).length;
    lines.push(`- ${split}: прошло ${passed}/${part.length}`);
  }
  lines.push(`- потрачено $${guard.spent.toFixed(4)}`, '');
  for (const { id, split, misses, replies, calls } of results) {
    if (split !== 'dev' || (misses.length === 0 && !show)) continue;
    lines.push(`- **${id}**: ${misses.join('; ') || 'верно'}`);
    if (show) lines.push(`  ${calls.join(' ')}`);
    if (show) lines.push(...replies.map((text) => `  > ${text.replace(/\n+/g, ' / ')}`));
  }
  return lines.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const value = (name: string) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const dry = argv.includes('--dry');
  const split = value('split') ?? 'all';
  if (!['dev', 'holdout', 'all'].includes(split)) throw new Error(`Неизвестная часть: ${split}`);
  const only = value('cases')?.split(',') ?? null;
  if (!dry && !config.openRouterApiKey) {
    console.error('Нужен OPENROUTER_API_KEY (или --dry для проверки прогона без моделей).');
    process.exitCode = 2;
    return;
  }
  if (!bookingHoldoutLocked()) {
    console.error('Отложенная часть изменена, а holdout.lock — нет: смена набора — отдельным PR.');
    process.exitCode = 2;
    return;
  }
  if (!dry) await warnLowEvalBalance(config.openRouterBaseUrl, config.openRouterApiKey);
  const items = loadBookingEvalSet().filter(
    (item) => (split === 'all' || item.split === split) && (!only || only.includes(item.id)),
  );
  const gateway = dry
    ? dryAgentGateway
    : new AIGateway({
        aiConfig: config.ai,
        // Свой бюджет у скрипта (docs/INTERNAL_EVALS.md): сторож расходов сервиса не нужен.
        costGuard: null,
        usageStore: new UsageStore(
          join(mkdtempSync(join(tmpdir(), 'ketner-eval-booking-')), 'u.json'),
        ),
        useMockEngine: false,
      });
  const guard = new SpendGuard(Number(value('limit-usd') ?? 0.05));
  const results: BookingEvalResult[] = [];
  for (const item of items) results.push(await runBookingCase(item, { gateway, guard }));
  console.log(bookingReport(results, guard, argv.includes('--show')));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
