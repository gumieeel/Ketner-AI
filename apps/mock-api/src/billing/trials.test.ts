import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountErasure } from '../platform/account-erasure.js';
import { DocStore } from '../store/doc-store.js';
import { AccountTiers, type AccountTier, type SubscriptionTierSource } from './account-tiers.js';
import { BuildAllowance } from './build-allowance.js';
import { MemoryCounterStore } from './cost-counters.js';
import { CostGuard, type SpendSource } from './cost-guard.js';
import { sendTrialReminders, trialMessage } from './trial-reminders.js';
import {
  AccountTrials,
  TRIAL_ERASURE_STEP,
  TrialDesk,
  mailboxKey,
  registerTrialErasure,
  type AccountTrial,
} from './trials.js';

const DAY = 86_400_000;
const START = Date.parse('2027-01-01T13:00:00.000Z');

function setup(
  options: {
    emails?: Record<string, string>;
    subscription?: ReturnType<NonNullable<SubscriptionTierSource['views']>>[number];
    paid?: 'growth' | null;
  } = {},
) {
  let at = START;
  const now = () => new Date(at);
  const trials = new AccountTrials(new DocStore<AccountTrial>('account_trials'), now);
  const source: SubscriptionTierSource = {
    tierOf: () => options.paid ?? null,
    views: () => (options.subscription ? [options.subscription] : []),
  };
  const tiers = new AccountTiers(new DocStore<AccountTier>('account_tiers'), now, source, trials);
  const emails: Record<string, string> = { u1: 'asel@example.com', ...options.emails };
  const started: string[] = [];
  const desk = new TrialDesk({
    trials,
    tiers,
    users: { findById: (id) => (emails[id] ? { email: emails[id] } : null) },
    onStarted: async (userId) => void started.push(userId),
    now: () => at,
  });
  return {
    trials,
    tiers,
    desk,
    started,
    emails,
    go: (ms: number) => {
      at = START + ms;
    },
    at: () => at,
  };
}

test('семь суток тарифа Start, потом «без тарифа»; второй раз не начинается и не продлевается', async () => {
  const h = setup();
  assert.equal(h.desk.view('u1').state, 'available');
  assert.equal(h.tiers.tierOf('u1'), null);

  const [first, second] = await Promise.all([h.desk.start('u1'), h.desk.start('u1')]);
  assert.deepEqual(first, second, 'двойное нажатие — один период');
  assert.equal(first!.state, 'active');
  assert.equal(first!.daysLeft, 7);
  assert.equal(first!.endsAt, '2027-01-08T13:00:00.000Z');
  assert.deepEqual(h.started, ['u1'], 'администратору — один раз');
  assert.equal(h.tiers.tierOf('u1'), 'start');
  assert.equal(h.tiers.tierSource('u1'), 'trial');
  assert.equal(h.tiers.paidTierOf('u1'), null, 'платить ещё не начал');
  assert.equal(h.tiers.onTrial('u1'), true);

  h.go(3 * DAY);
  assert.equal((await h.desk.start('u1'))!.endsAt, '2027-01-08T13:00:00.000Z', 'не продлевается');
  h.go(7 * DAY - 1);
  assert.equal(h.desk.view('u1').daysLeft, 1);
  assert.equal(h.tiers.tierOf('u1'), 'start');
  h.go(7 * DAY);
  assert.equal(h.tiers.tierOf('u1'), null);
  assert.equal(h.tiers.tierSource('u1'), null);
  assert.equal(h.desk.view('u1').state, 'ended');
  assert.equal(h.desk.view('u1').daysLeft, 0);
  assert.equal(await h.desk.start('u1'), null);
  assert.deepEqual(h.started, ['u1']);
});

test('тариф сильнее пробного периода; после пилота, подписки и с одноразовой почтой его нет', async () => {
  const paid = setup({ paid: 'growth' });
  assert.equal(paid.desk.view('u1').state, 'has_plan');
  assert.equal(await paid.desk.start('u1'), null);

  const h = setup();
  await h.desk.start('u1');
  await h.tiers.set('u1', 'business', 'admin');
  assert.equal(h.tiers.tierOf('u1'), 'business');
  assert.equal(h.tiers.onTrial('u1'), false);
  assert.equal(h.desk.view('u1').state, 'has_plan');

  const pilot = setup();
  await pilot.tiers.set('u1', 'start', 'admin', undefined, '2027-01-02');
  pilot.go(5 * DAY);
  assert.equal(pilot.desk.view('u1').state, 'unavailable', 'пилот уже был');

  const sub = (status: 'expired' | 'pending') =>
    setup({
      subscription: {
        tier: 'start',
        status,
        mode: 'live',
        currentPeriodEnd: null,
        graceUntil: null,
        access: false,
      },
    });
  assert.equal(sub('expired').desk.view('u1').state, 'unavailable');
  assert.equal(sub('pending').desk.view('u1').state, 'available', 'оплату не закончил');

  const odd = setup({ emails: { temp: 'x@mailinator.com' } });
  assert.equal(odd.desk.view('temp').state, 'unavailable');
  assert.equal(odd.desk.view('nobody').state, 'unavailable');
});

test('одна почта — один период: метка «+» и точки в Gmail новой почты не делают', async () => {
  assert.equal(mailboxKey('A.sel+1@Gmail.com'), 'asel@gmail.com');
  assert.equal(mailboxKey('asel@googlemail.com'), 'asel@gmail.com');
  assert.equal(mailboxKey('a.sel+x@example.com'), 'a.sel@example.com');
  const h = setup({
    emails: { u1: 'asel@gmail.com', u2: 'a.s.e.l+two@gmail.com', u3: 'marat@gmail.com' },
  });
  await h.desk.start('u1');
  assert.equal(h.desk.view('u2').state, 'unavailable');
  assert.equal(h.desk.view('u3').state, 'available');
});

test('модели в пробный период платит сервис: бесплатные пределы создания, анализы до $1, общий пул', async () => {
  const h = setup();
  await h.desk.start('u1');
  const allowance = new BuildAllowance({
    counters: () => counters,
    tierOf: (id) => h.tiers.tierOf(id),
    onTrial: (id) => h.tiers.onTrial(id),
    now: () => new Date(h.at()),
  });
  const counters = new MemoryCounterStore();
  const status = await allowance.status('u1');
  assert.equal(status.month.limitCredits, 1_500, 'лимит создания — как без тарифа');
  assert.ok(status.day, 'и суточный тоже');
  assert.equal(allowance.onServiceMoney('u1'), true);
  assert.equal((await allowance.analysisStatus('u1'))!.limitUsd, 1);
  assert.equal((await allowance.reserveAnalysis('u1', 0.9)).ok, true);
  assert.equal((await allowance.reserveAnalysis('u1', 0.2)).ok, false);

  await h.tiers.set('u1', 'start', 'admin');
  assert.equal((await allowance.status('u1')).month.limitCredits, 2_000);
  assert.equal((await allowance.analysisStatus('u1'))!.limitUsd, 5);
  assert.equal(allowance.onServiceMoney('u1'), false);

  const spend: SpendSource = {
    spendSince: () => 0,
    serviceSpendSince: () => 0,
    spendByUserSince: () => new Map([['trial-user', 31]]),
  };
  const guard = new CostGuard(
    () => ({ accountDailyUsd: 0, freeDailyUsd: 30, serviceDailyUsd: 0 }),
    () => START,
    () => false,
  );
  assert.equal(guard.check(spend, 'trial-user')?.scope, 'free');
});

test('сообщения: за два дня и когда закончился, по одному разу; выбрал тариф — молчим', async () => {
  const h = setup({ emails: { u2: 'marat@example.com' } });
  await h.desk.start('u1');
  await h.desk.start('u2');
  await h.tiers.set('u2', 'start', 'admin');
  const counters = new MemoryCounterStore();
  const sent: Array<{ userId: string; subject: string; text: string }> = [];
  let works = true;
  const sweep = () =>
    sendTrialReminders({
      trials: () => h.trials.all(),
      paidTierOf: (id) => h.tiers.paidTierOf(id),
      tellOwner: async (userId, subject, text) => {
        if (works) sent.push({ userId, subject, text });
        return works;
      },
      claims: () => counters,
      siteUrl: () => 'https://ketner.test',
      now: h.at,
    });
  assert.deepEqual(await sweep(), []);
  h.go(5 * DAY);
  works = false;
  assert.deepEqual(await sweep(), [], 'не ушло — попробуем снова');
  works = true;
  assert.deepEqual(await sweep(), ['trial-ending:u1']);
  assert.deepEqual(await sweep(), []);
  h.go(7 * DAY + 1);
  assert.deepEqual(await sweep(), ['trial-ended:u1']);
  assert.deepEqual(await sweep(), []);
  assert.deepEqual(
    sent.map((item) => item.userId),
    ['u1', 'u1'],
  );
  assert.match(sent[0]!.text, /https:\/\/ketner\.test\/settings\/billing/);
  assert.match(sent[0]!.text, /списаний не будет/);

  // Сервер лежал неделю: «закончился» задним числом не шлём.
  const late = setup();
  await late.desk.start('u1');
  late.go(20 * DAY);
  const none = await sendTrialReminders({
    trials: () => late.trials.all(),
    paidTierOf: () => null,
    tellOwner: async () => true,
    claims: () => new MemoryCounterStore(),
    siteUrl: () => '',
    now: late.at,
  });
  assert.deepEqual(none, []);
  for (const kind of ['ending', 'ended'] as const)
    assert.ok(trialMessage(kind, 'https://x').subject.length > 0);
});

test('удаление аккаунта стирает отметку о пробном периоде', async () => {
  const h = setup({ emails: { u2: 'marat@example.com' } });
  await h.desk.start('u1');
  await h.desk.start('u2');
  const registry = new AccountErasure();
  registerTrialErasure(registry, h.trials.store);
  const preview = await registry.preview('u1');
  assert.equal(preview.steps.find(({ name }) => name === TRIAL_ERASURE_STEP)!.items[0]!.count, 1);
  const report = await registry.erase('u1');
  assert.equal(report.complete, true);
  assert.equal(h.trials.get('u1'), null);
  assert.ok(h.trials.get('u2'));
});
