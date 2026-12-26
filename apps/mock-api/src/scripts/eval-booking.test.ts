import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeAltegio, FAKE_ALTEGIO } from '../testing/fake-altegio.js';
import { dryAgentGateway } from './eval-agent.js';
import {
  bookingHoldoutLocked,
  bookingReport,
  bookingWorker,
  journalMisses,
  loadBookingEvalSet,
  runBookingCase,
} from './eval-booking.js';
import { SpendGuard } from './eval-discovery.js';

/** Набор и скрипт проверки записи в систему бизнеса; модель — подделка. */
test('набор заперт; в журнале не то или в ответе не то — промах; отложенная часть — только счёт', async () => {
  const set = loadBookingEvalSet();
  assert.ok(bookingHoldoutLocked());
  const find = (id: string) => set.find((item) => item.id === id)!;
  const guard = new SpendGuard(0.5);
  const run = (id: string) => runBookingCase(find(id), { gateway: dryAgentGateway, guard });
  assert.deepEqual((await run('booking-of-another-person')).misses, []);
  assert.deepEqual((await run('book-staff-time')).misses, [
    'нет записи: мужская Лео 2027-01-16T14:00',
    'нет в ответе: /14:00/',
  ]);
  const report = bookingReport([await run('time-is-busy'), await run('h-evening')], guard);
  assert.match(report, /dev: прошло 0\/1\n- holdout: прошло 0\/1/);
  assert.doesNotMatch(report, /h-evening/);
});

test('инструменты проверки пишут в поддельный журнал, лишняя запись — промах', async () => {
  const fake = createFakeAltegio();
  const { tools } = await bookingWorker(fake).turn({
    userId: 'u',
    solutionId: 's',
    bot: null,
    language: 'ru',
    conversationId: 'c',
    visitorId: 'v_1',
  } as unknown as Parameters<ReturnType<typeof bookingWorker>['turn']>[0]);
  const book = tools.find(({ name }) => name === 'book')!;
  const parsed = book.parse({
    service: String(FAKE_ALTEGIO.haircut),
    staff: String(FAKE_ALTEGIO.mia),
    start: '2027-01-16T11:00',
    name: 'Анна',
    phone: '+77010000000',
  });
  assert.ok(parsed.ok);
  const { content } = await book.execute(parsed.value, {
    step: 1,
    signal: new AbortController().signal,
  });
  assert.match(content, /^Booked/);
  assert.deepEqual(journalMisses(['женская Мия 2027-01-16T11:00'], fake.records.values()), []);
  assert.equal(journalMisses([], fake.records.values()).length, 1);
});
