import assert from 'node:assert/strict';
import test from 'node:test';
import type { Solution } from '../builder/types.js';
import { AccountTiers, type AccountTier } from '../billing/account-tiers.js';
import { setTierEnforcedForTests } from '../billing/tier-usage.js';
import { createGoogleTemplatesStateStore } from '../n8n/google-state-store.js';
import {
  GMAIL_TEMPLATE_ENABLED,
  GOOGLE_TEMPLATES_ENABLED,
  gmailTemplateEnabledFor,
  googleTemplatesEnabledFor,
  setGmailTemplatePilotForTests,
  setGoogleTemplatesForTests,
  setGoogleTemplatesPilotForTests,
  setTemplateApprovalReadyForTests,
} from '../n8n/google-switch.js';
import { GOOGLE_CALENDAR_SCOPE, GOOGLE_GMAIL_SEND_SCOPE } from '../n8n/google-oauth.js';
import { createNotionStateStore } from '../n8n/notion-state-store.js';
import {
  setN8nSchemaReadyForTests,
  setN8nTemplatesForTests,
  setN8nTemplatesPilotForTests,
} from '../n8n/switch.js';
import { DocStore } from '../store/doc-store.js';
import { FAKE_NOTION_SETTINGS } from '../testing/fake-notion.js';
import { FAKE_TEMPLATES_SETTINGS, FULL_SCOPE } from '../testing/fake-google-templates.js';
import { createN8nTemplatesHarness } from '../testing/n8n-templates.js';
import { readJson, startTestServer, type TestServer } from '../testing/server.js';
import { signupAndVerify } from '../testing/signup.js';
import type { AuthSession } from '../types.js';

/**
 * Подключение Google для шаблонов и «Заявка → Google Календарь» через API кабинета (шаг 7b-2):
 * поток как у Notion; одно место в тарифе на аккаунт Google; в ответах нет токенов, id объектов
 * n8n, адресов и секретов вебхуков. В коде раздел открыт всем; здесь он выключен для всех, и
 * доступ дают списки пилота — так проверяется закрытое состояние. Подключение просит Календарь,
 * Gmail — отдельный шаг для пилота Gmail (N8N_GOOGLE_TEMPLATES, 1.4).
 */

setTierEnforcedForTests(false);
setN8nTemplatesForTests(true);
setN8nSchemaReadyForTests(true);
setGoogleTemplatesForTests(false);

interface Card {
  available: boolean;
  connected: boolean;
  status: string | null;
  email: string | null;
  grants: { calendar: boolean; gmail: boolean };
  tier: null | {
    active: boolean;
    servicesUsed: number;
    servicesLimit: number;
    templatesCounted: boolean;
  };
}

async function setup(
  t: test.TestContext,
  options: { settings?: boolean; tiers?: AccountTiers } = {},
) {
  const h = createN8nTemplatesHarness(Date.now());
  h.connections.setDbDriver({ upsert: async () => {}, remove: async () => {} });
  const states = createGoogleTemplatesStateStore(
    new DocStore(`google_templates_route_test_${Math.random()}`),
  );
  const originalWarn = console.warn;
  console.warn = () => {};
  const server = await startTestServer(
    {},
    {
      n8nConnections: {
        store: h.connections,
        states: createNotionStateStore(new DocStore('notion_oauth_google_route_test')),
        connections: h.notionConnections,
        settings: () => FAKE_NOTION_SETTINGS,
        n8nConfigured: () => true,
        fetchImpl: h.fetchImpl,
        templates: { store: h.deployments, service: h.service, delivery: h.delivery },
      },
      googleTemplates: {
        states,
        connections: h.googleConnections,
        settings: () => (options.settings === false ? null : FAKE_TEMPLATES_SETTINGS),
        n8nConfigured: () => true,
        fetchImpl: h.fetchImpl,
      },
      ...(options.tiers ? { accountTiers: options.tiers } : {}),
    },
  );
  t.after(async () => {
    console.warn = originalWarn;
    setGoogleTemplatesPilotForTests(null);
    setGmailTemplatePilotForTests(null);
    setN8nTemplatesPilotForTests(null);
    await server.close();
  });
  return { server, h, states };
}

const pilots: string[] = [];
const gmailPilots: string[] = [];
async function signup(
  server: TestServer,
  name: string,
  pilot = true,
  gmail = false,
): Promise<AuthSession> {
  const session = await readJson<AuthSession>(
    await signupAndVerify(server.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
        password: 'password123',
        name,
      }),
    }),
  );
  if (pilot) pilots.push(session.user.id);
  if (gmail) gmailPilots.push(session.user.id);
  setGoogleTemplatesPilotForTests([...pilots]);
  setGmailTemplatePilotForTests([...gmailPilots]);
  return session;
}

function call(
  server: TestServer,
  session: AuthSession | null,
  method: string,
  path: string,
  body?: unknown,
) {
  return fetch(`${server.baseUrl}/api/integrations/google-templates${path}`, {
    method,
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Начать подключение и пройти колбэк: код и state из фрагмента адреса возврата. */
async function startAndCallback(
  server: TestServer,
  session: AuthSession,
  code = 'code-1',
  body: Record<string, unknown> = {},
) {
  const start = await call(server, session, 'POST', '/start', { returnTo: '/solutions', ...body });
  assert.equal(start.status, 200);
  const url = new URL((await readJson<{ url: string }>(start)).url);
  const state = url.searchParams.get('state')!;
  const callback = await call(
    server,
    null,
    'GET',
    `/callback?state=${encodeURIComponent(state)}&code=${code}`,
  );
  assert.equal(callback.status, 302);
  const fragment = new URLSearchParams(new URL(callback.headers.get('location')!).hash.slice(1));
  return { code: fragment.get('gt_code'), state: fragment.get('gt_state'), url };
}

test('в коде Google и Календарь открыты всем, Gmail — только пилоту Gmail', () => {
  assert.equal(GOOGLE_TEMPLATES_ENABLED, true);
  assert.equal(GMAIL_TEMPLATE_ENABLED, false);
  setGoogleTemplatesForTests(null);
  setGmailTemplatePilotForTests(null);
  assert.equal(googleTemplatesEnabledFor('c4b78d88-6aee-4183-bd19-33a40e9ffece'), true);
  assert.equal(googleTemplatesEnabledFor('someone-else'), true);
  assert.equal(gmailTemplateEnabledFor('c4b78d88-6aee-4183-bd19-33a40e9ffece'), true);
  assert.equal(gmailTemplateEnabledFor('someone-else'), false);
  // Google выключен для всех — Gmail закрыт и пилоту Gmail.
  setGoogleTemplatesForTests(false);
  setGoogleTemplatesPilotForTests([]);
  assert.equal(gmailTemplateEnabledFor('c4b78d88-6aee-4183-bd19-33a40e9ffece'), false);
  setGoogleTemplatesPilotForTests(null);
});

test('не пилоту и без настроек — 503 на все адреса', async (t) => {
  const options: { settings?: boolean } = {};
  const { server } = await setup(t, options);
  const stranger = await signup(server, 'stranger', false);
  for (const [method, path] of [
    ['GET', ''],
    ['POST', '/start'],
    ['POST', '/confirm'],
    ['GET', '/templates'],
    ['PUT', '/templates/sol-1/lead_to_google_calendar'],
    ['GET', '/deliveries?leadIds=l1'],
    ['POST', '/backfill'],
  ] as const) {
    const response = await call(server, stranger, method, path, method === 'GET' ? undefined : {});
    assert.equal(response.status, 503, `${method} ${path}`);
  }
  const pilot = await signup(server, 'pilot');
  assert.equal((await call(server, pilot, 'GET', '')).status, 200);
  options.settings = false;
  assert.equal((await call(server, pilot, 'GET', '')).status, 503);
});

test('подключение → календарь у агента → заявка в Календаре → отключение; без секретов в ответах', async (t) => {
  const { server, h } = await setup(t);
  const owner = await signup(server, 'anna');
  const userId = owner.user.id;
  h.solutions.set('sol-anna', {
    id: 'sol-anna',
    ownerId: userId,
    name: 'Агент',
  } as unknown as Solution);

  const flow = await startAndCallback(server, owner);
  // state одноразов и привязан к аккаунту.
  const other = await signup(server, 'other');
  assert.equal((await call(server, other, 'POST', '/confirm', flow)).status, 400);
  const flow2 = await startAndCallback(server, owner);
  const confirmed = await call(server, owner, 'POST', '/confirm', flow2);
  assert.equal(confirmed.status, 200);
  const card = await readJson<Card>(confirmed);
  assert.equal(card.connected, true);
  assert.equal(card.email, 'owner@example.com');
  assert.deepEqual(card.grants, { calendar: true, gmail: true });
  assert.equal((await call(server, owner, 'POST', '/confirm', flow2)).status, 400);

  // Шаблон Notion через этот адрес не включается; Google — через адрес Notion тоже.
  assert.equal(
    (await call(server, owner, 'PUT', '/templates/sol-anna/lead_to_notion', {})).status,
    404,
  );
  const enabled = await call(server, owner, 'PUT', '/templates/sol-anna/lead_to_google_calendar', {
    fields: { delayMinutes: 15, durationMinutes: 60 },
    language: 'en',
  });
  assert.equal(enabled.status, 200);
  const text = await enabled.text();
  assert.ok(!text.includes('n8nWorkflowId') && !text.includes('webhook') && !text.includes('ya29'));
  const deployment = JSON.parse(text) as { id: string; fields: Record<string, string> };
  assert.equal(deployment.fields.delayMinutes, '15');
  assert.equal(deployment.fields.durationMinutes, '60');
  assert.equal([...h.google.calendars.values()][0]?.summary, 'Ketner requests');
  const notionPut = await fetch(
    `${server.baseUrl}/api/integrations/notion/templates/sol-anna/lead_to_google_calendar`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
      body: '{}',
    },
  );
  assert.equal(notionPut.status, 404);

  const list = await readJson<{ templates: { id: string }[] }>(
    await call(server, owner, 'GET', '/templates?solutionId=sol-anna'),
  );
  assert.deepEqual(
    list.templates.map((item) => item.id),
    [deployment.id],
  );

  const lead = await h.lead({ solutionId: 'sol-anna', ownerId: userId });
  const deliveries = await readJson<{
    deliveries: Record<string, { state: string }[]>;
    pending: number;
  }>(await call(server, owner, 'GET', `/deliveries?leadIds=${lead.id}`));
  assert.equal(deliveries.deliveries[lead.id]?.[0]?.state, 'sent');
  assert.equal(deliveries.pending, 0);

  const off = await call(server, owner, 'DELETE', '/connection');
  assert.equal((await readJson<Card>(off)).status, 'disconnected');
  assert.equal(h.n8n.credentials.size, 0);
  assert.equal(h.n8n.workflows.size, 0);
  assert.ok(h.google.revoked.includes('1//refresh-1'));
});

test('раздел выключили, а Google подключён: карточка и отключение — можно, остальное — 503', async (t) => {
  const options: { settings?: boolean } = {};
  const { server, h } = await setup(t, options);
  const owner = await signup(server, 'emergency');
  await call(server, owner, 'POST', '/confirm', await startAndCallback(server, owner));
  options.settings = false;
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.available, false);
  assert.equal(card.connected, true);
  assert.equal((await call(server, owner, 'POST', '/start', {})).status, 503);
  const off = await call(server, owner, 'DELETE', '/connection');
  assert.equal((await readJson<Card>(off)).status, 'disconnected');
  assert.equal(h.n8n.credentials.size, 0);
});

test('тариф: аккаунт Google только для записей места не занимает; первый шаблон Google — занимает', async (t) => {
  setTierEnforcedForTests(true);
  t.after(() => setTierEnforcedForTests(false));
  const tiers = new AccountTiers(new DocStore<AccountTier>(`account_tiers_gt_${Math.random()}`));
  const { server, h } = await setup(t, { tiers });
  const owner = await signup(server, 'seats');
  h.solutions.set('sol-seats', {
    id: 'sol-seats',
    ownerId: owner.user.id,
    name: 'Агент',
  } as unknown as Solution);

  // Без тарифа подключить нельзя даже «только для записей».
  const noTier = await call(server, owner, 'POST', '/start', {});
  assert.equal(noTier.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(noTier)).error.code, 'tier_required');

  await tiers.set(owner.user.id, 'start', 'admin');
  // Таблица на аккаунте 1 — единственное место Start занято.
  await server.googleConnectionStore.connect({
    userId: owner.user.id,
    googleSub: 'google-sub-1',
    googleEmail: 'owner@example.com',
    scopes: ['openid'],
    refreshToken: '1//sheets',
    spreadsheet: { id: 'sheet-1', url: 'https://docs.google.com/spreadsheets/d/sheet-1' },
  });

  // Другой аккаунт Google для записей подключается: места он не занимает.
  h.google.grant = { ...h.google.grant, sub: 'google-sub-2', refreshToken: '1//refresh-2' };
  const bookingsOnly = await call(
    server,
    owner,
    'POST',
    '/confirm',
    await startAndCallback(server, owner),
  );
  assert.equal(bookingsOnly.status, 200);
  const bookingsCard = (await readJson<Card>(bookingsOnly)).tier;
  assert.equal(bookingsCard?.servicesUsed, 1);
  assert.equal(bookingsCard?.templatesCounted, false, 'кабинет знает: шаблону нужно место');
  assert.ok(!h.google.revoked.includes('1//refresh-2'));

  // Первый шаблон Google на нём — второе место: на Start его нет.
  const template = () =>
    call(server, owner, 'PUT', '/templates/sol-seats/lead_to_google_calendar', {
      fields: { delayMinutes: 15, durationMinutes: 60 },
    });
  const refused = await template();
  assert.equal(refused.status, 403);
  const body = await readJson<{
    error: { code: string; details: { used: number; limit: number } };
  }>(refused);
  assert.equal(body.error.code, 'service_limit');
  assert.deepEqual([body.error.details.used, body.error.details.limit], [1, 1]);
  assert.equal(h.deployments.listOf(owner.user.id).length, 0, 'шаблон не создан');

  // На Growth (2 места) — включается, и аккаунт 2 теперь занимает место.
  await tiers.set(owner.user.id, 'growth', 'admin');
  assert.equal((await template()).status, 200);
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.tier?.servicesUsed, 2);
  assert.equal(card.tier?.templatesCounted, true);
  // Тот же шаблон ещё раз (смена полей) — место уже занято им, отказа нет и на Start.
  await tiers.set(owner.user.id, 'start', 'admin');
  assert.equal((await template()).status, 200);
});

test('тариф: аккаунт шаблонов совпадает с аккаунтом Таблицы — шаблон Google не занимает второе место', async (t) => {
  setTierEnforcedForTests(true);
  t.after(() => setTierEnforcedForTests(false));
  const tiers = new AccountTiers(new DocStore<AccountTier>(`account_tiers_gt_${Math.random()}`));
  const { server, h } = await setup(t, { tiers });
  const owner = await signup(server, 'same-seat');
  h.solutions.set('sol-same', {
    id: 'sol-same',
    ownerId: owner.user.id,
    name: 'Агент',
  } as unknown as Solution);
  await tiers.set(owner.user.id, 'start', 'admin');
  await server.googleConnectionStore.connect({
    userId: owner.user.id,
    googleSub: 'google-sub-1',
    googleEmail: 'owner@example.com',
    scopes: ['openid'],
    refreshToken: '1//sheets',
    spreadsheet: { id: 'sheet-1', url: 'https://docs.google.com/spreadsheets/d/sheet-1' },
  });
  h.google.grant = { ...h.google.grant, sub: 'google-sub-1', refreshToken: '1//refresh-1' };
  const same = await call(server, owner, 'POST', '/confirm', await startAndCallback(server, owner));
  assert.equal(same.status, 200);
  const enabled = await call(server, owner, 'PUT', '/templates/sol-same/lead_to_google_calendar', {
    fields: { delayMinutes: 15, durationMinutes: 60 },
  });
  assert.equal(enabled.status, 200);
  const card = await readJson<Card>(await call(server, owner, 'GET', ''));
  assert.equal(card.tier?.servicesUsed, 1);
});

test('подключение просит только Календарь; «Разрешить Gmail» — только пилоту Gmail', async (t) => {
  const { server, h } = await setup(t);
  t.after(() => setTemplateApprovalReadyForTests(null));
  setTemplateApprovalReadyForTests(true);
  const owner = await signup(server, 'calendar-only');
  h.google.grant = { ...h.google.grant, scope: `openid email ${GOOGLE_CALENDAR_SCOPE}` };
  const flow = await startAndCallback(server, owner);
  assert.equal(flow.url.searchParams.get('scope'), `openid email ${GOOGLE_CALENDAR_SCOPE}`);
  assert.equal(flow.url.searchParams.get('include_granted_scopes'), 'false');
  assert.equal(flow.url.searchParams.get('login_hint'), null);
  const card = await readJson<Card & { gmailAvailable: boolean }>(
    await call(server, owner, 'POST', '/confirm', { code: flow.code, state: flow.state }),
  );
  assert.deepEqual(card.grants, { calendar: true, gmail: false });
  assert.equal(card.gmailAvailable, false, 'не в пилоте Gmail');
  const gmail = await call(server, owner, 'POST', '/start', {
    returnTo: '/solutions',
    gmail: true,
  });
  assert.equal(gmail.status, 503);
  assert.equal(
    (await readJson<{ error: { code: string } }>(gmail)).error.code,
    'gmail_unavailable',
  );
  // Повторное подключение без Gmail в прежнем согласии Gmail не просит.
  const again = await startAndCallback(server, owner);
  assert.equal(again.url.searchParams.get('scope'), `openid email ${GOOGLE_CALENDAR_SCOPE}`);
  assert.equal(again.url.searchParams.get('login_hint'), 'google-sub-1');
});

test('«Разрешить Gmail»: тот же аккаунт, новый токен в Ketner и n8n; отказ шага не трогает подключение', async (t) => {
  const { server, h } = await setup(t);
  t.after(() => setTemplateApprovalReadyForTests(null));
  setTemplateApprovalReadyForTests(true);
  const owner = await signup(server, 'gmail-step', true, true);
  const calendarOnly = `openid email ${GOOGLE_CALENDAR_SCOPE}`;
  h.google.grant = { ...h.google.grant, scope: calendarOnly, refreshToken: '1//refresh-cal' };
  const first = await startAndCallback(server, owner);
  const connected = await readJson<Card & { gmailAvailable: boolean }>(
    await call(server, owner, 'POST', '/confirm', { code: first.code, state: first.state }),
  );
  assert.deepEqual(connected.grants, { calendar: true, gmail: false });
  assert.equal(connected.gmailAvailable, true);
  const connection = h.connections.activeOf(owner.user.id, 'google')!;
  const credentialId = connection.n8nCredentialId!;

  const step = () => startAndCallback(server, owner, 'code-gmail', { gmail: true });
  const confirm = (flow: { code: string | null; state: string | null }) =>
    call(server, owner, 'POST', '/confirm', { code: flow.code, state: flow.state });

  // Адрес шага: оба разрешения явно, без include_granted_scopes, тот же аккаунт подсказкой.
  const unchecked = await step();
  assert.equal(
    unchecked.url.searchParams.get('scope'),
    `openid email ${GOOGLE_CALENDAR_SCOPE} ${GOOGLE_GMAIL_SEND_SCOPE}`,
  );
  assert.equal(unchecked.url.searchParams.get('include_granted_scopes'), 'false');
  assert.equal(unchecked.url.searchParams.get('login_hint'), 'google-sub-1');

  // Владелец снял галочку с Gmail: отказ, новый доступ не отзывается (отзыв снял бы Календарь),
  // подключение и токен прежние.
  h.google.grant = { ...h.google.grant, scope: calendarOnly, refreshToken: '1//refresh-no-gmail' };
  const refused = await confirm(unchecked);
  assert.equal(refused.status, 400);
  assert.equal(
    (await readJson<{ error: { code: string } }>(refused)).error.code,
    'google_missing_scope',
  );
  assert.deepEqual(h.google.revoked, []);
  assert.equal(h.connections.tokensOf(connection.id)?.refreshToken, '1//refresh-cal');
  assert.equal(h.connections.get(connection.id)?.scopes, calendarOnly);

  // Другой аккаунт на шаге Gmail: отказ, отзывается только новый доступ того аккаунта.
  h.google.grant = {
    ...h.google.grant,
    scope: FULL_SCOPE,
    sub: 'google-sub-2',
    refreshToken: '1//refresh-other',
  };
  const other = await confirm(await step());
  assert.equal(other.status, 409);
  assert.deepEqual(h.google.revoked, ['1//refresh-other']);
  assert.equal(h.connections.tokensOf(connection.id)?.refreshToken, '1//refresh-cal');

  // Оба отмечены: тот же аккаунт, новый refresh-токен в Ketner, новый access-токен и Gmail в n8n.
  h.google.grant = {
    ...h.google.grant,
    scope: FULL_SCOPE,
    sub: 'google-sub-1',
    refreshToken: '1//refresh-both',
  };
  const granted = await confirm(await step());
  assert.equal(granted.status, 200);
  const card = await readJson<Card & { granted?: string }>(granted);
  assert.equal(card.granted, 'gmail');
  assert.deepEqual(card.grants, { calendar: true, gmail: true });
  const after = h.connections.get(connection.id)!;
  assert.equal(after.id, connection.id);
  assert.equal(after.n8nCredentialId, credentialId);
  assert.equal(h.connections.tokensOf(connection.id)?.refreshToken, '1//refresh-both');
  const credential = h.n8n.credentials.get(credentialId)!;
  assert.equal(
    (credential.data as { scope: string }).scope,
    `${GOOGLE_CALENDAR_SCOPE} ${GOOGLE_GMAIL_SEND_SCOPE}`,
  );
  assert.ok(!JSON.stringify(credential.data).includes('1//refresh-both'));
  assert.equal(h.google.revoked.length, 1);

  // Повторное подключение, когда Gmail уже выдан, просит и Gmail — иначе шаблон его потерял бы.
  const reconnect = await startAndCallback(server, owner);
  assert.equal(
    reconnect.url.searchParams.get('scope'),
    `openid email ${GOOGLE_CALENDAR_SCOPE} ${GOOGLE_GMAIL_SEND_SCOPE}`,
  );
  // Без подключения шаг Gmail недоступен.
  await call(server, owner, 'DELETE', '/connection');
  const disconnected = await call(server, owner, 'POST', '/start', { gmail: true });
  assert.equal(disconnected.status, 409);
});

test('Gmail: показ письма → включение этим текстом; без 0019 — 503; чужой агент — 404', async (t) => {
  const { server, h } = await setup(t);
  t.after(() => setTemplateApprovalReadyForTests(null));
  const owner = await signup(server, 'vera', true, true);
  h.solutions.set('sol-vera', {
    id: 'sol-vera',
    ownerId: owner.user.id,
    name: 'Студия',
  } as unknown as Solution);
  const flow = await startAndCallback(server, owner);
  const opened = await readJson<Card & { gmailAvailable: boolean }>(
    await call(server, owner, 'POST', '/confirm', flow),
  );
  assert.equal(opened.gmailAvailable, true, '0019 в списке миграций');
  setTemplateApprovalReadyForTests(false);
  const card = await readJson<{ gmailAvailable: boolean }>(await call(server, owner, 'GET', ''));
  assert.equal(card.gmailAvailable, false, 'без 0019');

  const fields = { variant: 'detailed', signature: 'Вера, студия' };
  const previewPath = '/templates/sol-vera/lead_to_gmail_confirmation/preview';
  const preview = await readJson<{ subject: string; body: string; text: string }>(
    await call(server, owner, 'POST', previewPath, { fields, language: 'ru' }),
  );
  assert.equal(preview.subject, 'Студия: мы получили вашу заявку');
  assert.ok(preview.body.endsWith('\n\nВера, студия'));
  const put = (body: unknown) =>
    call(server, owner, 'PUT', '/templates/sol-vera/lead_to_gmail_confirmation', body);
  const closed = await put({ fields, language: 'ru', approvedText: preview.text });
  assert.equal(closed.status, 503);
  assert.equal(
    (await readJson<{ error: { code: string } }>(closed)).error.code,
    'gmail_unavailable',
  );

  setTemplateApprovalReadyForTests(true);
  const status = await readJson<{ gmailAvailable: boolean }>(await call(server, owner, 'GET', ''));
  assert.equal(status.gmailAvailable, true);
  const changed = await put({
    fields: { ...fields, variant: 'short' },
    language: 'ru',
    approvedText: preview.text,
  });
  assert.equal(changed.status, 409);
  assert.equal(
    (await readJson<{ error: { code: string } }>(changed)).error.code,
    'preview_changed',
  );
  const enabled = await put({ fields, language: 'ru', approvedText: preview.text });
  assert.equal(enabled.status, 200);
  const deployment = await readJson<{ id: string; status: string; fields: Record<string, string> }>(
    enabled,
  );
  assert.equal(deployment.status, 'active');
  assert.equal(deployment.fields.variant, 'detailed');

  const lead = await h.lead({
    solutionId: 'sol-vera',
    ownerId: owner.user.id,
    contact: 'kate@example.com',
  });
  const deliveries = await readJson<{ deliveries: Record<string, { state: string }[]> }>(
    await call(server, owner, 'GET', `/deliveries?leadIds=${lead.id}`),
  );
  assert.equal(deliveries.deliveries[lead.id]?.[0]?.state, 'sent');

  assert.equal(
    (
      await call(server, owner, 'POST', '/templates/sol-2/lead_to_gmail_confirmation/preview', {
        fields,
      })
    ).status,
    404,
  );
  assert.equal(
    (await call(server, owner, 'POST', '/templates/sol-vera/lead_to_google_calendar/preview', {}))
      .status,
    404,
  );
});
