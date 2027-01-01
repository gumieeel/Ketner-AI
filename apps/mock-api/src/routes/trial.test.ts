import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountTiers, type AccountTier } from '../billing/account-tiers.js';
import { setTierEnforcedForTests } from '../billing/tier-usage.js';
import { AccountTrials, type AccountTrial, type TrialView } from '../billing/trials.js';
import { DocStore } from '../store/doc-store.js';
import { readJson, startTestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';

/** Пробный период на сервере, собранном как в production: тариф открывается и закрывается везде. */

setTierEnforcedForTests(true);

type Reply = { trial: TrialView; sections: boolean };

test('пробный период: условия гостю, начало, разделы на тарифе, конец, второй раз — отказ', async (t) => {
  const before = process.env.SKILLS;
  process.env.SKILLS = 'on';
  let at = Date.now();
  const now = () => new Date(at);
  const trials = new AccountTrials(new DocStore<AccountTrial>('account_trials_route_test'), now);
  const tiers = new AccountTiers(
    new DocStore<AccountTier>('account_tiers_trial_test'),
    now,
    null,
    trials,
  );
  const server = await startTestServer({}, { accountTiers: tiers });
  t.after(() => {
    if (before === undefined) delete process.env.SKILLS;
    else process.env.SKILLS = before;
    return server.close();
  });
  const guest = await readJson<Reply>(await fetch(`${server.baseUrl}/api/trial`));
  assert.equal(guest.trial.state as string, 'login_required');
  assert.equal(guest.trial.days, 7);
  assert.equal(guest.sections, true);
  assert.equal((await fetch(`${server.baseUrl}/api/trial`, { method: 'POST' })).status, 401);

  const session = await readJson<AuthSession>(
    await signupAndVerify(server.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `trial-${Date.now()}@example.com`,
        password: 'password123',
        name: 'Owner',
      }),
    }),
  );
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(`${server.baseUrl}/api${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const plan = async () => (await readJson<{ full: boolean }>(await call('/skills/plan'))).full;

  assert.equal((await readJson<Reply>(await call('/trial'))).trial.state, 'available');
  assert.equal(await plan(), false);
  const refused = await call('/stock', 'POST', { name: 'Шампунь', unit: 'шт' });
  assert.equal(refused.status, 403);
  const { error } = (await refused.json()) as { error: { code: string; message: string } };
  assert.equal(error.code, 'tier_required');
  assert.match(error.message, /Первые 7 дней — бесплатно/);

  const started = await call('/trial', 'POST');
  assert.equal(started.status, 201);
  assert.equal((await readJson<Reply>(started)).trial.state, 'active');
  assert.equal((await call('/trial', 'POST')).status, 200, 'повтор — тот же период');
  assert.equal(await plan(), true);
  const subscription = await readJson<{ tier: string; source: string }>(
    await call('/payments/subscription'),
  );
  assert.deepEqual([subscription.tier, subscription.source], ['start', 'trial']);

  at += 7 * 86_400_000;
  assert.equal((await readJson<Reply>(await call('/trial'))).trial.state, 'ended');
  assert.equal(await plan(), false);
  const again = await call('/trial', 'POST');
  assert.equal(again.status, 409);
  const late = await call('/stock', 'POST', { name: 'Шампунь', unit: 'шт' });
  assert.doesNotMatch(
    ((await late.json()) as { error: { message: string } }).error.message,
    /бесплатно/,
  );
});
