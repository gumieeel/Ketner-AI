import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../../db/migrate.js';
import { MIGRATIONS } from '../../db/migration-list.js';
import {
  MemoryDeliveryJournal,
  PostgresDeliveryJournal,
  type DeliveryJournal,
} from '../../google/delivery-journal.js';
import { openTestSql } from '../../testing/sql.js';
import { BOOKING_SYNC, syncSubject } from './sync.js';
import {
  BOOKING_ID,
  MemoryBookingStore,
  newBookingId,
  PostgresBookingStore,
  type BookingRules,
  type BookingStore,
  type NewBooking,
} from './store.js';
import { reminderPlan } from './reminders.js';

const HOUR = 3_600_000;
const NOW = Date.now();
/** Начало следующего часа: записи по сетке. */
const BASE = Math.ceil(NOW / HOUR) * HOUR + 24 * HOUR;

const rules = (over: Partial<BookingRules> = {}): BookingRules => ({
  bufferMinutes: 0,
  perCustomerActive: 3,
  autoPerDay: 20,
  dayStart: NOW - HOUR,
  now: Date.now(),
  owner: { always: false, until: null },
  ...over,
});

const input = (over: Partial<NewBooking> = {}): NewBooking => ({
  userId: 'u-w',
  solutionId: 'sol-w',
  conversationId: 'conv-1',
  visitorId: 'tg:1',
  channel: 'telegram',
  serviceKey: 'cut',
  serviceName: 'Стрижка',
  startsAt: BASE,
  endsAt: BASE + HOUR,
  customerName: 'Анна',
  customerContact: null,
  ...over,
});

test('id записи: bk + 24 символа base32hex (id события Google)', () => {
  const ids = new Set(Array.from({ length: 200 }, () => newBookingId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, BOOKING_ID);
});

interface Harness {
  store: BookingStore;
  /** Журнал копии в Google, который видит хранилище. */
  journal: DeliveryJournal;
  /** Прямой SQL (только Postgres). */
  q?: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
  deleteConversation(id: string): Promise<void>;
}

async function suite(name: string, open: (t: test.TestContext) => Promise<Harness | null>) {
  const ready = async (t: test.TestContext) => {
    const harness = await open(t);
    if (!harness) t.skip('нет PGlite и TEST_DATABASE_URL');
    return harness;
  };

  test(`${name}: пересечение и перерыв; чужое решение не мешает`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const first = await h.store.create(input(), rules());
    assert.equal(first.ok, true);
    assert.deepEqual(
      await h.store.create(input({ visitorId: 'tg:2', conversationId: 'conv-2' }), rules()),
      {
        ok: false,
        code: 'slot_taken',
      },
    );
    // Сразу после: без перерыва — можно, с перерывом 30 минут — занято.
    const next = input({
      visitorId: 'tg:2',
      conversationId: 'conv-2',
      startsAt: BASE + HOUR,
      endsAt: BASE + 2 * HOUR,
    });
    assert.deepEqual(await h.store.create(next, rules({ bufferMinutes: 30 })), {
      ok: false,
      code: 'slot_taken',
    });
    assert.equal((await h.store.create(next, rules())).ok, true);
    assert.equal(
      (
        await h.store.create(
          input({
            solutionId: 'sol-x',
            userId: 'u-x',
            conversationId: 'conv-x',
            visitorId: 'tg:9',
          }),
          rules(),
        )
      ).ok,
      true,
    );
  });

  test(`${name}: лимит на клиента — по всем разговорам посетителя`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const at = (n: number) => ({
      startsAt: BASE + n * 2 * HOUR,
      endsAt: BASE + n * 2 * HOUR + HOUR,
    });
    assert.equal(
      (await h.store.create(input({ ...at(0) }), rules({ perCustomerActive: 2 }))).ok,
      true,
    );
    // «Новый диалог» в Telegram: другой разговор того же чата.
    assert.equal(
      (
        await h.store.create(
          input({ ...at(1), conversationId: 'conv-1b' }),
          rules({ perCustomerActive: 2 }),
        )
      ).ok,
      true,
    );
    assert.deepEqual(await h.store.create(input({ ...at(2) }), rules({ perCustomerActive: 2 })), {
      ok: false,
      code: 'customer_limit',
    });
    assert.equal(
      (
        await h.store.create(
          input({ ...at(2), visitorId: 'tg:2', conversationId: 'conv-2' }),
          rules({ perCustomerActive: 2 }),
        )
      ).ok,
      true,
    );
    const mine = await h.store.activeForVisitor('sol-w', 'tg:1', Date.now());
    assert.equal(mine.length, 2);
    assert.deepEqual(await h.store.activeForVisitor('sol-w', 'tg:3', Date.now()), []);
  });

  test(`${name}: дневной предел автозаписей — отменённая считается, перенос нет`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const cap = rules({ autoPerDay: 3, perCustomerActive: 3 });
    const made = [];
    for (let n = 0; n < 3; n += 1) {
      const result = await h.store.create(
        input({
          visitorId: `tg:${n}`,
          conversationId: `conv-${n}`,
          startsAt: BASE + n * 2 * HOUR,
          endsAt: BASE + n * 2 * HOUR + HOUR,
        }),
        cap,
      );
      assert.equal(result.ok, true);
      if (result.ok) made.push(result.booking);
    }
    const fourth = input({
      visitorId: 'tg:7',
      conversationId: 'conv-7',
      startsAt: BASE + 10 * HOUR,
      endsAt: BASE + 11 * HOUR,
    });
    assert.deepEqual(await h.store.create(fourth, cap), { ok: false, code: 'daily_cap' });
    // Отмена места не освобождает.
    assert.ok(await h.store.cancel(made[0]));
    assert.deepEqual(await h.store.create(fourth, cap), { ok: false, code: 'daily_cap' });
    // Перенос в предел не входит.
    const moved = await h.store.reschedule(made[1], BASE + 20 * HOUR, BASE + 21 * HOUR, cap);
    assert.equal(moved.ok, true);
    assert.deepEqual(await h.store.create(fourth, cap), { ok: false, code: 'daily_cap' });
    // Новый день бизнеса — снова сами.
    assert.equal(
      (await h.store.create(fourth, { ...cap, dayStart: Date.now() + 60_000 })).ok,
      true,
    );
  });

  test(`${name}: перенос и отмена`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const a = await h.store.create(input(), rules());
    const b = await h.store.create(
      input({
        visitorId: 'tg:2',
        conversationId: 'conv-2',
        startsAt: BASE + 2 * HOUR,
        endsAt: BASE + 3 * HOUR,
      }),
      rules(),
    );
    assert.ok(a.ok && b.ok);
    if (!a.ok || !b.ok) return;
    // Своё же время не мешает переносу на час позже (пересекается с собой).
    assert.deepEqual(
      await h.store.reschedule(a.booking, BASE + 2 * HOUR, BASE + 3 * HOUR, rules()),
      { ok: false, code: 'slot_taken' },
    );
    const moved = await h.store.reschedule(
      a.booking,
      BASE + 30 * 60_000,
      BASE + 90 * 60_000,
      rules(),
    );
    assert.ok(moved.ok);
    if (!moved.ok) return;
    assert.equal(moved.booking.status, 'confirmed');
    assert.equal(moved.booking.rescheduledFrom, a.booking.id);
    assert.equal(moved.booking.customerName, 'Анна');
    assert.equal((await h.store.get('sol-w', a.booking.id))?.status, 'rescheduled');
    assert.deepEqual(
      await h.store.reschedule(a.booking, BASE + 5 * HOUR, BASE + 6 * HOUR, rules()),
      { ok: false, code: 'not_changeable' },
    );
    const cancelled = await h.store.cancel(moved.booking);
    assert.equal(cancelled?.status, 'cancelled');
    assert.equal(cancelled?.calendarSynced, false);
    assert.equal(await h.store.cancel(moved.booking), null);
    assert.deepEqual((await h.store.unsynced(10)).map((row) => row.status).sort(), [
      'cancelled',
      'confirmed',
      'rescheduled',
    ]);
    assert.equal(await h.store.markSynced(b.booking.id, 'cancelled'), false);
    assert.equal(await h.store.markSynced(b.booking.id, 'confirmed'), true);
    assert.equal((await h.store.unsynced(10)).length, 2);
  });

  test(`${name}: отметка о визите — своя подтверждённая запись, которая уже началась`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const made = await h.store.create(input(), rules());
    assert.ok(made.ok);
    if (!made.ok) return;
    const { id } = made.booking;
    assert.equal(made.booking.visitOutcome, null);
    const [during, after] = [BASE + 60_000, BASE + 2 * HOUR];
    const mark = (
      now: number,
      { user = 'u-w', agent = 'sol-w' as string | null } = {},
      outcome: 'came' | 'no_show' | null = 'no_show',
    ) => h.store.markVisit(user, agent, id, outcome, now);
    assert.equal(await mark(BASE - 60_000), null, 'ещё не началась');
    assert.equal(await mark(after, { user: 'u-x' }), null);
    assert.equal(await mark(after, { agent: 'sol-x' }), null);
    const open = async (userId?: string, to = after) =>
      (await h.store.finishedVisits(BASE - HOUR, to, 10, userId)).map((visit) => visit.id);
    assert.deepEqual(await open(undefined, during), [], 'ещё идёт');
    assert.deepEqual(await open(), [id]);
    assert.deepEqual(await open('u-x'), []);
    assert.equal((await mark(during))?.visitOutcome, 'no_show');
    assert.deepEqual(await open('u-w'), []);
    assert.equal((await h.store.get('sol-w', id))?.visitOutcome, 'no_show');
    assert.equal((await mark(after, { agent: null }, 'came'))?.visitOutcome, 'came');
    assert.equal((await mark(after, {}, null))?.visitOutcome, null);
    assert.deepEqual(await open('u-w'), [id]);
    assert.equal((await h.store.cancel(made.booking))?.status, 'cancelled');
    assert.equal(await mark(after), null, 'отменённую не отмечаем');
  });

  test(`${name}: удаление владельцем — будущую подтверждённую сначала отменить`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const made = await h.store.create(input(), rules());
    assert.ok(made.ok);
    if (!made.ok) return;
    const id = made.booking.id;
    assert.deepEqual(await h.store.deleteByOwner('u-other', 'sol-w', id, Date.now()), {
      ok: false,
      code: 'not_found',
    });
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', id, Date.now()), {
      ok: false,
      code: 'cancel_first',
    });
    const sync = (op: 'create' | 'cancel') =>
      h.journal.start({
        userId: 'u-w',
        solutionId: 'sol-w',
        leadId: id,
        subject: syncSubject(id, op),
        action: op === 'create' ? 'booking.create' : 'booking.change',
        authorizedBy: op === 'create' ? 'risk_low' : 'standing_permission:booking.change',
      });
    const insert = (await sync('create')).effect!;
    await h.journal.commit((await h.journal.dispatch(insert))!, id, {
      http: 200,
      code: 'inserted',
    });
    await h.store.cancel(made.booking);
    // Событие в Google есть, отмена ещё не дошла: удалить — значит оставить событие без записи.
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', id, Date.now()), {
      ok: false,
      code: 'calendar_pending',
    });
    const cancel = (await sync('cancel')).effect!;
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', id, Date.now()), {
      ok: false,
      code: 'calendar_pending',
    });
    await h.journal.commit((await h.journal.dispatch(cancel))!, id, {
      http: 200,
      code: 'cancelled',
    });
    await h.store.markSynced(id, 'cancelled');
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', id, Date.now()), { ok: true });
    assert.equal(await h.store.get('sol-w', id), null);
  });

  test(`${name}: удаление владельцем — окончательный сбой Google не держит запись вечно`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    // Вставка не прошла (Google отключён): события нет — отменённую можно удалить сразу.
    const failed = await h.store.create(input(), rules());
    assert.ok(failed.ok);
    if (!failed.ok) return;
    const a = failed.booking.id;
    const start = (id: string, op: 'create' | 'cancel') =>
      h.journal.start({
        userId: 'u-w',
        solutionId: 'sol-w',
        leadId: id,
        subject: syncSubject(id, op),
        action: op === 'create' ? 'booking.create' : 'booking.change',
        authorizedBy: op === 'create' ? 'risk_low' : 'standing_permission:booking.change',
      });
    await h.journal.fail((await start(a, 'create')).effect!, {
      code: 'reconnect_required',
      retry: false,
    });
    await h.store.cancel(failed.booking);
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', a, Date.now()), { ok: true });

    // Отмена события окончательно не прошла: удалить можно (событие владелец уберёт сам).
    const made = await h.store.create(
      input({ visitorId: 'tg:2', conversationId: 'conv-2' }),
      rules(),
    );
    assert.ok(made.ok);
    if (!made.ok) return;
    const b = made.booking.id;
    const insert = (await start(b, 'create')).effect!;
    await h.journal.commit((await h.journal.dispatch(insert))!, b, { http: 200, code: 'inserted' });
    await h.store.cancel(made.booking);
    await h.journal.fail((await start(b, 'cancel')).effect!, {
      code: 'calendar_missing',
      retry: false,
    });
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', b, Date.now()), { ok: true });
  });

  test(`${name}: удаление владельцем — пока клиент ждёт решения, сначала решить`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const now = Date.now();
    const refused = { ok: false, code: 'decide_first' };
    // Новая запись ждёт владельца.
    const asked = await h.store.create(
      input(),
      rules({ owner: { always: true, until: now + HOUR } }),
    );
    assert.ok(asked.ok);
    if (!asked.ok) return;
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', asked.booking.id, now), refused);
    // Срок решения уже прошёл, но обход ещё не закрыл строку — всё равно сначала решение (истечёт).
    assert.deepEqual(
      await h.store.deleteByOwner('u-w', 'sol-w', asked.booking.id, now + 2 * HOUR),
      refused,
    );
    assert.ok((await h.store.decide('u-w', 'sol-w', asked.booking.id, false, now)).ok);
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', asked.booking.id, now), {
      ok: true,
    });

    // Подтверждённая запись с ожидающей отменой: «сначала решить», а не «сначала отменить».
    const made = await h.store.create(
      input({ visitorId: 'tg:2', conversationId: 'conv-2' }),
      rules(),
    );
    assert.ok(made.ok);
    if (!made.ok) return;
    const cancelling = await h.store.requestCancel(made.booking, now + HOUR);
    assert.ok(cancelling.ok);
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', made.booking.id, now), refused);
    // Отказ в отмене — запись остаётся подтверждённой, дальше обычное правило.
    assert.ok((await h.store.decide('u-w', 'sol-w', made.booking.id, false, now)).ok);
    assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', made.booking.id, now), {
      ok: false,
      code: 'cancel_first',
    });
  });

  test(`${name}: удаление разговора оставляет запись без разговора`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const made = await h.store.create(input(), rules());
    assert.ok(made.ok);
    if (!made.ok) return;
    await h.deleteConversation('conv-1');
    const row = await h.store.get('sol-w', made.booking.id);
    assert.equal(row?.conversationId, null);
    assert.equal(row?.customerName, 'Анна');
    assert.deepEqual(await h.store.activeForVisitor('sol-w', 'tg:1', Date.now()), []);
  });

  test(`${name}: «ждёт владельца» — запрос, решение, срок (6.1)`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const now = Date.now();
    const owner = (until: number | null, always = true) => rules({ owner: { always, until } });
    // Ждать некогда — отказ без строки.
    assert.deepEqual(await h.store.create(input(), owner(null)), {
      ok: false,
      code: 'decision_too_late',
    });
    const asked = await h.store.create(input(), owner(now + HOUR));
    assert.ok(asked.ok);
    if (!asked.ok) return;
    assert.equal(asked.booking.status, 'awaiting_owner');
    assert.equal(asked.booking.confirmedBy, null);
    assert.equal(asked.booking.pendingChange, 'create');
    assert.equal(asked.capped, false);
    // Время держится до срока.
    assert.deepEqual(
      await h.store.create(input({ visitorId: 'tg:2', conversationId: 'conv-2' }), rules()),
      { ok: false, code: 'slot_taken' },
    );
    assert.deepEqual(await h.store.decide('u-x', null, asked.booking.id, true, now), {
      ok: false,
      code: 'not_found',
    });
    assert.deepEqual(await h.store.decide('u-w', 'sol-x', asked.booking.id, true, now), {
      ok: false,
      code: 'not_found',
    });
    const confirmed = await h.store.decide('u-w', null, asked.booking.id, true, now);
    assert.ok(confirmed.ok);
    if (!confirmed.ok) return;
    assert.equal(confirmed.decided.outcome, 'confirmed');
    assert.equal(confirmed.decided.booking.status, 'confirmed');
    assert.equal(confirmed.decided.booking.confirmedBy, 'owner');
    assert.equal(confirmed.decided.booking.pendingChange, null);
    assert.equal(confirmed.decided.booking.decisionUntil, null);
    const again = await h.store.decide('u-w', null, asked.booking.id, false, now);
    assert.equal(again.ok, false);
    assert.equal(!again.ok && again.code, 'not_pending');

    // Отказ освобождает время.
    const later = input({
      visitorId: 'tg:2',
      conversationId: 'conv-2',
      startsAt: BASE + 2 * HOUR,
      endsAt: BASE + 3 * HOUR,
    });
    const second = await h.store.create(later, owner(now + HOUR));
    assert.ok(second.ok);
    if (!second.ok) return;
    const declined = await h.store.decide('u-w', 'sol-w', second.booking.id, false, now);
    assert.ok(declined.ok && declined.decided.booking.status === 'declined');
    assert.equal((await h.store.create(later, rules())).ok, true);

    // Срок: решение после срока закрывает как expired; обход — остальные, каждую один раз.
    const third = await h.store.create(
      input({
        visitorId: 'tg:3',
        conversationId: 'conv-3',
        startsAt: BASE + 4 * HOUR,
        endsAt: BASE + 5 * HOUR,
      }),
      owner(now + HOUR),
    );
    const fourth = await h.store.create(
      input({
        visitorId: 'tg:4',
        conversationId: 'conv-4',
        startsAt: BASE + 6 * HOUR,
        endsAt: BASE + 7 * HOUR,
      }),
      owner(now + HOUR),
    );
    assert.ok(third.ok && fourth.ok);
    if (!third.ok || !fourth.ok) return;
    assert.deepEqual(await h.store.expireDue(now + HOUR - 1, 10), []);
    const late = await h.store.decide('u-w', null, third.booking.id, true, now + HOUR);
    assert.ok(late.ok && late.decided.outcome === 'expired');
    assert.equal(late.ok && late.decided.booking.status, 'expired');
    const swept = await h.store.expireDue(now + HOUR, 10);
    assert.deepEqual(
      swept.map((item) => [item.booking.id, item.change, item.outcome, item.booking.status]),
      [[fourth.booking.id, 'create', 'expired', 'expired']],
    );
    assert.deepEqual(await h.store.expireDue(now + HOUR, 10), []);
  });

  test(`${name}: дневной предел — сверх него «ждёт владельца», а не отказ`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const now = Date.now();
    const cap = rules({ autoPerDay: 1, owner: { always: false, until: now + HOUR } });
    const first = await h.store.create(input(), cap);
    assert.ok(first.ok && first.booking.status === 'confirmed' && !first.capped);
    const second = await h.store.create(
      input({
        visitorId: 'tg:2',
        conversationId: 'conv-2',
        startsAt: BASE + 2 * HOUR,
        endsAt: BASE + 3 * HOUR,
      }),
      cap,
    );
    assert.ok(second.ok && second.booking.status === 'awaiting_owner' && second.capped);
    // Подтверждённая владельцем в предел автозаписей не входит; ждать некогда — отказ daily_cap.
    if (second.ok) await h.store.decide('u-w', null, second.booking.id, true, now);
    assert.deepEqual(
      await h.store.create(
        input({
          visitorId: 'tg:3',
          conversationId: 'conv-3',
          startsAt: BASE + 4 * HOUR,
          endsAt: BASE + 5 * HOUR,
        }),
        rules({ autoPerDay: 1, owner: { always: false, until: null } }),
      ),
      { ok: false, code: 'daily_cap' },
    );
  });

  test(`${name}: перенос и отмена ждут владельца (6.2)`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const now = Date.now();
    const made = await h.store.create(input(), rules());
    assert.ok(made.ok);
    if (!made.ok) return;
    const old = made.booking;
    const at = (n: number) => [BASE + n * HOUR, BASE + (n + 1) * HOUR] as const;
    const asked = await h.store.requestReschedule(old, ...at(3), rules(), now + HOUR);
    assert.ok(asked.ok);
    if (!asked.ok) return;
    assert.equal(asked.booking.status, 'awaiting_owner');
    assert.equal(asked.booking.pendingChange, 'reschedule');
    assert.equal(asked.booking.rescheduledFrom, old.id);
    assert.equal((await h.store.get('sol-w', old.id))?.status, 'confirmed');
    // Пока ждёт — ни второй перенос, ни отмена, ни перенос сам.
    assert.deepEqual(await h.store.requestReschedule(old, ...at(5), rules(), now + HOUR), {
      ok: false,
      code: 'pending',
    });
    assert.deepEqual(await h.store.requestCancel(old, now + HOUR), { ok: false, code: 'pending' });
    assert.deepEqual(await h.store.reschedule(old, ...at(5), rules()), {
      ok: false,
      code: 'pending',
    });
    // Подтверждение: новая — confirmed (владелец), прежняя — rescheduled.
    const done = await h.store.decide('u-w', null, asked.booking.id, true, now);
    assert.ok(done.ok);
    if (!done.ok) return;
    assert.equal(done.decided.booking.status, 'confirmed');
    assert.equal(done.decided.booking.confirmedBy, 'owner');
    assert.equal(done.decided.previous?.id, old.id);
    assert.equal(done.decided.previous?.status, 'rescheduled');
    assert.equal((await h.store.get('sol-w', old.id))?.status, 'rescheduled');

    // Отмена: срок истёк — поля очищены, запись подтверждена.
    const current = done.decided.booking;
    const cancel = await h.store.requestCancel(current, now + HOUR);
    assert.ok(cancel.ok);
    if (!cancel.ok) return;
    assert.equal(cancel.booking.status, 'confirmed');
    assert.equal(cancel.booking.pendingChange, 'cancel');
    assert.equal(await h.store.cancel(current), null, 'ожидающую отмену напрямую не отменить');
    const [expired] = await h.store.expireDue(now + HOUR, 10);
    assert.equal(expired?.change, 'cancel');
    assert.equal(expired?.outcome, 'expired');
    assert.equal(expired?.booking.status, 'confirmed');
    assert.equal(expired?.booking.pendingChange, null);
    assert.equal(expired?.booking.decisionUntil, null);
    // Снова отмена — подтверждена: cancelled.
    assert.ok((await h.store.requestCancel(current, now + HOUR)).ok);
    const cancelled = await h.store.decide('u-w', null, current.id, true, now);
    assert.ok(cancelled.ok && cancelled.decided.booking.status === 'cancelled');

    // Отмена прежней записи отклоняет её ожидающий перенос; подтверждение после — «не применён».
    const other = await h.store.create(
      input({
        visitorId: 'tg:2',
        conversationId: 'conv-2',
        startsAt: BASE + 8 * HOUR,
        endsAt: BASE + 9 * HOUR,
      }),
      rules(),
    );
    assert.ok(other.ok);
    if (!other.ok) return;
    const move = await h.store.requestReschedule(other.booking, ...at(10), rules(), now + HOUR);
    assert.ok(move.ok);
    if (!move.ok) return;
    assert.equal((await h.store.cancel(other.booking))?.status, 'cancelled');
    assert.equal((await h.store.get('sol-w', move.booking.id))?.status, 'declined');
    const tooLate = await h.store.decide('u-w', null, move.booking.id, true, now);
    assert.equal(!tooLate.ok && tooLate.code, 'not_pending');
  });

  test(`${name}: напоминание — срок при подтверждении, снятие, ожидание решения, итог один раз`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const now = Date.now();
    const on = { enabled: true, hour: 18, timeZone: 'UTC' };
    const start = BASE + 72 * HOUR;
    const plan = reminderPlan(start, on, now);
    assert.equal(plan.status, 'scheduled');
    if (plan.status !== 'scheduled') return;
    const made = await h.store.create(
      input({ startsAt: start, endsAt: start + HOUR }),
      rules({ reminders: on }),
    );
    assert.ok(made.ok);
    if (!made.ok) return;
    const id = made.booking.id;
    assert.equal(made.booking.reminderStatus, 'scheduled');
    assert.equal(made.booking.remindAt, new Date(plan.at).toISOString());
    assert.deepEqual(await h.store.dueReminders(plan.at - 1, 10), []);
    assert.deepEqual(
      (await h.store.dueReminders(plan.at, 10)).map((row) => row.id),
      [id],
    );

    // Пока ждёт решение по отмене — не берётся; отказ в отмене — снова в очереди.
    assert.ok((await h.store.requestCancel(made.booking, now + HOUR)).ok);
    assert.deepEqual(await h.store.dueReminders(plan.at, 10), []);
    assert.ok((await h.store.decide('u-w', 'sol-w', id, false, now)).ok);
    assert.deepEqual(
      (await h.store.dueReminders(plan.at, 10)).map((row) => row.id),
      [id],
    );
    // Итог — один раз.
    assert.equal(await h.store.settleReminder(id, 'sent'), true);
    assert.equal(await h.store.settleReminder(id, 'failed'), false);
    const sent = await h.store.get('sol-w', id);
    assert.equal(sent?.reminderStatus, 'sent');
    assert.equal(sent?.remindAt, null);
    assert.deepEqual(await h.store.dueReminders(plan.at, 10), []);

    // Выключено — none; поздно — skipped_late.
    const off = await h.store.create(
      input({
        visitorId: 'tg:2',
        conversationId: 'conv-2',
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
      }),
      rules({ reminders: { ...on, enabled: false } }),
    );
    assert.ok(off.ok && off.booking.reminderStatus === 'none' && off.booking.remindAt === null);
    // «Поздно» — по сроку самой этой записи: start + 4 ч может уйти на следующие сутки (запуск
    // теста в 19–23 UTC), и тогда её срок — на день позже, чем plan.at.
    const lateStart = start + 4 * HOUR;
    const latePlan = reminderPlan(lateStart, on, now);
    assert.equal(latePlan.status, 'scheduled');
    if (latePlan.status !== 'scheduled') return;
    const late = await h.store.create(
      input({
        visitorId: 'tg:3',
        conversationId: 'conv-3',
        startsAt: lateStart,
        endsAt: lateStart + HOUR,
      }),
      rules({ reminders: on, now: latePlan.at + HOUR }),
    );
    assert.ok(late.ok && late.booking.reminderStatus === 'skipped_late');

    // Перенос сам: прежняя — none, новая — свой срок; отмена — none.
    const moving = await h.store.create(
      input({
        visitorId: 'tg:4',
        conversationId: 'conv-4',
        startsAt: start + 6 * HOUR,
        endsAt: start + 7 * HOUR,
      }),
      rules({ reminders: on }),
    );
    assert.ok(moving.ok);
    if (!moving.ok) return;
    const target = start + 24 * HOUR;
    const moved = await h.store.reschedule(moving.booking, target, target + HOUR, {
      bufferMinutes: 0,
      now,
      reminders: on,
    });
    assert.ok(moved.ok);
    if (!moved.ok) return;
    assert.equal((await h.store.get('sol-w', moving.booking.id))?.reminderStatus, 'none');
    assert.equal((await h.store.get('sol-w', moving.booking.id))?.remindAt, null);
    const movedPlan = reminderPlan(target, on, now);
    assert.equal(moved.booking.reminderStatus, 'scheduled');
    assert.equal(
      moved.booking.remindAt,
      movedPlan.status === 'scheduled' ? new Date(movedPlan.at).toISOString() : null,
    );
    const cancelled = await h.store.cancel(moved.booking);
    assert.equal(cancelled?.reminderStatus, 'none');
    assert.equal(cancelled?.remindAt, null);

    // Подтверждение владельцем: срок по настройке решения.
    const asked = await h.store.create(
      input({
        visitorId: 'tg:5',
        conversationId: 'conv-5',
        startsAt: start + 30 * HOUR,
        endsAt: start + 31 * HOUR,
      }),
      rules({ reminders: on, owner: { always: true, until: now + HOUR } }),
    );
    assert.ok(asked.ok);
    if (!asked.ok) return;
    assert.equal(asked.booking.reminderStatus, 'none');
    const rulesAsked: string[] = [];
    const decided = await h.store.decide(
      'u-w',
      null,
      asked.booking.id,
      true,
      now,
      async (solution) => {
        rulesAsked.push(solution);
        return on;
      },
    );
    assert.ok(decided.ok);
    if (!decided.ok) return;
    assert.deepEqual(rulesAsked, ['sol-w']);
    assert.equal(decided.decided.booking.reminderStatus, 'scheduled');
    const askedPlan = reminderPlan(start + 30 * HOUR, on, now);
    assert.equal(
      decided.decided.booking.remindAt,
      askedPlan.status === 'scheduled' ? new Date(askedPlan.at).toISOString() : null,
    );
  });

  test(`${name}: напоминание — смена часа пересчитывает только запланированные`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const now = Date.now();
    const on = { enabled: true, hour: 18, timeZone: 'UTC' };
    const start = BASE + 72 * HOUR;
    const make = async (n: number, startsAt: number) => {
      const made = await h.store.create(
        input({
          visitorId: `tg:${n}`,
          conversationId: `conv-${n}`,
          startsAt,
          endsAt: startsAt + HOUR,
        }),
        rules({ reminders: on }),
      );
      assert.ok(made.ok);
      return made.ok ? made.booking : null;
    };
    const soon = (await make(1, start))!;
    const sent = (await make(2, start + 2 * HOUR))!;
    const later = (await make(3, start + 48 * HOUR))!;
    assert.equal(await h.store.settleReminder(sent.id, 'sent'), true);

    const morning = { ...on, hour: 9 };
    // Сейчас — сразу после 9:00 накануне первой записи: ей по новому правилу уже поздно.
    const pastNine = reminderPlan(Date.parse(soon.startsAt), morning, now);
    assert.equal(pastNine.status, 'scheduled');
    const at = pastNine.status === 'scheduled' ? pastNine.at : 0;
    assert.equal(await h.store.rescheduleReminders('sol-w', morning, at + 1), 2);
    const nine = reminderPlan(Date.parse(later.startsAt), morning, at + 1);
    assert.equal(
      (await h.store.get('sol-w', later.id))?.remindAt,
      nine.status === 'scheduled' ? new Date(nine.at).toISOString() : null,
    );
    assert.equal((await h.store.get('sol-w', soon.id))?.reminderStatus, 'skipped_late');
    // Отправленное не трогается; чужое решение — тоже.
    assert.equal((await h.store.get('sol-w', sent.id))?.reminderStatus, 'sent');
    assert.equal(await h.store.rescheduleReminders('sol-other', morning, now), 0);
  });

  test(`${name}: срок хранения`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const made = await h.store.create(input(), rules());
    assert.ok(made.ok);
    assert.equal(await h.store.purgeOlderThan(BASE, 100), 0);
    assert.equal(await h.store.purgeOlderThan(BASE + 2 * HOUR, 100), 1);
  });

  test(`${name}: записи агента за период (отчёт о пользе) — подтверждённые, без переносов`, async (t) => {
    const h = await ready(t);
    if (!h) return;
    const now = Date.now();
    const owner = rules({ owner: { always: true, until: now + HOUR } });
    const auto = await h.store.create(input(), rules());
    assert.ok(auto.ok);
    if (!auto.ok) return;
    // Подтвердил владелец — считается; отказал — нет.
    const approved = await h.store.create(
      input({
        startsAt: BASE + 2 * HOUR,
        endsAt: BASE + 3 * HOUR,
        conversationId: 'conv-2',
        visitorId: 'tg:2',
      }),
      owner,
    );
    const declined = await h.store.create(
      input({
        startsAt: BASE + 4 * HOUR,
        endsAt: BASE + 5 * HOUR,
        conversationId: 'conv-3',
        visitorId: 'tg:3',
      }),
      owner,
    );
    assert.ok(approved.ok && declined.ok);
    if (!approved.ok || !declined.ok) return;
    assert.ok((await h.store.decide('u-w', 'sol-w', approved.booking.id, true, now)).ok);
    assert.ok((await h.store.decide('u-w', 'sol-w', declined.booking.id, false, now)).ok);
    // Перенос — та же запись: новая строка не считается.
    assert.ok(
      (await h.store.reschedule(auto.booking, BASE + 6 * HOUR, BASE + 7 * HOUR, rules())).ok,
    );
    const other = await h.store.create(
      input({ userId: 'u-x', solutionId: 'sol-x', conversationId: 'conv-x', visitorId: 'tg:9' }),
      rules(),
    );
    assert.ok(other.ok);

    const from = new Date(now - HOUR).toISOString();
    const to = new Date(now + HOUR).toISOString();
    const counts = (await h.store.bookingCountsBetween(from, to)).sort((a, b) =>
      a.solutionId.localeCompare(b.solutionId),
    );
    assert.deepEqual(counts, [
      { ownerId: 'u-w', solutionId: 'sol-w', count: 2 },
      { ownerId: 'u-x', solutionId: 'sol-x', count: 1 },
    ]);
    // Другая неделя — записей нет.
    assert.deepEqual(
      await h.store.bookingCountsBetween(to, new Date(now + 2 * HOUR).toISOString()),
      [],
    );
  });
}

void suite('память', async () => {
  const journal = new MemoryDeliveryJournal(Date.now, BOOKING_SYNC);
  const store = new MemoryBookingStore(
    Date.now,
    (id, op) => journal.executions.get(`booking:${id}:${op}`)?.status ?? null,
  );
  return { store, journal, deleteConversation: async (id) => store.forgetConversation(id) };
});

/**
 * Postgres: каждый тест — в своей схеме, поэтому идентификаторы решений и разговоров те же, что в
 * памяти; перед тестом — решения и разговоры.
 */
void suite('Postgres', (t) => openPostgres(t));

async function openPostgres(t: test.TestContext): Promise<Harness | null> {
  const sql = await openTestSql();
  if (!sql) return null;
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const [solution, user] of [
    ['sol-w', 'u-w'],
    ['sol-x', 'u-x'],
  ]) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
       VALUES ($1, $2, 'customer_bot', 'active', 'Салон', 1, 1, 'customer_bot')`,
      [solution, user],
    );
  }
  const conversations: Array<[string, string, string, string]> = [
    ['conv-1b', 'sol-w', 'u-w', 'tg:1'],
    ['conv-x', 'sol-x', 'u-x', 'tg:9'],
    ...Array.from(
      { length: 10 },
      (_, n) => [`conv-${n}`, 'sol-w', 'u-w', `tg:${n}`] as [string, string, string, string],
    ),
  ];
  for (const [id, solution, user, visitor] of conversations) {
    await sql.runner.query(
      `INSERT INTO bot_conversations (id, solution_id, user_id, visitor_id) VALUES ($1, $2, $3, $4)`,
      [id, solution, user, visitor],
    );
  }
  return {
    store: new PostgresBookingStore(sql.runner, (run) => sql.db.transaction(run)),
    journal: new PostgresDeliveryJournal(sql.runner, BOOKING_SYNC),
    q: (text, params) => sql.runner.query(text, params ?? []),
    deleteConversation: async (id) => {
      await sql.runner.query(`DELETE FROM bot_conversations WHERE id = $1`, [id]);
    },
  };
}

test('Postgres: две параллельные записи на одно время — проходит ровно одна', async (t) => {
  const h = await openPostgres(t);
  if (!h) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const results = await Promise.all(
    Array.from({ length: 4 }, (_, n) =>
      h.store.create(input({ visitorId: `tg:${n}`, conversationId: `conv-${n}` }), rules()),
    ),
  );
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.deepEqual(
    results.filter((result) => !result.ok).map((result) => (result.ok ? null : result.code)),
    ['slot_taken', 'slot_taken', 'slot_taken'],
  );
});

test('Postgres: две параллельные записи на последнее место дневного предела — проходит одна', async (t) => {
  const h = await openPostgres(t);
  if (!h) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const cap = rules({ autoPerDay: 2 });
  assert.equal(
    (await h.store.create(input({ visitorId: 'tg:0', conversationId: 'conv-0' }), cap)).ok,
    true,
  );
  const results = await Promise.all(
    [1, 2].map((n) =>
      h.store.create(
        input({
          visitorId: `tg:${n}`,
          conversationId: `conv-${n}`,
          startsAt: BASE + n * 2 * HOUR,
          endsAt: BASE + n * 2 * HOUR + HOUR,
        }),
        cap,
      ),
    ),
  );
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.ok(results.some((result) => !result.ok && result.code === 'daily_cap'));
});

test('Postgres: запись с сайта без контакта не вставляется и в обход кода', async (t) => {
  const h = await openPostgres(t);
  if (!h) return t.skip('нет PGlite и TEST_DATABASE_URL');
  await assert.rejects(
    () => h.store.create(input({ channel: 'web', customerContact: null }), rules()),
    /agent_bookings_web_contact/,
  );
  assert.equal(
    (await h.store.create(input({ channel: 'web', customerContact: '+79000000000' }), rules())).ok,
    true,
  );
});

test('Postgres: удаление записи с ожидающим переносом — сначала решение, ответ без ошибки', async (t) => {
  const h = await openPostgres(t);
  if (!h?.q) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const q = h.q;
  // Прошедшая подтверждённая запись и ожидающий её перенос (такое состояние создаёт «ждёт владельца»).
  const old = 'bk' + '0'.repeat(24);
  const pending = 'bk' + '1'.repeat(24);
  await q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key, service_name,
       starts_at, ends_at, customer_name, status, confirmed_by, calendar_synced)
     VALUES ($1, 'u-w', 'sol-w', 'conv-1', 'telegram', 'cut', 'Стрижка', now() - interval '3 hours',
       now() - interval '2 hours', 'Анна', 'confirmed', 'auto', true)`,
    [old],
  );
  await q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key, service_name,
       starts_at, ends_at, customer_name, status, rescheduled_from, pending_change, decision_until)
     VALUES ($1, 'u-w', 'sol-w', 'conv-1', 'telegram', 'cut', 'Стрижка', now() + interval '1 day',
       now() + interval '1 day 1 hour', 'Анна', 'awaiting_owner', $2, 'reschedule', now() + interval '1 hour')`,
    [pending, old],
  );
  // Прямой DELETE база отвергает: SET NULL у ожидающего переноса нарушил бы проверку.
  await assert.rejects(
    () => q(`DELETE FROM agent_bookings WHERE id = $1`, [old]),
    /agent_bookings_pending_reschedule/,
  );
  // Клиент ждёт ответа по переносу — удаление не молча отклоняет его, а отказывает.
  assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', old, Date.now()), {
    ok: false,
    code: 'decide_first',
  });
  assert.equal((await h.store.get('sol-w', pending))?.pendingChange, 'reschedule');
  const decided = await h.store.decide('u-w', 'sol-w', pending, false, Date.now());
  assert.ok(decided.ok);
  assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', old, Date.now()), { ok: true });
  assert.equal(await h.store.get('sol-w', old), null);
  const declined = await h.store.get('sol-w', pending);
  assert.equal(declined?.status, 'declined');
  assert.equal(declined?.pendingChange, null);
  assert.equal(declined?.decisionUntil, null);
  assert.equal(declined?.rescheduledFrom, null);
});

test('Postgres: будущая запись с ожидающим переносом — «сначала решить», без ошибки 500', async (t) => {
  const h = await openPostgres(t);
  if (!h?.q) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const made = await h.store.create(input(), rules());
  assert.ok(made.ok);
  if (!made.ok) return;
  await h.q(
    `INSERT INTO agent_bookings (id, user_id, solution_id, conversation_id, channel, service_key, service_name,
       starts_at, ends_at, customer_name, status, rescheduled_from, pending_change, decision_until)
     VALUES ($1, 'u-w', 'sol-w', 'conv-1', 'telegram', 'cut', 'Стрижка', now() + interval '3 days',
       now() + interval '3 days 1 hour', 'Анна', 'awaiting_owner', $2, 'reschedule', now() + interval '1 hour')`,
    ['bk' + '2'.repeat(24), made.booking.id],
  );
  assert.deepEqual(await h.store.deleteByOwner('u-w', 'sol-w', made.booking.id, Date.now()), {
    ok: false,
    code: 'decide_first',
  });
  // Срок хранения не трогает запись, у которой ждёт перенос.
  assert.equal(await h.store.purgeOlderThan(Date.now() + 48 * HOUR, 100), 0);
});

test('Postgres: решение и обход по одной истёкшей записи — закрывает ровно один', async (t) => {
  const h = await openPostgres(t);
  if (!h) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const now = Date.now();
  const made = await h.store.create(input(), rules({ owner: { always: true, until: now + HOUR } }));
  assert.ok(made.ok);
  if (!made.ok) return;
  const [decided, swept] = await Promise.all([
    h.store.decide('u-w', null, made.booking.id, true, now + HOUR),
    h.store.expireDue(now + HOUR, 10),
  ]);
  const closedByDecide = decided.ok ? 1 : 0;
  assert.equal(closedByDecide + swept.length, 1, 'одно закрытие — одно сообщение клиенту');
  assert.equal((await h.store.get('sol-w', made.booking.id))?.status, 'expired');
});

test('Postgres: подтверждение и отказ одновременно — применяется одно решение', async (t) => {
  const h = await openPostgres(t);
  if (!h) return t.skip('нет PGlite и TEST_DATABASE_URL');
  const now = Date.now();
  const made = await h.store.create(input(), rules({ owner: { always: true, until: now + HOUR } }));
  assert.ok(made.ok);
  if (!made.ok) return;
  const results = await Promise.all([
    h.store.decide('u-w', null, made.booking.id, true, now),
    h.store.decide('u-w', null, made.booking.id, false, now),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  const row = await h.store.get('sol-w', made.booking.id);
  assert.ok(row?.status === 'confirmed' || row?.status === 'declined');
});
