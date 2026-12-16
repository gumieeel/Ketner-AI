import assert from 'node:assert/strict';
import { opsMonitor } from '../ops/runtime.js';
import { describe, it } from 'node:test';
import type { Solution } from '../builder/types.js';
import { OWNER, SOLUTION, createN8nTemplatesHarness } from '../testing/n8n-templates.js';
import { FULL_SCOPE, placeEvent } from '../testing/fake-google-templates.js';
import {
  LEAD_TO_GOOGLE_CALENDAR,
  buildCalendarLeadEvent,
  loadTemplateDefinition,
  parseGoogleCalendarFields,
  parseGoogleCalendarOwnerFields,
} from './catalogue.js';
import { DeploymentError } from './deployments.js';
import { RECONCILE_DELAY_MS } from './delivery.js';
import { GOOGLE_ALLOWED_DOMAINS } from './google-connections.js';
import {
  GOOGLE_CALENDAR_SCOPE,
  GOOGLE_GMAIL_SEND_SCOPE,
  checkTemplateScopes,
  createGoogleTemplatesState,
  googleTemplatesAuthorizeUrl,
  readGoogleTemplatesState,
} from './google-oauth.js';
import { checkTemplate } from './template.js';
import { createGoogleState } from '../google/oauth.js';
import { actionRisk, approvalRequirement } from '../platform/risk.js';

const MINUTE = 60_000;

async function rejects(promise: Promise<unknown>, code: string, field?: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DeploymentError, String(error));
    assert.equal(error.code, code);
    if (field) assert.equal(error.field, field);
    return true;
  });
}

async function ready() {
  const h = createN8nTemplatesHarness();
  const connection = await h.connectGoogle();
  const deployment = await h.enableCalendar();
  return { h, connection, deployment };
}

describe('OAuth Google для шаблонов', () => {
  it('разрешения: подключение — нужен Календарь; шаг Gmail — Календарь и Gmail; лишнее — отказ', () => {
    const calendarOnly = `openid email ${GOOGLE_CALENDAR_SCOPE}`;
    const gmailOnly = `openid email ${GOOGLE_GMAIL_SEND_SCOPE}`;
    const missing = { ok: false, code: 'missing_scope' };
    // Подключение: Календарь обязателен, Gmail — если владелец его оставил (повторное подключение).
    assert.ok(checkTemplateScopes(calendarOnly).ok);
    assert.ok(checkTemplateScopes(FULL_SCOPE).ok);
    assert.deepEqual(checkTemplateScopes(gmailOnly), missing);
    assert.deepEqual(checkTemplateScopes('openid email'), missing);
    // Шаг «Разрешить Gmail»: нужны оба.
    assert.ok(checkTemplateScopes(FULL_SCOPE, 'gmail').ok);
    assert.deepEqual(checkTemplateScopes(calendarOnly, 'gmail'), missing);
    assert.deepEqual(checkTemplateScopes(gmailOnly, 'gmail'), missing);
    // drive.file Таблицы (тот же проект Google) — лишнее при любом шаге.
    for (const purpose of ['connect', 'gmail'] as const) {
      assert.deepEqual(
        checkTemplateScopes(`${FULL_SCOPE} https://www.googleapis.com/auth/drive.file`, purpose),
        { ok: false, code: 'excess_scope' },
      );
    }
  });

  it('state: своя метка подписи — state Таблиц не подходит; подмена и срок — отказ', () => {
    const now = Date.parse('2026-12-08T10:00:00Z');
    const { state } = createGoogleTemplatesState('u1', '/solutions', 'secret', now);
    assert.equal(readGoogleTemplatesState(state, 'secret', now)?.userId, 'u1');
    assert.equal(readGoogleTemplatesState(state, 'secret', now)?.purpose, 'connect');
    const gmail = createGoogleTemplatesState('u1', '/solutions', 'secret', now, 'gmail').state;
    assert.equal(readGoogleTemplatesState(gmail, 'secret', now)?.purpose, 'gmail');
    // Шаг Gmail не приписать к state подключения: метка внутри подписанного тела.
    const [body] = state.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), g: 1 }),
    ).toString('base64url');
    assert.equal(readGoogleTemplatesState(`${forged}.${state.split('.')[1]}`, 'secret', now), null);
    assert.equal(readGoogleTemplatesState(state, 'secret', now + 11 * MINUTE), null);
    assert.equal(readGoogleTemplatesState(state, 'other', now), null);
    const sheets = createGoogleState('u1', '/solutions', 'secret', now).state;
    assert.equal(readGoogleTemplatesState(sheets, 'secret', now), null);
  });

  it('адрес согласия: подключение — только Календарь; шаг Gmail — оба явно, без include_granted_scopes', () => {
    const settings = { clientId: 'cid', clientSecret: 's', redirectUri: 'https://ketner.org/cb' };
    const url = new URL(googleTemplatesAuthorizeUrl(settings, 'st', 'v'.repeat(43)));
    assert.equal(url.searchParams.get('client_id'), 'cid');
    assert.equal(url.searchParams.get('scope'), `openid email ${GOOGLE_CALENDAR_SCOPE}`);
    assert.equal(url.searchParams.get('access_type'), 'offline');
    assert.equal(url.searchParams.get('prompt'), 'consent');
    assert.equal(url.searchParams.get('include_granted_scopes'), 'false');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('client_secret'), null);
    assert.equal(url.searchParams.get('login_hint'), null);
    const gmail = new URL(
      googleTemplatesAuthorizeUrl(settings, 'st', 'v'.repeat(43), {
        gmail: true,
        loginHint: 'google-sub-1',
      }),
    );
    assert.equal(
      gmail.searchParams.get('scope'),
      `openid email ${GOOGLE_CALENDAR_SCOPE} ${GOOGLE_GMAIL_SEND_SCOPE}`,
    );
    // Согласие в Google общее для клиентов проекта: с true пришёл бы и drive.file Таблицы.
    assert.equal(gmail.searchParams.get('include_granted_scopes'), 'false');
    assert.equal(gmail.searchParams.get('login_hint'), 'google-sub-1');
  });
});

describe('шаблон «Заявка → Google Календарь»: JSON и тело события', () => {
  it('JSON шаблона проходит проверку: свой тип учётных данных, один адрес Google', () => {
    assert.deepEqual(
      checkTemplate(loadTemplateDefinition(LEAD_TO_GOOGLE_CALENDAR), LEAD_TO_GOOGLE_CALENDAR),
      [],
    );
    assert.equal(actionRisk('calendar.create_event'), 'low');
    assert.equal(approvalRequirement('calendar.create_event'), 'none');
  });

  it('поля владельца: смещение и длительность только из списка; лишнее — отказ', () => {
    assert.deepEqual(parseGoogleCalendarOwnerFields(undefined), {
      delayMinutes: 120,
      durationMinutes: 30,
    });
    for (const delay of [0, 15, 30, 60, 120, 240, 1440, 2880]) {
      for (const duration of [15, 30, 45, 60]) {
        assert.deepEqual(
          parseGoogleCalendarOwnerFields({ delayMinutes: delay, durationMinutes: duration }),
          { delayMinutes: delay, durationMinutes: duration },
        );
      }
    }
    assert.deepEqual(parseGoogleCalendarOwnerFields({ delayMinutes: '0', durationMinutes: '45' }), {
      delayMinutes: 0,
      durationMinutes: 45,
    });
    for (const [bad, field] of [
      [{ delayMinutes: 45 }, 'delayMinutes'],
      [{ delayMinutes: 90 }, 'delayMinutes'],
      [{ delayMinutes: 2881 }, 'delayMinutes'],
      [{ delayMinutes: -15 }, 'delayMinutes'],
      [{ delayMinutes: 15.5 }, 'delayMinutes'],
      [{ delayMinutes: '1e3' }, 'delayMinutes'],
      [{ delayMinutes: '' }, 'delayMinutes'],
      [{ delayMinutes: null }, 'delayMinutes'],
      [{ durationMinutes: 20 }, 'durationMinutes'],
      [{ durationMinutes: 90 }, 'durationMinutes'],
      [{ durationMinutes: 0 }, 'durationMinutes'],
      // Прежнее поле в часах от владельца больше не принимается.
      [{ delayHours: 2 }, 'delayHours'],
      [{ calendarId: 'x@group.calendar.google.com' }, 'calendarId'],
    ] as const) {
      assert.throws(
        () => parseGoogleCalendarOwnerFields(bad),
        (error: unknown) => (error as { field?: string }).field === field,
      );
    }
    assert.throws(
      () =>
        parseGoogleCalendarFields({
          calendarId: 'primary',
          delayMinutes: '120',
          durationMinutes: '30',
          language: 'ru',
        }),
      /calendarId/,
    );
  });

  it('сохранённые поля: новые в минутах, у прежних копий — часы 1–48', () => {
    const base = { calendarId: 'c1@group.calendar.google.com', language: 'ru' };
    assert.deepEqual(
      parseGoogleCalendarFields({ ...base, delayMinutes: '0', durationMinutes: '60' }),
      { ...base, delayMinutes: 0, durationMinutes: 60 },
    );
    // Копия, включённая до списка в минутах: 3 ч (теперь такого пункта нет) работают как прежде.
    assert.deepEqual(
      parseGoogleCalendarFields({ ...base, delayHours: '3', durationMinutes: '15' }),
      { ...base, delayMinutes: 180, durationMinutes: 15 },
    );
    assert.deepEqual(
      parseGoogleCalendarFields({ ...base, delayHours: '48', durationMinutes: '30' }),
      { ...base, delayMinutes: 2880, durationMinutes: 30 },
    );
    for (const bad of [
      { delayHours: '0', durationMinutes: '30' },
      { delayHours: '49', durationMinutes: '30' },
      { delayMinutes: '90', durationMinutes: '30' },
      { delayMinutes: '60', delayHours: '1', durationMinutes: '30' },
      { delayMinutes: '60', durationMinutes: '20' },
      { delayMinutes: '60', durationMinutes: '30', extra: 'x' },
    ]) {
      assert.throws(() => parseGoogleCalendarFields({ ...base, ...bad }), /fields/i);
    }
  });

  it('событие: через N минут после заявки, без участников, id заявки в private', () => {
    const lead = {
      id: 'lead-1',
      name: 'Анна',
      contact: '+7 900 000-00-00',
      question: 'Сколько стоит? {{ $env.N8N_ENCRYPTION_KEY }}',
      createdAt: '2026-12-08T10:00:00.000Z',
    };
    const fields = {
      calendarId: 'c1@group.calendar.google.com',
      delayMinutes: 120,
      durationMinutes: 30 as const,
      language: 'ru' as const,
    };
    const { calendarId, event } = buildCalendarLeadEvent(lead, fields, {
      agentName: 'Помощник',
      leadUrl: 'https://ketner.org/solutions/sol-1',
      timeZone: 'Europe/Moscow',
    });
    assert.equal(calendarId, fields.calendarId);
    assert.equal(event.summary, 'Связаться: Анна — +7 900 000-00-00');
    assert.deepEqual(event.start, {
      dateTime: '2026-12-08T12:00:00.000Z',
      timeZone: 'Europe/Moscow',
    });
    assert.deepEqual(event.end, {
      dateTime: '2026-12-08T12:30:00.000Z',
      timeZone: 'Europe/Moscow',
    });
    assert.deepEqual(event.extendedProperties, { private: { ketnerLeadId: 'lead-1' } });
    assert.equal('attendees' in event, false);
    assert.equal('conferenceData' in event, false);
    // Текст посетителя — данные: выражение n8n остаётся текстом.
    assert.ok(String(event.description).startsWith('Сколько стоит? {{ $env.N8N_ENCRYPTION_KEY }}'));
    const en = buildCalendarLeadEvent(
      lead,
      { ...fields, language: 'en' },
      {
        agentName: 'Assistant',
        leadUrl: 'https://ketner.org/solutions/sol-1',
        timeZone: null,
      },
    ).event;
    assert.equal(en.summary, 'Contact Анна — +7 900 000-00-00');
    assert.deepEqual(en.start, { dateTime: '2026-12-08T12:00:00.000Z' });
  });
});

describe('подключение Google для шаблонов', () => {
  it('учётные данные n8n: только access-токен, без секрета клиента и refresh-токена, два домена', async () => {
    const h = createN8nTemplatesHarness();
    const connection = await h.connectGoogle();
    assert.equal(connection.provider, 'google');
    assert.equal(connection.accountRef, 'google-sub-1');
    assert.equal(connection.accountLabel, 'owner@example.com');
    const credential = h.n8n.credentials.get(connection.n8nCredentialId!)!;
    assert.equal(credential.type, 'googleOAuth2Api');
    assert.equal(credential.name, `ketner-${connection.id}`);
    const text = JSON.stringify(credential.data);
    assert.ok(!text.includes('templates-secret'));
    assert.ok(!text.includes('1//refresh-1'));
    assert.equal(credential.data.allowedHttpRequestDomains, 'domains');
    assert.equal(credential.data.allowedDomains, GOOGLE_ALLOWED_DOMAINS);
    assert.equal(credential.data.scope, `${GOOGLE_CALENDAR_SCOPE} ${GOOGLE_GMAIL_SEND_SCOPE}`);
    assert.deepEqual(credential.data.oauthTokenData, {
      access_token: 'ya29.access-0',
      token_type: 'Bearer',
    });
    // Токены в Ketner — только зашифрованными.
    assert.equal(h.connections.tokensOf(connection.id)?.refreshToken, '1//refresh-1');
  });

  it('токен: свежий не обновляется; меньше 5 минут — новый у Google и PATCH в n8n', async () => {
    const h = createN8nTemplatesHarness();
    const connection = await h.connectGoogle();
    assert.equal(await h.googleConnections.ensureFresh(connection.id), 'refreshed');
    assert.equal(h.google.refreshCount, 0);
    h.advance(46 * MINUTE);
    assert.equal(await h.googleConnections.ensureFresh(connection.id), 'refreshed');
    assert.equal(h.google.refreshCount, 1);
    const credential = h.n8n.credentials.get(connection.n8nCredentialId!)!;
    assert.deepEqual(credential.data.oauthTokenData, {
      access_token: 'ya29.access-1',
      token_type: 'Bearer',
    });
    assert.equal(h.connections.tokensOf(connection.id)?.accessToken, 'ya29.access-1');
    assert.equal(h.connections.tokensOf(connection.id)?.refreshToken, '1//refresh-1');
  });

  it('invalid_grant при обновлении — подключение reconnect_required', async () => {
    const h = createN8nTemplatesHarness();
    const connection = await h.connectGoogle();
    h.google.validRefresh.clear();
    assert.equal(await h.googleConnections.refresh(connection.id), 'reconnect_required');
    const after = h.connections.get(connection.id)!;
    assert.equal(after.status, 'reconnect_required');
    assert.equal(after.lastErrorCode, 'revoked');
    // Оповещение Ketner (docs/OPS_ALERTS.md) — при переходе, с аккаунтом и кодом.
    const signal = opsMonitor.status().find((item) => item.kind === 'google_revoked')!;
    assert.equal(signal.state, 'alert');
    assert.equal(signal.summary, `Google шаблоны: аккаунт ${connection.userId}, revoked`);
  });

  it('другой аккаунт Google — отказ, новый доступ отозван; тот же — обновляет разрешения', async () => {
    const h = createN8nTemplatesHarness();
    const first = await h.connectGoogle();
    h.google.grant = { ...h.google.grant, sub: 'google-sub-2', refreshToken: '1//refresh-2' };
    await assert.rejects(h.connectGoogle(), /other_account/);
    assert.ok(h.google.revoked.includes('1//refresh-2'));
    h.google.grant = {
      ...h.google.grant,
      sub: 'google-sub-1',
      refreshToken: '1//refresh-1',
      scope: `openid email ${GOOGLE_CALENDAR_SCOPE}`,
    };
    const again = await h.connectGoogle();
    assert.equal(again.id, first.id);
    assert.equal(again.scopes, `openid email ${GOOGLE_CALENDAR_SCOPE}`);
    assert.equal(h.n8n.credentials.size, 1);
  });

  it('отключение: шаблоны сняты, учётные данные удалены, доступ отозван, токены стёрты', async () => {
    const { h, connection, deployment } = await ready();
    const result = await h.googleConnections.disconnect(OWNER, connection.id);
    assert.equal(result?.status, 'disconnected');
    assert.equal(h.deployments.get(deployment.id)?.status, 'removed');
    assert.equal(h.n8n.workflows.size, 0);
    assert.equal(h.n8n.credentials.size, 0);
    assert.ok(h.google.revoked.includes('1//refresh-1'));
    assert.equal(h.connections.tokensOf(connection.id), undefined);
    // Календарь и события остаются у владельца.
    assert.equal(h.google.calendars.size, 1);
  });

  it('удаление аккаунта: строки, учётные данные, отзыв; Notion у того же аккаунта — своим путём', async () => {
    const h = createN8nTemplatesHarness();
    await h.connect();
    await h.connectGoogle();
    await h.enableCalendar();
    const notion = await h.notionConnections.eraseAccount(OWNER);
    assert.equal(notion.connections, 1);
    assert.equal(notion.deployments, 1);
    const google = await h.googleConnections.eraseAccount(OWNER);
    assert.equal(google.connections, 1);
    assert.equal(google.revoked, 1);
    assert.equal(google.n8nDeleted, 1);
    assert.equal(h.connections.listOf(OWNER).length, 0);
    assert.equal(h.n8n.credentials.size, 0);
  });
});

describe('шаблон «Заявка → Google Календарь» у агента', () => {
  it('включение: Ketner создаёт календарь «Заявки Ketner» в поясе владельца, копия в n8n', async () => {
    const { h, connection, deployment } = await ready();
    assert.equal(deployment.status, 'active');
    const [[calendarId, calendar]] = [...h.google.calendars];
    assert.deepEqual(calendar, { summary: 'Заявки Ketner', timeZone: 'Europe/Moscow' });
    assert.deepEqual(deployment.fields, {
      calendarId,
      delayMinutes: '120',
      durationMinutes: '30',
      language: 'ru',
    });
    const workflow = h.n8n.workflows.get(deployment.n8nWorkflowId!)!;
    const text = JSON.stringify(workflow.definition);
    assert.ok(text.includes(connection.n8nCredentialId!));
    assert.ok(text.includes('googleOAuth2Api'));
    assert.ok(!text.includes(calendarId!));
  });

  it('второй агент пишет в тот же календарь; смена полей календарь не создаёт', async () => {
    const { h, deployment } = await ready();
    h.solutions.set('sol-3', {
      id: 'sol-3',
      ownerId: OWNER,
      name: 'Второй',
    } as unknown as Solution);
    const second = await h.enableCalendar(undefined, 'sol-3');
    assert.equal(second.fields.calendarId, deployment.fields.calendarId);
    const changed = await h.enableCalendar({ delayMinutes: 1440, durationMinutes: 45 });
    assert.equal(changed.id, deployment.id);
    assert.equal(changed.fields.delayMinutes, '1440');
    assert.equal(changed.fields.durationMinutes, '45');
    assert.equal(h.google.calendars.size, 1);
  });

  it('английский кабинет — «Ketner requests»; без Календаря в согласии — отказ или scope_missing', async () => {
    const h = createN8nTemplatesHarness();
    await rejects(h.enableCalendar(), 'not_connected');
    // Подключение без Календаря не принимается, выданный доступ отзывается.
    h.google.grant = { ...h.google.grant, scope: `openid email ${GOOGLE_GMAIL_SEND_SCOPE}` };
    await assert.rejects(h.connectGoogle(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'missing_scope');
      return true;
    });
    assert.ok(h.google.revoked.includes(h.google.grant.refreshToken));
    await rejects(h.enableCalendar(), 'not_connected');
    // Подключение пилота, где Календарь не отмечен (до этого шага), — scope_missing.
    h.google.grant = { ...h.google.grant, scope: FULL_SCOPE };
    const legacy = await h.connectGoogle();
    await h.connections.replaceTokens(legacy.id, h.connections.tokensOf(legacy.id)!, {
      scopes: `openid email ${GOOGLE_GMAIL_SEND_SCOPE}`,
    });
    await rejects(h.enableCalendar(), 'scope_missing');
    await rejects(h.enableCalendar({ delayMinutes: 100 }), 'fields_invalid', 'delayMinutes');
    h.google.grant = { ...h.google.grant, scope: FULL_SCOPE };
    await h.connectGoogle();
    await h.enableCalendar(undefined, SOLUTION, 'en');
    assert.equal([...h.google.calendars.values()][0]?.summary, 'Ketner requests');
  });

  it('календарь удалён владельцем: «Создать календарь снова» — новый календарь, шаблон снова active', async () => {
    const { h, deployment } = await ready();
    const lead = await h.lead();
    h.google.calendars.clear();
    h.n8n.outcomes.push({ kind: 'failed', code: 'not_found', status: 404 });
    const second = await h.lead();
    assert.equal((await h.latest(deployment.id, second.id))?.resultMeta.code, 'calendar_missing');
    assert.equal(h.deployments.get(deployment.id)?.status, 'needs_attention');
    assert.deepEqual(h.notices, [
      { userId: OWNER, notice: 'calendar_missing', provider: 'google' },
    ]);
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
    const fixed = await h.enableCalendar();
    assert.equal(fixed.status, 'active');
    assert.notEqual(fixed.fields.calendarId, deployment.fields.calendarId);
    assert.equal(await h.delivery.backfill(OWNER, 'google'), 1);
    assert.equal((await h.latest(deployment.id, second.id))?.status, 'committed');
  });
});

describe('доставка заявки в Google Календарь', () => {
  it('заявка → тело события в n8n, запись — committed', async () => {
    const { h, deployment } = await ready();
    const lead = await h.lead();
    const run = h.n8n.runs[0]!;
    const payload = run.payload as {
      leadId: string;
      calendarId: string;
      event: { summary: string };
    };
    assert.equal(payload.leadId, lead.id);
    assert.equal(payload.calendarId, deployment.fields.calendarId);
    assert.equal(payload.event.summary, 'Связаться: Анна — +7 900 000-00-00');
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
    const states = await h.delivery.states(OWNER, [lead.id], 'google');
    assert.equal(states[lead.id]?.[0]?.url, 'https://calendar.google.com/calendar/r');
    assert.deepEqual(await h.delivery.states(OWNER, [lead.id], 'notion'), {});
  });

  it('смещение «сразу» и 45 минут; прежняя копия в часах доставляет как раньше', async () => {
    const { h, deployment } = await ready();
    const createdAt = '2026-12-08T10:00:00.000Z';
    type Payload = { event: { start: { dateTime: string }; end: { dateTime: string } } };
    await h.enableCalendar({ delayMinutes: 0, durationMinutes: 45 });
    await h.lead({ createdAt });
    const now = (h.n8n.runs.at(-1)!.payload as Payload).event;
    assert.equal(now.start.dateTime, createdAt);
    assert.equal(now.end.dateTime, '2026-12-08T10:45:00.000Z');
    // Копия, включённая до списка в минутах, хранит delayHours (3 ч — пункта больше нет).
    await h.deployments.setFields(deployment.id, {
      calendarId: deployment.fields.calendarId!,
      delayHours: '3',
      durationMinutes: '15',
      language: 'ru',
    });
    const legacy = await h.lead({ createdAt });
    const event = (h.n8n.runs.at(-1)!.payload as Payload).event;
    assert.equal(event.start.dateTime, '2026-12-08T13:00:00.000Z');
    assert.equal(event.end.dateTime, '2026-12-08T13:15:00.000Z');
    assert.equal((await h.latest(deployment.id, legacy.id))?.status, 'committed');
    // Владелец сохраняет поля — копия переходит на минуты, часы не остаются.
    const saved = await h.enableCalendar({ delayMinutes: 240, durationMinutes: 60 });
    assert.equal(saved.id, deployment.id);
    assert.equal('delayHours' in saved.fields, false);
    assert.equal(saved.fields.delayMinutes, '240');
  });

  it('срок токена истёк — Ketner обновляет его до запуска', async () => {
    const { h } = await ready();
    h.advance(50 * MINUTE);
    await h.lead();
    assert.equal(h.google.refreshCount, 1);
    assert.equal(h.n8n.runs.length, 1);
  });

  it('401 — новый токен и один повтор', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'auth', status: 401 });
    const lead = await h.lead();
    assert.equal(h.google.refreshCount, 1);
    assert.equal(h.n8n.runs.length, 2);
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
  });

  it('403 insufficientPermissions — подключение reconnect_required, одно уведомление', async () => {
    const { h, connection, deployment } = await ready();
    h.n8n.outcomes.push({
      kind: 'failed',
      code: 'auth',
      status: 403,
      reason: 'insufficientPermissions',
    });
    const lead = await h.lead();
    assert.equal((await h.latest(deployment.id, lead.id))?.resultMeta.code, 'reconnect_required');
    assert.equal(h.connections.get(connection.id)?.status, 'reconnect_required');
    assert.equal(h.connections.get(connection.id)?.lastErrorCode, 'scope_revoked');
    assert.deepEqual(h.notices, [
      { userId: OWNER, notice: 'reconnect_required', provider: 'google' },
    ]);
    // Следующие заявки ждут, без новых запусков и уведомлений.
    await h.lead();
    assert.equal(h.n8n.runs.length, 1);
    assert.equal(h.notices.length, 1);
  });

  it('403 rateLimitExceeded — повтор позже, подключение не трогается', async () => {
    const { h, connection, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'auth', status: 403, reason: 'rateLimitExceeded' });
    const lead = await h.lead();
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'failed');
    assert.equal(effect?.resultMeta.code, 'rate_limit');
    assert.equal(h.connections.get(connection.id)?.status, 'connected');
    h.advance(MINUTE + 1);
    await h.delivery.sweep();
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
  });

  it('ответ без статуса: новый токен, сверка нашла событие — записано без повтора', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'unknown', reason: 'no_status' });
    const leadId = 'lead-1';
    const eventId = placeEvent(h.google, deployment.fields.calendarId!, leadId);
    await h.lead();
    assert.equal(h.google.refreshCount, 1);
    assert.equal(h.n8n.runs.length, 1);
    const effect = await h.latest(deployment.id, leadId);
    assert.equal(effect?.status, 'committed');
    assert.equal(effect?.resultRef, eventId);
  });

  it('ответ без статуса: события нет — один повтор; второй раз без статуса — unknown, сверка', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'unknown', reason: 'no_status' });
    const first = await h.lead();
    assert.equal(h.n8n.runs.length, 2);
    assert.equal((await h.latest(deployment.id, first.id))?.status, 'committed');

    h.n8n.outcomes.push(
      { kind: 'unknown', reason: 'no_status' },
      { kind: 'unknown', reason: 'no_status' },
    );
    const second = await h.lead();
    assert.equal(h.n8n.runs.length, 4);
    assert.equal((await h.latest(deployment.id, second.id))?.status, 'unknown');
    // Сверка позже: событие есть — записано.
    placeEvent(h.google, deployment.fields.calendarId!, second.id);
    h.advance(RECONCILE_DELAY_MS + 1);
    await h.delivery.sweep();
    assert.equal((await h.latest(deployment.id, second.id))?.status, 'committed');
  });

  it('шаблоны Google выключены для аккаунта — новые заявки в n8n не идут', async () => {
    const { h, deployment } = await ready();
    h.setGoogleEnabled(false);
    const lead = await h.lead();
    assert.equal(h.n8n.runs.length, 0);
    assert.equal(await h.latest(deployment.id, lead.id), null);
    h.setGoogleEnabled(true);
    assert.equal(await h.delivery.retryLead(OWNER, deployment.id, lead.id), 'started');
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
  });
});
