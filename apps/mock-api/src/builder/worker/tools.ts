/**
 * Инструменты агента-работника в разговоре (docs/AGENT_WORKER_V1.md, 5): `free_slots`, `book`,
 * `my_bookings`, `reschedule`, `cancel`. Модель только предлагает действие; каждое проверяет код:
 * сетка и рабочие часы, свободно ли время, своя ли запись, лимиты (5.2).
 *
 * Ответ модели — короткий текст на английском без лишних данных: только время, услуга и id записей
 * этого клиента. Имена и контакты других клиентов модель не видит никогда.
 *
 * Что требует решения владельца (настройка «подтверждать», дневной предел, перенос ближе срока
 * `auto_before`), в этой версии передаётся человеку (`escalate` → форма контакта). Строки
 * «ждёт владельца» с кнопками — следующий шаг (раздел 13, пункт 4).
 */

import type { LoopTool, ToolOutcome } from '../../agent-core/types.js';
import type { RateLimiter } from '../../middleware/rate-limit.js';
import type { Language } from '../../types.js';
import { normalizeContact, whatsappNumber } from './contact.js';
import { changeNeedsOwner, createNeedsOwner } from './policy.js';
import type { WorkerSettings } from './settings.js';
import {
  checkStart,
  endOf,
  formatSlot,
  freeSlots,
  localStamp,
  MAX_RANGE_DAYS,
  overlapsBusy,
  parseLocalStamp,
  type Busy,
  type StartProblem,
} from './slots.js';
import { BOOKING_ID, type Booking, type BookingChannel, type BookingStore } from './store.js';
import { businessDayStart, formatDay, wallTime } from './time.js';

const DAY = 86_400_000;

export interface WorkerToolContext {
  settings: WorkerSettings;
  userId: string;
  solutionId: string;
  conversationId: string;
  visitorId: string;
  channel: BookingChannel;
  /** IP посетителя сайта — только для лимита в памяти; нигде не сохраняется. */
  ip: string | null;
  language: Language;
  now: () => number;
  bookings: BookingStore;
  /** Занятость по событиям владельца в «Записях Ketner»; `fresh` — без кэша. Не бросает. */
  ownerBusy: (from: number, to: number, fresh: boolean) => Promise<Busy[]>;
  limits: {
    /** Созданные записи с одного IP на агента (сайт): 3 в час. */
    ip: RateLimiter;
    /** Вызовы `book` в разговоре: 3 в час. */
    conversation: RateLimiter;
  };
  /** Запись создана или изменена: копия в Google (sync.kick). */
  changed: (booking: Booking) => void;
  /** Сегодня дневной предел автозаписей исчерпан (уведомление владельцу — одно в день). */
  dailyCapReached: () => void;
}

type Outcome = ToolOutcome;

const human = (ctx: WorkerToolContext, ms: number) =>
  formatSlot(ms, ctx.settings.timeZone, ctx.language === 'en' ? 'en' : 'ru');
const slotLine = (ctx: WorkerToolContext, ms: number) =>
  `${localStamp(ms, ctx.settings.timeZone)} (${human(ctx, ms)})`;
const say = (ctx: WorkerToolContext, ru: string, en: string) => (ctx.language === 'en' ? en : ru);

/** Отказ модели: код и короткая фраза; модель переспрашивает клиента. */
const refuse = (code: string, message: string, meta: Record<string, unknown> = {}): Outcome => ({
  content: `Error ${code}: ${message}`,
  meta: { result: code, ...meta },
});

/** Нужен человек: форма контакта, разговор передаётся. */
const handoff = (code: string, reply: string): Outcome => ({
  content: `A staff member must handle this (${code}). The contact form is shown to the customer.`,
  escalate: { reason: 'customer_asks_human', message: reply },
  meta: { result: code, handoff: true },
});

const START_MESSAGES: Record<StartProblem, string> = {
  off_grid: 'the time is not one of the offered slots; call free_slots and offer its times',
  outside_hours: 'outside working hours',
  too_soon: `too soon: the earliest booking is a few hours from now`,
  too_far: 'too far ahead',
};

function serviceOf(ctx: WorkerToolContext, key: unknown) {
  if (typeof key !== 'string') return null;
  return ctx.settings.services.find((service) => service.key === key.trim()) ?? null;
}

/** Своя будущая запись клиента по id. */
async function ownBooking(ctx: WorkerToolContext, id: unknown): Promise<Booking | null> {
  if (typeof id !== 'string' || !BOOKING_ID.test(id.trim())) return null;
  const mine = await ctx.bookings.activeForVisitor(ctx.solutionId, ctx.visitorId, ctx.now());
  return mine.find((booking) => booking.id === id.trim()) ?? null;
}

/** Альтернативы в тот же день, если выбранное время заняли. */
async function alternatives(
  ctx: WorkerToolContext,
  minutes: number,
  start: number,
): Promise<string> {
  const day = formatDay(wallTime(start, ctx.settings.timeZone));
  const from = businessDayStart(start, ctx.settings.timeZone);
  const busy = [
    ...(await ctx.bookings.busyBetween(
      ctx.solutionId,
      from,
      from + DAY,
      ctx.settings.bufferMinutes,
      ctx.now(),
    )),
    ...(await ctx.ownerBusy(from, from + DAY, false)),
  ];
  const free = freeSlots({
    settings: ctx.settings,
    minutes,
    fromDay: day,
    toDay: day,
    busy,
    now: ctx.now(),
    limit: 4,
  });
  return free.ok && free.slots.length > 0
    ? ` Free the same day: ${free.slots.map((ms) => slotLine(ctx, ms)).join('; ')}.`
    : ' No other free time that day; call free_slots for other days.';
}

/** Проверки нового времени (5.2, пункты 1 и 7): сетка, часы, свежая занятость в Google. */
async function checkNewTime(
  ctx: WorkerToolContext,
  minutes: number,
  startRaw: unknown,
): Promise<{ ok: true; start: number; end: number } | { ok: false; outcome: Outcome }> {
  const start =
    typeof startRaw === 'string' ? parseLocalStamp(startRaw, ctx.settings.timeZone) : null;
  if (start === null) {
    return {
      ok: false,
      outcome: refuse(
        'bad_start',
        'start must be YYYY-MM-DDTHH:MM exactly as free_slots returned it',
      ),
    };
  }
  const problem = checkStart(ctx.settings, minutes, start, ctx.now());
  if (problem) return { ok: false, outcome: refuse(problem, START_MESSAGES[problem]) };
  const end = endOf(ctx.settings, start, minutes);
  const google = await ctx.ownerBusy(start, end + ctx.settings.bufferMinutes * 60_000, true);
  if (overlapsBusy(start, minutes, ctx.settings.bufferMinutes, google)) {
    return {
      ok: false,
      outcome: refuse(
        'slot_taken',
        `this time has just been taken.${await alternatives(ctx, minutes, start)}`,
      ),
    };
  }
  return { ok: true, start, end };
}

const stringArg = (input: unknown, key: string): unknown =>
  input && typeof input === 'object' ? (input as Record<string, unknown>)[key] : undefined;

export function workerTools(ctx: WorkerToolContext): LoopTool[] {
  const settings = ctx.settings;
  const tools: LoopTool[] = [];
  const serviceKeys = settings.services.map((service) => service.key);

  tools.push({
    name: 'free_slots',
    action: 'calendar.read_availability',
    description: `Free booking times for a service between two dates (business time zone, at most ${MAX_RANGE_DAYS} days). Offer the customer only these times.`,
    parameters: {
      type: 'object',
      properties: {
        service: { type: 'string', enum: serviceKeys },
        date_from: { type: 'string', description: 'YYYY-MM-DD' },
        date_to: { type: 'string', description: 'YYYY-MM-DD, at most 6 days after date_from' },
      },
      required: ['service', 'date_from', 'date_to'],
      additionalProperties: false,
    },
    parse(input) {
      const service = serviceOf(ctx, stringArg(input, 'service'));
      const from = stringArg(input, 'date_from');
      const to = stringArg(input, 'date_to');
      if (!service)
        return { ok: false, error: `service must be one of: ${serviceKeys.join(', ')}` };
      if (typeof from !== 'string' || typeof to !== 'string') {
        return { ok: false, error: 'date_from and date_to must be YYYY-MM-DD' };
      }
      return { ok: true, value: { service, from: from.trim(), to: to.trim() } };
    },
    async execute(value) {
      const { service, from, to } = value as {
        service: WorkerSettings['services'][number];
        from: string;
        to: string;
      };
      const tz = settings.timeZone;
      const now = ctx.now();
      // Окно запроса занятости: от начала первого дня до конца последнего (с запасом на перерыв).
      const first = parseLocalStamp(`${from}T00:00`, tz) ?? parseLocalStamp(`${from}T01:00`, tz);
      const last = parseLocalStamp(`${to}T00:00`, tz) ?? parseLocalStamp(`${to}T01:00`, tz);
      if (first === null || last === null) return refuse('bad_range', 'dates must be YYYY-MM-DD');
      const busy = [
        ...(await ctx.bookings.busyBetween(
          ctx.solutionId,
          first - DAY,
          last + 2 * DAY,
          settings.bufferMinutes,
          now,
        )),
        ...(await ctx.ownerBusy(first - DAY, last + 2 * DAY, false)),
      ];
      const result = freeSlots({
        settings,
        minutes: service.minutes,
        fromDay: from,
        toDay: to,
        busy,
        now,
      });
      if (!result.ok) {
        return refuse(
          'bad_range',
          `date_to must be on or after date_from and at most ${MAX_RANGE_DAYS - 1} days later`,
        );
      }
      if (result.slots.length === 0) {
        return {
          content: 'No free time in these days. Try other dates.',
          meta: { result: 'none', slots: 0 },
        };
      }
      return {
        content: `Free times for ${service.name} (${service.minutes} min):\n${result.slots
          .map((ms) => slotLine(ctx, ms))
          .join(
            '\n',
          )}${result.more ? '\nMore times exist; ask the customer which part of the day suits them.' : ''}`,
        meta: { result: 'ok', slots: result.slots.length },
      };
    },
  });

  if (!createNeedsOwner(settings)) {
    const contactRequired = ctx.channel === 'web';
    tools.push({
      name: 'book',
      action: 'booking.create',
      description: `Book the customer for a service at a time returned by free_slots. Call only after the customer chose the time and gave a name${contactRequired ? ' and a phone number or email' : ''}.`,
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', enum: serviceKeys },
          start: {
            type: 'string',
            description: 'YYYY-MM-DDTHH:MM exactly as free_slots returned it',
          },
          name: { type: 'string', maxLength: 200 },
          contact: { type: 'string', maxLength: 200, description: 'Phone number or email' },
        },
        required: contactRequired
          ? ['service', 'start', 'name', 'contact']
          : ['service', 'start', 'name'],
        additionalProperties: false,
      },
      parse(input) {
        const service = serviceOf(ctx, stringArg(input, 'service'));
        const name = stringArg(input, 'name');
        const contact = stringArg(input, 'contact');
        if (!service)
          return { ok: false, error: `service must be one of: ${serviceKeys.join(', ')}` };
        if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 200) {
          return { ok: false, error: 'name must be 1-200 characters' };
        }
        if (contact !== undefined && typeof contact !== 'string')
          return { ok: false, error: 'contact must be a string' };
        return {
          ok: true,
          value: {
            service,
            start: stringArg(input, 'start'),
            name: name.trim(),
            contact: (contact as string | undefined)?.trim() ?? '',
          },
        };
      },
      async execute(value) {
        const {
          service,
          start: startRaw,
          name,
          contact: contactRaw,
        } = value as {
          service: WorkerSettings['services'][number];
          start: unknown;
          name: string;
          contact: string;
        };
        // 5.2, пункт 3: не больше 3 вызовов за разговор в час (перебор времени и имён).
        if (ctx.limits.conversation.hit(`${ctx.solutionId}:${ctx.conversationId}`)) {
          return handoff(
            'too_many_attempts',
            say(
              ctx,
              'Запись в этом разговоре оформит администратор — оставьте контакт, и вам ответят.',
              'A staff member will finish this booking — leave your contact and you will get a reply.',
            ),
          );
        }
        // 5.2, пункт 2: контакт.
        let contact: string | null = null;
        if (contactRaw) {
          const parsed = normalizeContact(contactRaw);
          if (!parsed)
            return refuse(
              'bad_contact',
              'contact must be a phone number with country code or an email',
            );
          contact = parsed.value;
        } else if (ctx.channel === 'whatsapp') {
          contact = whatsappNumber(ctx.visitorId);
        }
        if (ctx.channel === 'web' && !contact) {
          return refuse(
            'contact_required',
            'ask the customer for a phone number or email; it is required to book on the website',
          );
        }
        if (settings.requirePhone && !(contact && contact.startsWith('+'))) {
          return refuse(
            'phone_required',
            'ask the customer for a phone number; the business requires it',
          );
        }
        // 5.2, пункт 4: лимит по IP — только сайт; считается каждая созданная запись. Место в окне
        // занимается сразу (проверка и запись — одним синхронным шагом), а если запись не
        // состоялась — возвращается: параллельные вызовы с одного IP из разных разговоров не
        // проскочат между проверкой и вставкой.
        const ipKey = ctx.channel === 'web' && ctx.ip ? `${ctx.solutionId}:${ctx.ip}` : null;
        const reserved = ipKey ? ctx.limits.ip.reserve(ipKey) : null;
        if (ipKey && reserved === null) {
          return handoff(
            'too_many_bookings',
            say(
              ctx,
              'Запись оформит администратор — оставьте контакт, и вам ответят.',
              'A staff member will finish this booking — leave your contact and you will get a reply.',
            ),
          );
        }
        let booked = false;
        try {
          const time = await checkNewTime(ctx, service.minutes, startRaw);
          if (!time.ok) return time.outcome;
          const now = ctx.now();
          const created = await ctx.bookings.create(
            {
              userId: ctx.userId,
              solutionId: ctx.solutionId,
              conversationId: ctx.conversationId,
              visitorId: ctx.visitorId,
              channel: ctx.channel,
              serviceKey: service.key,
              serviceName: service.name,
              startsAt: time.start,
              endsAt: time.end,
              customerName: name,
              customerContact: contact,
            },
            {
              bufferMinutes: settings.bufferMinutes,
              perCustomerActive: settings.perCustomerActive,
              autoPerDay: settings.confirm.autoPerDay,
              dayStart: businessDayStart(now, settings.timeZone),
              now,
            },
          );
          if (!created.ok) {
            if (created.code === 'slot_taken') {
              return refuse(
                'slot_taken',
                `this time has just been taken.${await alternatives(ctx, service.minutes, time.start)}`,
              );
            }
            if (created.code === 'customer_limit') {
              return refuse(
                'customer_limit',
                `the customer already has ${settings.perCustomerActive} upcoming booking(s); offer to reschedule or cancel one (my_bookings)`,
              );
            }
            ctx.dailyCapReached();
            return handoff(
              'daily_cap',
              say(
                ctx,
                'Эту запись подтвердит администратор — оставьте контакт, и вам ответят.',
                'A staff member will confirm this booking — leave your contact and you will get a reply.',
              ),
            );
          }
          booked = true;
          ctx.changed(created.booking);
          return {
            content: `Booked and confirmed: ${service.name}, ${slotLine(ctx, time.start)}. Booking id: ${created.booking.id}. The customer can reschedule or cancel in this chat.`,
            meta: { result: 'confirmed', bookingId: created.booking.id },
          };
        } finally {
          if (ipKey && reserved !== null && !booked) ctx.limits.ip.release(ipKey, reserved);
        }
      },
    });
  }

  tools.push({
    name: 'my_bookings',
    action: 'calendar.read_availability',
    description:
      "The customer's own upcoming bookings in this chat (ids for reschedule and cancel).",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    parse: () => ({ ok: true, value: null }),
    async execute() {
      const mine = await ctx.bookings.activeForVisitor(ctx.solutionId, ctx.visitorId, ctx.now());
      if (mine.length === 0)
        return {
          content: 'The customer has no upcoming bookings in this chat.',
          meta: { result: 'none', count: 0 },
        };
      return {
        content: mine
          .map(
            (booking) =>
              `${booking.id}: ${booking.serviceName}, ${slotLine(ctx, Date.parse(booking.startsAt))}, ${booking.status}`,
          )
          .join('\n'),
        meta: { result: 'ok', count: mine.length },
      };
    },
  });

  if (settings.confirm.change !== 'owner') {
    const needOwner = (booking: Booking, code: 'reschedule' | 'cancel') =>
      changeNeedsOwner(settings, Date.parse(booking.startsAt), ctx.now())
        ? handoff(
            `${code}_needs_owner`,
            code === 'reschedule'
              ? say(
                  ctx,
                  'Перенос так близко к записи подтвердит администратор — оставьте контакт, и вам ответят.',
                  'A staff member will confirm a reschedule this close to the visit — leave your contact and you will get a reply.',
                )
              : say(
                  ctx,
                  'Отмену так близко к записи подтвердит администратор — оставьте контакт, и вам ответят.',
                  'A staff member will confirm a cancellation this close to the visit — leave your contact and you will get a reply.',
                ),
          )
        : null;
    const notOwn = () =>
      refuse(
        'not_found',
        'no such upcoming booking of this customer; call my_bookings. Bookings made from another chat are changed by a staff member (offer_contact).',
      );

    tools.push({
      name: 'reschedule',
      action: 'booking.change',
      description:
        "Move one of the customer's own bookings (id from my_bookings) to a new time returned by free_slots.",
      parameters: {
        type: 'object',
        properties: {
          booking: { type: 'string', description: 'Booking id from my_bookings' },
          start: {
            type: 'string',
            description: 'YYYY-MM-DDTHH:MM exactly as free_slots returned it',
          },
        },
        required: ['booking', 'start'],
        additionalProperties: false,
      },
      parse: (input) => ({
        ok: true,
        value: { booking: stringArg(input, 'booking'), start: stringArg(input, 'start') },
      }),
      async execute(value) {
        const args = value as { booking: unknown; start: unknown };
        const booking = await ownBooking(ctx, args.booking);
        if (!booking || booking.status !== 'confirmed' || booking.pendingChange) return notOwn();
        const owner = needOwner(booking, 'reschedule');
        if (owner) return owner;
        const service = settings.services.find((item) => item.key === booking.serviceKey);
        const minutes =
          service?.minutes ??
          Math.round((Date.parse(booking.endsAt) - Date.parse(booking.startsAt)) / 60_000);
        const time = await checkNewTime(ctx, minutes, args.start);
        if (!time.ok) return time.outcome;
        const moved = await ctx.bookings.reschedule(booking, time.start, time.end, {
          bufferMinutes: settings.bufferMinutes,
          now: ctx.now(),
        });
        if (!moved.ok) {
          return moved.code === 'slot_taken'
            ? refuse(
                'slot_taken',
                `this time has just been taken.${await alternatives(ctx, minutes, time.start)}`,
              )
            : notOwn();
        }
        ctx.changed(moved.booking);
        const old = await ctx.bookings.get(ctx.solutionId, booking.id);
        if (old) ctx.changed(old);
        return {
          content: `Rescheduled: ${booking.serviceName}, now ${slotLine(ctx, time.start)}. New booking id: ${moved.booking.id}.`,
          meta: { result: 'rescheduled', bookingId: moved.booking.id, from: booking.id },
        };
      },
    });

    tools.push({
      name: 'cancel',
      action: 'booking.change',
      description:
        "Cancel one of the customer's own bookings (id from my_bookings) after the customer confirmed they want to cancel.",
      parameters: {
        type: 'object',
        properties: { booking: { type: 'string', description: 'Booking id from my_bookings' } },
        required: ['booking'],
        additionalProperties: false,
      },
      parse: (input) => ({ ok: true, value: stringArg(input, 'booking') }),
      async execute(value) {
        const booking = await ownBooking(ctx, value);
        if (!booking || booking.status !== 'confirmed' || booking.pendingChange) return notOwn();
        const owner = needOwner(booking, 'cancel');
        if (owner) return owner;
        const cancelled = await ctx.bookings.cancel(booking);
        if (!cancelled) return notOwn();
        ctx.changed(cancelled);
        return {
          content: `Cancelled: ${booking.serviceName}, ${slotLine(ctx, Date.parse(booking.startsAt))}.`,
          meta: { result: 'cancelled', bookingId: booking.id },
        };
      },
    });
  }
  return tools;
}

/** Дописка к промпту: дата у бизнеса, услуги и правила записи. */
export function workerInstructions(
  settings: WorkerSettings,
  language: Language,
  now: number,
): string {
  const tz = settings.timeZone;
  const today = `${localStamp(now, tz)} (${formatSlot(now, tz, language === 'en' ? 'en' : 'ru')})`;
  const services = settings.services
    .map(
      (service) =>
        `- ${service.key}: ${service.name}, ${service.minutes} min${service.price ? `, ${service.price}` : ''}`,
    )
    .join('\n');
  const canBook = !createNeedsOwner(settings);
  const canChange = settings.confirm.change !== 'owner';
  if (language === 'en') {
    return [
      '',
      'Bookings (you are the booking administrator):',
      `- Now at the business: ${today}, time zone ${tz}. All times are in this time zone.`,
      `- Services:\n${services}`,
      '- Before offering times call free_slots and offer only the times it returned. Pass start to other tools exactly as free_slots returned it.',
      canBook
        ? '- Book with the book tool yourself (do not use offer_contact for booking). Book only after the customer chose a time and gave a name' +
          (settings.requirePhone ? ' and a phone number' : '') +
          '; on the website also a phone number or email. Never say a booking is made unless book returned "Booked".'
        : '- Bookings are confirmed by a staff member: show free times, then call offer_contact.',
      canChange
        ? "- To reschedule or cancel, call my_bookings and use its ids. Only this customer's bookings from this chat can be changed."
        : '- Reschedules and cancellations are handled by a staff member: call offer_contact.',
      '- If a tool hands the conversation to a staff member, tell the customer briefly; do not promise a time.',
    ].join('\n');
  }
  return [
    '',
    'Запись (ты — администратор записи):',
    `- Сейчас у бизнеса: ${today}, часовой пояс ${tz}. Всё время — в этом поясе.`,
    `- Услуги:\n${services}`,
    '- Прежде чем называть время, вызови free_slots и предлагай только то время, что он вернул. В другие инструменты передавай start ровно так, как его вернул free_slots.',
    canBook
      ? '- Записывай сам инструментом book (offer_contact для записи не нужен). Записывай, только когда клиент выбрал время и назвал имя' +
        (settings.requirePhone ? ' и телефон' : '') +
        '; на сайте — ещё телефон или почту. Не говори, что записал, если book не ответил «Booked».'
      : '- Запись подтверждает администратор: покажи свободное время, затем вызови offer_contact.',
    canChange
      ? '- Для переноса и отмены вызови my_bookings и используй его id. Менять можно только записи этого клиента из этого чата.'
      : '- Переносы и отмены — через администратора: вызови offer_contact.',
    '- Если инструмент передал разговор администратору — коротко скажи об этом клиенту, время не обещай.',
  ].join('\n');
}
