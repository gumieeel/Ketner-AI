import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { FormHookStore } from '../scenarios/form-hooks.js';
import {
  FormIntake,
  type FormIntakeDeps,
  REPEAT_WINDOW_MS,
  SAMPLE_MS,
} from '../scenarios/form-intake.js';
import type { ScenarioSpec } from '../scenarios/format.js';
import { createScenarioRuntime } from '../scenarios/runtime.js';
import { ScenarioStore } from '../scenarios/store.js';
import { openTestSql } from '../testing/sql.js';
import {
  FORM_BODY_BYTES,
  FORMS_PER_MINUTE,
  WRONG_PER_MINUTE,
  createFormIntakeRouter,
  type FormRoutesDeps,
} from './scenario-forms.js';
import { createScenariosRouter } from './scenarios.js';

/** Приём заявок по HTTP на настоящей базе: повторы, чужие адреса, потерянные сообщения. */

type TellOwner = ReturnType<typeof createScenarioRuntime>['tellOwner'];

const spec: ScenarioSpec = {
  schemaVersion: 1,
  name: 'Заявки с сайта',
  event: { type: 'form.submitted' },
  steps: [{ key: 'tell', do: 'owner.notify', include: ['event.name', 'event.contact'] }],
};
const lead = (tranid: string | null = '1:1', more: Record<string, string> = {}) => ({
  Name: 'Айгерим',
  Phone: '+77000000000',
  ...(tranid ? { tranid } : {}),
  formid: 'form1',
  ...more,
});

async function setup(t: test.TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  for (const letter of ['a', 'b']) {
    await sql.runner.query(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
      [`sol-${letter}`, `u-${letter}`],
    );
  }
  const store = new ScenarioStore(sql.runner);
  const hooks = new FormHookStore(sql.runner);
  const claims = new MemoryCounterStore();
  const state = {
    now: Date.parse('2026-12-24T10:00:00Z'),
    told: true,
    enabled: true,
    allowed: true,
    tellOwner: null as TellOwner | null,
  };
  const messages: string[] = [];
  const kicked: string[] = [];
  /** Что ушло в воронку продаж (skills/deal-sync.ts). */
  const submitted: Array<Parameters<NonNullable<FormIntakeDeps['submitted']>>[0]> = [];
  const deps: FormRoutesDeps = {
    hooks: () => hooks,
    enabledFor: () => state.enabled,
    agentExists: async (userId, agentId) => agentId === `sol-${userId.slice(2)}`,
    siteUrl: () => 'https://example.com',
    continueUrl: (userId, agentId) => (userId === 'u-a' ? `https://t.me/${agentId}` : null),
    now: () => state.now,
    intake: new FormIntake({
      hooks: () => hooks,
      store: () => store,
      claims: () => claims,
      kick: async (id) => kicked.push(id),
      tellOwner: async (userId, subject, text) => {
        if (state.tellOwner) return state.tellOwner(userId, subject, text);
        if (state.told) messages.push(`${subject}\n${text}`);
        return state.told;
      },
      allowed: async () => state.allowed,
      submitted: async (input) => void submitted.push(input),
      now: () => state.now,
    }),
  };
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use('/api', createFormIntakeRouter(deps));
  app.use(
    '/api',
    createScenariosRouter({
      enabledFor: () => state.enabled,
      gateway: () => ({ stream: async () => assert.fail('модель не нужна') }),
      solutions: () => null,
      callerOf: () => null,
      forms: deps,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, user = 'u-a') => {
    const response = await fetch(`${origin}/api/scenarios/forms${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-user': user },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  /** Как Tilda: поля формы, без входа. */
  const submit = async (address: string, fields: Record<string, string>) =>
    (
      await fetch(address.replace('https://example.com', origin), {
        method: 'POST',
        body: new URLSearchParams(fields),
      })
    ).status;
  const create = async () => {
    const made = await call('POST', '', { agentId: 'sol-a' });
    assert.equal(made.status, 201);
    return made.body as { form: { id: string; status: string }; address: string };
  };
  const active = async () => {
    const made = await store.create({
      userId: 'u-a',
      agentId: 'sol-a',
      spec,
      source: 'starter',
      createdBy: 'starter',
    });
    await store.trialPassed('u-a', made.id, 1);
    await store.enable('u-a', made.id, made.version, 1);
    return made.id;
  };
  const runs = () =>
    sql.runner.query<{ data: Record<string, unknown> }>(`SELECT data FROM scenario_runs`);
  return { sql, state, messages, kicked, submitted, call, submit, create, active, runs };
}

test('заявка: запуск записан до ответа, повтор Tilda второго не создаёт', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.active();
  const { form, address } = await env.create();
  assert.equal(form.status, 'waiting');
  const statuses = await Promise.all([1, 2, 3].map(() => env.submit(address, lead())));
  assert.deepEqual(statuses, [200, 200, 200]);
  assert.deepEqual(
    (await env.runs()).map((run) => run.data),
    [{ 'event.name': 'Айгерим', 'event.contact': '+77000000000' }],
  );
  assert.equal(env.kicked.length, 1);
  assert.deepEqual(env.messages, [], 'сценарий работает — отдельного сообщения нет');
  assert.equal(await env.submit(address, lead('1:2')), 200);
  assert.equal((await env.runs()).length, 2);
  const [connected] = (await env.call('GET', '')).body.forms;
  assert.equal(connected.status, 'connected');
  assert.equal(connected.continueUrl, 'https://t.me/sol-a');
});

test('без номера заявки: то же содержимое рядом — повтор, позже — новая', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.active();
  const { address } = await env.create();
  env.state.now = REPEAT_WINDOW_MS * 1_000 - 1_000;
  await env.submit(address, lead(null));
  // Граница окна: ключ другой, но это всё ещё повтор.
  env.state.now += 2_000;
  await env.submit(address, lead(null));
  assert.equal((await env.runs()).length, 1);
  env.state.now += 3 * REPEAT_WINDOW_MS;
  await env.submit(address, lead(null));
  assert.equal((await env.runs()).length, 2);
});

test('сценария нет: заявка целиком у владельца, один раз; не дошло — Tilda пришлёт ещё', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { address } = await env.create();
  env.state.told = false;
  assert.equal(await env.submit(address, lead('1:1', { Услуга: 'Маникюр' })), 503);
  assert.equal((await env.call('GET', '')).body.forms[0].status, 'waiting');
  env.state.told = true;
  assert.equal(await env.submit(address, lead('1:1', { Услуга: 'Маникюр' })), 200);
  assert.equal(await env.submit(address, lead('1:1', { Услуга: 'Маникюр' })), 200);
  // Не дошла владельцу — и в воронку не попала; повтор приходит с тем же ключом.
  assert.equal(env.submitted.length, 2);
  assert.equal(env.submitted[0]!.key, env.submitted[1]!.key);
  assert.deepEqual(env.submitted[0]!.event, {
    name: 'Айгерим',
    contact: '+77000000000',
    question: 'Услуга: Маникюр',
  });
  assert.equal(env.messages.length, 1);
  assert.match(env.messages[0]!, /Айгерим[\s\S]*\+77000000000[\s\S]*Услуга: Маникюр/);
});

test('бесплатные действия кончились: сценарий не запускаем, заявка приходит целиком один раз', async (t) => {
  const env = await setup(t);
  if (!env) return;
  await env.active();
  const { address } = await env.create();
  assert.equal(await env.submit(address, lead('1:1')), 200);
  env.state.allowed = false;
  assert.equal(await env.submit(address, lead('1:1')), 200);
  assert.deepEqual(env.messages, [], 'повтор заявки, которую сценарий уже взял');
  assert.equal(await env.submit(address, lead('1:2')), 200);
  assert.equal(await env.submit(address, lead('1:2')), 200);
  assert.equal((await env.runs()).length, 1);
  assert.equal(env.messages.length, 1);
  assert.match(env.messages[0]!, /Айгерим[\s\S]*\+77000000000/);
});

test('сценария нет, номера заявки нет: повтор на границе окна не сообщает второй раз', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { address } = await env.create();
  env.state.now = REPEAT_WINDOW_MS * 1_000 - 1_000;
  env.state.told = false;
  assert.equal(await env.submit(address, lead(null)), 503);
  env.state.told = true;
  assert.equal(await env.submit(address, lead(null)), 200);
  env.state.now += 2_000;
  assert.equal(await env.submit(address, lead(null)), 200);
  assert.equal(env.messages.length, 1);
});

test('сценария нет: чужая разметка из формы доходит в Telegram текстом', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const html: string[] = [];
  const runtime = createScenarioRuntime({
    store: () => null,
    enabled: () => true,
    siteUrl: () => 'https://example.com',
    sheets: { withSheet: async () => assert.fail('таблица не нужна') },
    notice: {
      ownerEmail: () => null,
      telegram: {
        canNotify: () => true,
        notifyOwner: async (_userId, message) => html.push(message),
      },
      log: () => undefined,
    },
  });
  env.state.tellOwner = runtime.tellOwner;
  const { address } = await env.create();
  const hostile = `<a href="https://evil.example">x</a> 1 < 2`;
  assert.equal(
    await env.submit(address, lead('1:1', { Name: hostile, '<b>Услуга': hostile })),
    200,
  );
  assert.equal(html.length, 1);
  assert.equal(html[0]!.split('&#60;a href=').length, 3, 'имя и своё поле');
  assert.ok(html[0]!.includes('1 &#60; 2'));
  assert.ok(html[0]!.includes('&#60;b&#62;Услуга'), 'название поля — тоже чужой текст');
  assert.doesNotMatch(html[0]!.replace(/^<b>[^<]*<\/b>/, ''), /[<>]/);
});

test('адрес: неверный, заменённый и чужой не принимают; в базе и списке секрета нет', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { form, address } = await env.create();
  const secret = address.split('/').at(-1)!;
  const stored = JSON.stringify(await env.sql.runner.query(`SELECT * FROM inbound_hooks`));
  assert.ok(!stored.includes(secret));
  assert.ok(!JSON.stringify((await env.call('GET', '')).body).includes(secret));

  assert.equal(await env.submit(address.replace(secret, 'x'.repeat(43)), lead()), 404);
  assert.equal((await env.call('POST', `/${form.id}/rotate`, {}, 'u-b')).status, 404);
  const rotated = await env.call('POST', `/${form.id}/rotate`);
  assert.equal(await env.submit(address, lead()), 404, 'прежний адрес больше не работает');
  assert.equal(await env.submit(rotated.body.address, lead()), 200);

  assert.equal((await env.call('POST', '', { agentId: 'sol-b' })).status, 404);
  assert.deepEqual((await env.call('GET', '', undefined, 'u-b')).body.forms, []);
  assert.equal((await env.call('GET', `/${form.id}/sample`, undefined, 'u-b')).status, 404);
  const map = { fieldMap: { name: 'Name' } };
  assert.equal((await env.call('PUT', `/${form.id}/fields`, map, 'u-b')).status, 404);
  assert.equal((await env.call('DELETE', `/${form.id}`, undefined, 'u-b')).status, 404);
  assert.equal((await env.call('DELETE', `/${form.id}`)).status, 204);
  assert.equal(await env.submit(rotated.body.address, lead('1:3')), 404);
});

test('пример для пробы: что пришло и как поняли; владелец правит поля; через полчаса забыт', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { form, address } = await env.create();
  assert.equal(await env.submit(address, { test: 'test' }), 200, 'проверка адреса из Tilda');
  assert.equal((await env.call('GET', `/${form.id}/sample`)).body.sample, null);
  assert.deepEqual(env.messages, []);

  await env.submit(address, { Input_1: 'Тимур', Phone: '+77000000000' });
  const before = (await env.call('GET', `/${form.id}/sample`)).body.sample;
  assert.equal(before.event.name, undefined);
  const fixed = await env.call('PUT', `/${form.id}/fields`, {
    fieldMap: { name: 'Input_1', phone: 'Phone' },
  });
  assert.deepEqual(fixed.body.sample.event, { name: 'Тимур', contact: '+77000000000' });
  assert.equal((await env.call('PUT', `/${form.id}/fields`, { fieldMap: { x: 'y' } })).status, 400);
  // Следующая заявка карту владельца не меняет.
  await env.submit(address, { Name: 'x', Phone: '+77000000001', Input_1: 'Тимур' });
  const kept = (await env.call('GET', `/${form.id}/sample`)).body;
  assert.equal(kept.form.fieldMap.name, 'Input_1');
  env.state.now += SAMPLE_MS + 1;
  assert.equal((await env.call('GET', `/${form.id}/sample`)).body.sample, null);
});

test('пределы: размер, частота, перебор адресов; закрыто — 404', async (t) => {
  const env = await setup(t);
  if (!env) return;
  const { address } = await env.create();
  assert.equal(await env.submit(address, { Name: 'x'.repeat(FORM_BODY_BYTES) }), 413);
  assert.equal(await env.submit(address, { formid: '1' }), 400);
  env.state.now += 60_001;
  for (let n = 0; n < FORMS_PER_MINUTE; n += 1) await env.submit(address, { test: 'test' });
  assert.equal(await env.submit(address, lead()), 429);
  env.state.now += 60_001;
  env.state.enabled = false;
  assert.equal(await env.submit(address, lead()), 404);
  env.state.enabled = true;

  env.state.now += 60_001;
  const wrong = address.slice(0, -43) + 'x'.repeat(43);
  for (let n = 0; n < WRONG_PER_MINUTE; n += 1) await env.submit(wrong, lead());
  assert.equal(await env.submit(wrong, lead()), 429);
});
