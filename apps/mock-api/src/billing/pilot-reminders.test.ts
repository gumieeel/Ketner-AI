import assert from 'node:assert/strict';
import test from 'node:test';
import { DocStore } from '../store/doc-store.js';
import { readJson, startTestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import { config } from '../config.js';
import type { AuthSession } from '../types.js';
import { AccountTiers, parsePilotEnd, type AccountTier } from './account-tiers.js';
import { sendPilotReminders, type PilotReminderDeps } from './pilot-reminders.js';

// Пилоты (очередь L, docs/PILOTS.md): тариф с датой окончания и напоминания владельцу.

const DAY = 24 * 60 * 60_000;
const at = (iso: string) => new Date(iso);

function pilots(nowIso: string) {
  let now = at(nowIso);
  const tiers = new AccountTiers(new DocStore<AccountTier>('account_tiers'), () => now);
  return { tiers, setNow: (iso: string) => (now = at(iso)) };
}

test('дата окончания: тариф действует по этот день включительно (UTC), потом — «без тарифа»', async () => {
  const h = pilots('2026-12-20T12:00:00.000Z');
  await h.tiers.set('u1', 'growth', 'admin', 'пилот салона', '2026-12-20');
  await h.tiers.set('u2', 'start', 'admin');
  assert.equal(h.tiers.tierOf('u1'), 'growth');
  h.setNow('2026-12-20T23:59:59.000Z');
  assert.equal(h.tiers.tierOf('u1'), 'growth', 'последний день — ещё с тарифом');
  h.setNow('2026-12-21T00:00:00.000Z');
  assert.equal(h.tiers.tierOf('u1'), null, 'после — без тарифа');
  assert.equal(h.tiers.expired(h.tiers.get('u1')!), true);
  assert.equal(h.tiers.get('u1')?.endsAt, '2026-12-20', 'документ остаётся — /admin покажет конец');
  assert.equal(h.tiers.tierOf('u2'), 'start', 'тариф без срока не кончается');
  assert.deepEqual(
    h.tiers.pilots().map((doc) => doc.id),
    ['u1'],
  );
  // Продлили — снова с тарифом.
  await h.tiers.set('u1', 'growth', 'admin', undefined, '2027-01-20');
  assert.equal(h.tiers.tierOf('u1'), 'growth');
});

test('проверка даты: сегодня или позже, не дальше чем через год; пусто — без срока', () => {
  const now = at('2026-12-17T10:00:00.000Z');
  assert.deepEqual(parsePilotEnd(undefined, now), { ok: true, endsAt: null });
  assert.deepEqual(parsePilotEnd(null, now), { ok: true, endsAt: null });
  assert.deepEqual(parsePilotEnd('', now), { ok: true, endsAt: null });
  assert.deepEqual(parsePilotEnd('2026-12-17', now), { ok: true, endsAt: '2026-12-17' });
  assert.deepEqual(parsePilotEnd('2027-12-18', now), { ok: true, endsAt: '2027-12-18' });
  for (const bad of [
    '2026-12-16',
    '2027-12-19',
    '2026-02-30',
    '17.12.2026',
    '2026-1-5',
    20261217,
  ]) {
    assert.deepEqual(parsePilotEnd(bad, now), { ok: false }, String(bad));
  }
});

function reminderDeps(tiers: AccountTiers, nowIso: string, failSend = false) {
  const claims = new Set<string>();
  const messages: string[] = [];
  let now = at(nowIso).getTime();
  const deps: PilotReminderDeps = {
    tiers,
    users: {
      findById: (id) =>
        id === 'u1' ? { email: 'owner@example.com', name: 'Салон <b>«Роза»</b>' } : null,
    },
    send: async (html) => {
      if (failSend) throw new Error('telegram down');
      messages.push(html);
    },
    claim: async (key) => (claims.has(key) ? false : (claims.add(key), true)),
    release: async (key) => void claims.delete(key),
    now: () => now,
  };
  return { deps, claims, messages, setNow: (iso: string) => (now = at(iso).getTime()) };
}

test('напоминание за 3 дня — один раз; в день после конца — «закончился»; старые — молчат', async () => {
  const h = pilots('2026-12-01T00:00:00.000Z');
  await h.tiers.set('u1', 'growth', 'admin', undefined, '2026-12-20');
  await h.tiers.set('u9', 'start', 'admin', undefined, '2026-11-01');
  const r = reminderDeps(h.tiers, '2026-12-17T00:00:01.000Z');

  assert.deepEqual(await sendPilotReminders(r.deps), [], 'за 4 дня — рано');
  r.setNow('2026-12-18T09:00:00.000Z');
  assert.deepEqual(await sendPilotReminders(r.deps), ['pilot-reminder:u1:2026-12-20']);
  assert.match(r.messages[0]!, /Пилот заканчивается/);
  assert.match(r.messages[0]!, /до 20\.12\.2026 включительно \(осталось 3 дн\.\)/);
  // Имя из профиля — текст, а не разметка.
  assert.match(r.messages[0]!, /Салон &#60;b&#62;«Роза»&#60;\/b&#62; \(owner@example\.com\)/);
  assert.doesNotMatch(r.messages[0]!, /<b>«Роза»/);

  r.setNow('2026-12-19T09:00:00.000Z');
  assert.deepEqual(await sendPilotReminders(r.deps), [], 'второй раз за ту же дату — нет');

  r.setNow('2026-12-21T01:00:00.000Z');
  assert.deepEqual(await sendPilotReminders(r.deps), ['pilot-ended:u1:2026-12-20']);
  assert.match(r.messages[1]!, /Пилот закончился/);
  assert.match(r.messages[1]!, /Теперь аккаунт без тарифа/);
  assert.equal(r.messages.length, 2, 'пилот u9 закончился давно — без напоминаний задним числом');

  // Продлили — новая дата, новое напоминание.
  await h.tiers.set('u1', 'growth', 'admin', undefined, '2027-01-10');
  r.setNow(new Date(Date.parse('2027-01-11T00:00:00.000Z') - 2 * DAY).toISOString());
  assert.deepEqual(await sendPilotReminders(r.deps), ['pilot-reminder:u1:2027-01-10']);
});

test('пилот закончился при оплаченной подписке — в тексте тариф подписки', async () => {
  const h = pilots('2026-12-01T00:00:00.000Z');
  const withSubscription = new AccountTiers(h.tiers.store, () => at('2026-12-21T01:00:00.000Z'), {
    tierOf: (userId) => (userId === 'u1' ? 'business' : null),
  });
  await withSubscription.set('u1', 'growth', 'admin', undefined, '2026-12-20');
  const r = reminderDeps(withSubscription, '2026-12-21T01:00:00.000Z');
  assert.deepEqual(await sendPilotReminders(r.deps), ['pilot-ended:u1:2026-12-20']);
  assert.match(r.messages[0]!, /Теперь действует тариф Business по оплаченной подписке/);
  assert.doesNotMatch(r.messages[0]!, /без тарифа/);
});

test('не ушло — отметка снята, следующий обход пробует снова', async () => {
  const h = pilots('2026-12-01T00:00:00.000Z');
  await h.tiers.set('u1', 'scale', 'admin', undefined, '2026-12-20');
  const failing = reminderDeps(h.tiers, '2026-12-19T00:00:00.000Z', true);
  assert.deepEqual(await sendPilotReminders(failing.deps), []);
  assert.equal(failing.claims.size, 0);
});

test('/admin: дата окончания в тарифе, неверная дата — 400, «Пилоты» — список с днями', async (t) => {
  const store = new DocStore<AccountTier>('account_tiers');
  const server = await startTestServer({}, { accountTiers: new AccountTiers(store) });
  t.after(() => server.close());
  const session = await readJson<AuthSession>(
    await signupAndVerify(server.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `pilot-${Date.now()}@example.com`,
        password: 'password123',
        name: 'Pilot',
      }),
    }),
  );
  const admin = { 'x-admin-key': config.adminApiKey, 'Content-Type': 'application/json' };
  const url = `${server.baseUrl}/api/admin/users/${session.user.id}/tier`;
  const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

  const past = await fetch(url, {
    method: 'PUT',
    headers: admin,
    body: JSON.stringify({ tier: 'growth', endsAt: day(-1) }),
  });
  assert.equal(past.status, 400);
  assert.equal(((await past.json()) as { error: { code: string } }).error.code, 'invalid_end_date');

  const set = await fetch(url, {
    method: 'PUT',
    headers: admin,
    body: JSON.stringify({ tier: 'growth', endsAt: day(10), note: 'пилот' }),
  });
  assert.equal(set.status, 200);
  const card = (await readJson<{ tier: { tier: string; endsAt: string; expired: boolean } }>(set))
    .tier;
  assert.equal(card.tier, 'growth');
  assert.equal(card.endsAt, day(10));
  assert.equal(card.expired, false);

  const list = await readJson<{
    pilots: { userId: string; email: string; tier: string; daysLeft: number; expired: boolean }[];
  }>(await fetch(`${server.baseUrl}/api/admin/pilots`, { headers: admin }));
  assert.equal(list.pilots.length, 1);
  assert.equal(list.pilots[0]!.userId, session.user.id);
  assert.equal(list.pilots[0]!.email, session.user.email);
  assert.ok(list.pilots[0]!.daysLeft >= 10 && list.pilots[0]!.daysLeft <= 11);

  // Без даты — тариф без срока, из «Пилотов» уходит.
  await fetch(url, { method: 'PUT', headers: admin, body: JSON.stringify({ tier: 'growth' }) });
  const after = await readJson<{ pilots: unknown[] }>(
    await fetch(`${server.baseUrl}/api/admin/pilots`, { headers: admin }),
  );
  assert.equal(after.pilots.length, 0);

  // Только администратору.
  const user = await fetch(`${server.baseUrl}/api/admin/pilots`, {
    headers: { Authorization: `Bearer ${session.token}` },
  });
  assert.equal(user.status, 403);
});
