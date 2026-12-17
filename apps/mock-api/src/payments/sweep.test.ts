import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import type { MailMessage } from '../services/mailer.js';
import type { PaymentMailDeps } from './emails.js';
import { MemoryPaymentStore, type SubscriptionState } from './store.js';
import { PaymentSubscriptions } from './subscriptions.js';
import { sweepPayments } from './sweep.js';

/**
 * Обход раз в час (docs/PAYMENTS_CORE.md, разделы 4–6): напоминание за 2 дня до конца льготного
 * периода, «тариф отключён» после конца (не позже 7 дней), по одному; тестовые подписки вне
 * песочницы — без писем; срок хранения журнала.
 */

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-17T12:00:00.000Z');

const state = (over: Partial<SubscriptionState> = {}): SubscriptionState => ({
  userId: 'u1',
  customerId: 'cus_1',
  tier: 'growth',
  status: 'on_hold',
  currentPeriodEnd: null,
  graceUntil: null,
  ...over,
});

async function harness(mode: 'sandbox' | 'live' = 'sandbox') {
  const store = new MemoryPaymentStore(() => new Date(NOW), { durable: true });
  const subs = new PaymentSubscriptions(store, { mode: () => mode, now: () => new Date(NOW) });
  let n = 0;
  const add = async (
    id: string,
    over: Partial<SubscriptionState>,
    eventMode: 'test' | 'live' = 'test',
  ) => {
    n += 1;
    await subs.applyEvent({
      event: {
        id: `evt_${n}`,
        provider: 'dodo',
        mode: eventMode,
        type: 'subscription.on_hold',
        occurredAt: new Date(NOW - DAY).toISOString(),
        subscriptionId: id,
        summary: {},
      },
      subscription: state(over),
    });
  };
  const sent: MailMessage[] = [];
  const mail: PaymentMailDeps = {
    mailer: { kind: 'smtp', send: async (message) => void sent.push(message) },
    claims: () => counters,
    owner: () => ({ email: 'o@example.com' }),
    siteUrl: () => 'https://ketner.test',
    log: () => {},
  };
  const counters = new MemoryCounterStore();
  const sweep = (at = NOW, retention: number | null = null) =>
    sweepPayments({
      subscriptions: subs,
      mail,
      retentionDays: () => retention,
      mode: () => mode,
      now: () => at,
      log: () => {},
    });
  return { store, subs, add, sent, sweep };
}

test('льготный период: напоминание за 2 дня и «отключён» после конца — по одному', async () => {
  const h = await harness();
  const iso = (ms: number) => new Date(ms).toISOString();
  await h.add('sub_soon', { userId: 'u1', graceUntil: iso(NOW + DAY) });
  await h.add('sub_later', { userId: 'u2', graceUntil: iso(NOW + 5 * DAY) });
  await h.add('sub_over', { userId: 'u3', status: 'past_due', graceUntil: iso(NOW - DAY) });
  await h.add('sub_old', { userId: 'u4', graceUntil: iso(NOW - 8 * DAY) });
  // Статус `active` с отметкой о неудаче — тариф действует, «отключён» не пишем.
  await h.add('sub_active', { userId: 'u5', status: 'active', graceUntil: iso(NOW - DAY) });

  const first = await h.sweep();
  assert.deepEqual(first, { reminders: 1, ended: 1, failed: 0, purged: 0 });
  assert.deepEqual(
    h.sent.map((message) => message.subject).sort(),
    ['Тариф Growth отключится 18.12.2026', 'Тариф Growth отключён'].sort(),
  );
  assert.deepEqual(
    await h.sweep(),
    { reminders: 0, ended: 0, failed: 0, purged: 0 },
    'повтор — без писем',
  );

  // Через 4 дня кончился и второй — у первого «отключён», у второго напоминание.
  const later = await h.sweep(NOW + 4 * DAY);
  assert.equal(later.reminders, 1);
  assert.equal(later.ended, 1);
  assert.equal(h.sent.length, 4);
});

test('новый льготный период той же подписки — новые письма', async () => {
  const h = await harness();
  await h.add('sub_1', { graceUntil: new Date(NOW + DAY).toISOString() });
  await h.sweep();
  await h.add('sub_1', { graceUntil: new Date(NOW + DAY + 30 * DAY).toISOString() });
  await h.sweep(NOW + 30 * DAY);
  assert.equal(h.sent.length, 2);
});

test('тестовые подписки вне песочницы — без писем; боевые — с письмами', async () => {
  const h = await harness('live');
  await h.add('sub_test', { userId: 'u1', graceUntil: new Date(NOW + DAY).toISOString() });
  await h.add('sub_live', { userId: 'u2', graceUntil: new Date(NOW + DAY).toISOString() }, 'live');
  const result = await h.sweep();
  assert.equal(result.reminders, 1);
  assert.equal(h.sent.length, 1);
});

test('срок хранения журнала: старые события удаляются; не задан — журнал целиком', async () => {
  const h = await harness();
  await h.add('sub_1', { graceUntil: null, status: 'active' });
  assert.equal((await h.sweep(NOW + 400 * DAY, null)).purged, 0);
  assert.equal((await h.sweep(NOW + 400 * DAY, 365)).purged, 1);
  assert.equal((await h.sweep(NOW + 400 * DAY, 365)).purged, 0);
});
