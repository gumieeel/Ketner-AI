/**
 * «Заявка → amoCRM» (docs/N8N_AMOCRM.md, тесты C2): адрес аккаунта, OAuth, одноразовый refresh,
 * включение шаблона, тело запуска, ответы amoCRM 401/402/403/400, сверка неясного исхода, отключение
 * и удаление аккаунта. Поддельные amoCRM и n8n (testing/), без сети.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AmocrmOAuthError,
  amocrmAuthorizeUrl,
  amocrmHost,
  createAmocrmState,
  exchangeAmocrmCode,
  readAmocrmState,
} from './amocrm-oauth.js';
import { AMOCRM_PAIR_MAX_AGE_MS, AmocrmConnectionError } from './amocrm-connections.js';
import {
  LEAD_TO_AMOCRM,
  amocrmContactKind,
  buildAmocrmLead,
  loadTemplateDefinition,
} from './catalogue.js';
import { checkTemplate } from './template.js';
import { DeploymentError } from './deployments.js';
import { RECONCILE_DELAY_MS } from './delivery.js';
import {
  FAKE_AMOCRM_HOST,
  FAKE_AMOCRM_SETTINGS,
  FAKE_PIPELINE,
  FAKE_STAGE,
  createFakeAmocrm,
} from '../testing/fake-amocrm.js';
import { OWNER, createN8nTemplatesHarness } from '../testing/n8n-templates.js';

const MINUTE = 60_000;

describe('amoCRM: адрес аккаунта проверяется до любого запроса', () => {
  it('принимает только поддомен amoCRM или Kommo, и зона совпадает с platform', () => {
    assert.equal(amocrmHost('studio.amocrm.ru', '1'), 'studio.amocrm.ru');
    assert.equal(amocrmHost('https://Studio.amocrm.ru/', '1'), 'studio.amocrm.ru');
    assert.equal(amocrmHost('studio.kommo.com', '2'), 'studio.kommo.com');
    assert.equal(amocrmHost('studio.amocrm.com', 2), 'studio.amocrm.com');
    for (const [referer, platform] of [
      ['studio.amocrm.ru', '2'],
      ['studio.kommo.com', '1'],
      ['studio.amocrm.ru', undefined],
      ['amocrm.ru', '1'],
      ['evil.com', '1'],
      ['studio.amocrm.ru.evil.com', '1'],
      ['a.b.amocrm.ru', '1'],
      ['studio.amocrm.ru:8443', '1'],
      ['studio.amocrm.ru/path', '1'],
      ['user@studio.amocrm.ru', '1'],
      ['http://studio.amocrm.ru', '1'],
      ['-studio.amocrm.ru', '1'],
      [123, '1'],
    ] as const) {
      assert.equal(amocrmHost(referer, platform), null, `${String(referer)} / ${String(platform)}`);
    }
  });

  it('state подписан, на 10 минут и привязан к аккаунту; адрес входа — amocrm.ru', () => {
    const { state } = createAmocrmState('u1', '/solutions', 'secret', 1_000);
    assert.equal(readAmocrmState(state, 'secret', 2_000)?.userId, 'u1');
    assert.equal(readAmocrmState(state, 'other', 2_000), null);
    assert.equal(readAmocrmState(state, 'secret', 1_000 + 11 * MINUTE), null);
    assert.equal(readAmocrmState(`${state}x`, 'secret', 2_000), null);
    const url = new URL(amocrmAuthorizeUrl(FAKE_AMOCRM_SETTINGS, state));
    assert.equal(url.origin + url.pathname, 'https://www.amocrm.ru/oauth');
    assert.equal(url.searchParams.get('client_id'), FAKE_AMOCRM_SETTINGS.clientId);
    assert.equal(url.searchParams.get('mode'), 'popup');
  });

  it('обмен кода: запрос на адрес аккаунта без переадресаций, аккаунт сверяется с поддоменом', async () => {
    const fake = createFakeAmocrm();
    const seen: RequestInit[] = [];
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      seen.push(init ?? {});
      return fake.fetchImpl(input, init);
    }) as typeof fetch;
    const grant = await exchangeAmocrmCode(
      FAKE_AMOCRM_SETTINGS,
      FAKE_AMOCRM_HOST,
      'amo-code',
      fetchImpl,
      1_000,
    );
    assert.equal(grant.accountId, '31234567');
    assert.equal(grant.accountName, 'Студия');
    assert.equal(grant.expiresAt, 1_000 + 86_400_000);
    assert.equal(fake.requests[0]!.url, 'https://studio.amocrm.ru/oauth2/access_token');
    assert.deepEqual(fake.requests[0]!.body, {
      client_id: FAKE_AMOCRM_SETTINGS.clientId,
      client_secret: FAKE_AMOCRM_SETTINGS.clientSecret,
      grant_type: 'authorization_code',
      code: 'amo-code',
      redirect_uri: FAKE_AMOCRM_SETTINGS.redirectUri,
    });
    assert.ok(seen.every((init) => init.redirect === 'manual'));

    fake.account.subdomain = 'other';
    await assert.rejects(
      exchangeAmocrmCode(FAKE_AMOCRM_SETTINGS, FAKE_AMOCRM_HOST, 'amo-code', fake.fetchImpl),
      (error: unknown) => error instanceof AmocrmOAuthError && error.code === 'bad_response',
    );
    await assert.rejects(
      exchangeAmocrmCode(FAKE_AMOCRM_SETTINGS, FAKE_AMOCRM_HOST, 'wrong', fake.fetchImpl),
      (error: unknown) => error instanceof AmocrmOAuthError && error.code === 'invalid_grant',
    );
  });
});

describe('amoCRM: подключение и одноразовый refresh-токен', () => {
  it('в n8n — заголовок с access-токеном и только адрес аккаунта; в Ketner — пара, срок и адрес', async () => {
    const h = createN8nTemplatesHarness();
    const connection = await h.connectAmocrm();
    assert.equal(connection.provider, 'amocrm');
    assert.equal(connection.accountRef, '31234567');
    assert.equal(connection.accountLabel, 'Студия');
    const credential = h.n8n.credentials.get(connection.n8nCredentialId!)!;
    assert.equal(credential.type, 'httpHeaderAuth');
    assert.deepEqual(credential.data, {
      name: 'Authorization',
      value: `Bearer ${h.amocrm.accessToken}`,
      allowedHttpRequestDomains: 'domains',
      allowedDomains: FAKE_AMOCRM_HOST,
    });
    const tokens = h.connections.tokensOf(connection.id)!;
    assert.equal(tokens.refreshToken, h.amocrm.refreshToken);
    assert.equal(tokens.host, FAKE_AMOCRM_HOST);
    assert.equal(tokens.expiresAt, h.now() + 86_400_000);
    assert.ok(!JSON.stringify(connection).includes('amo_'));
  });

  it('другой аккаунт amoCRM — отказ, прежнее подключение цело', async () => {
    const h = createN8nTemplatesHarness();
    const first = await h.connectAmocrm();
    h.amocrm.account.id = 99;
    await assert.rejects(
      h.connectAmocrm(),
      (error: unknown) => error instanceof AmocrmConnectionError && error.code === 'other_account',
    );
    assert.equal(h.connections.get(first.id)!.status, 'connected');
  });

  it('новая пара сохраняется до записи в n8n; два обновления одновременно — один обмен', async () => {
    const h = createN8nTemplatesHarness();
    const connection = await h.connectAmocrm();
    h.n8n.down = 'unavailable';
    const [a, b] = await Promise.all([
      h.amocrmConnections.refresh(connection.id),
      h.amocrmConnections.refresh(connection.id),
    ]);
    assert.equal(a, 'unavailable');
    assert.equal(b, 'unavailable');
    const refreshCalls = h.amocrm.requests.filter((r) => r.body?.grant_type === 'refresh_token');
    assert.equal(refreshCalls.length, 1);
    // n8n не принял новый токен, но новая пара уже в Ketner: прежний refresh-токен не нужен.
    assert.equal(h.connections.tokensOf(connection.id)!.refreshToken, h.amocrm.refreshToken);
    h.n8n.down = null;
    assert.equal(await h.amocrmConnections.refresh(connection.id), 'refreshed');
    assert.equal(
      h.n8n.credentials.get(connection.n8nCredentialId!)!.data.value,
      `Bearer ${h.amocrm.accessToken}`,
    );
  });

  it('прямой доступ не зависит от n8n: новый токен годен, даже если n8n его не принял', async () => {
    const h = createN8nTemplatesHarness();
    assert.equal(await h.amocrmConnections.direct(OWNER), 'disconnected');
    const connection = await h.connectAmocrm();
    const exchanges = () =>
      h.amocrm.requests.filter((r) => r.body?.grant_type === 'refresh_token').length;
    const access = { accessToken: h.amocrm.accessToken, host: FAKE_AMOCRM_HOST };
    assert.deepEqual(await h.amocrmConnections.direct(OWNER), access);
    assert.equal(exchanges(), 0);

    h.n8n.down = 'unavailable';
    h.advance(24 * 60 * MINUTE);
    const renewed = await h.amocrmConnections.direct(OWNER);
    assert.deepEqual(renewed, { ...access, accessToken: h.amocrm.accessToken });
    assert.notEqual(h.amocrm.accessToken, access.accessToken);
    // amoCRM отклонила действующий по сроку токен.
    await h.amocrmConnections.direct(OWNER, true);
    assert.equal(exchanges(), 2);
    // Продлить не вышло — прежний отклонённый токен за новый не выдаём.
    h.amocrm.tokenStatus = 500;
    assert.equal(await h.amocrmConnections.direct(OWNER, true), 'unavailable');
    h.amocrm.refreshToken = 'revoked-elsewhere';
    assert.equal(await h.amocrmConnections.direct(OWNER, true), 'reconnect');
    assert.equal(h.connections.get(connection.id)!.status, 'reconnect_required');
    assert.equal(await h.amocrmConnections.direct(OWNER), 'reconnect');
  });

  it('refresh-токен отозван — reconnect_required; токен ещё годен — без обмена', async () => {
    const h = createN8nTemplatesHarness();
    const connection = await h.connectAmocrm();
    assert.equal(await h.amocrmConnections.ensureFresh(connection.id), 'refreshed');
    assert.equal(h.amocrm.requests.filter((r) => r.body?.grant_type === 'refresh_token').length, 0);
    h.advance(24 * 60 * MINUTE - 4 * MINUTE);
    h.amocrm.refreshToken = 'revoked-elsewhere';
    assert.equal(await h.amocrmConnections.ensureFresh(connection.id), 'reconnect_required');
    const after = h.connections.get(connection.id)!;
    assert.equal(after.status, 'reconnect_required');
    assert.equal(after.lastErrorCode, 'revoked');
  });

  it('суточный обход обновляет только пары старше 30 дней', async () => {
    const h = createN8nTemplatesHarness();
    const connection = await h.connectAmocrm();
    assert.equal(await h.amocrmConnections.refreshStale(), 0);
    h.advance(AMOCRM_PAIR_MAX_AGE_MS + MINUTE);
    assert.equal(await h.amocrmConnections.refreshStale(), 1);
    assert.equal(h.connections.tokensOf(connection.id)!.issuedAt, h.now());
    assert.equal(await h.amocrmConnections.refreshStale(), 0);
  });
});

describe('amoCRM: шаблон у агента', () => {
  it('шаблон проходит проверку; адрес строит только из host тела запуска', () => {
    assert.deepEqual(checkTemplate(loadTemplateDefinition(LEAD_TO_AMOCRM), LEAD_TO_AMOCRM), []);
    const text = JSON.stringify(loadTemplateDefinition(LEAD_TO_AMOCRM));
    assert.ok(text.includes("'https://' + $json.body.host + '/api/v4/leads/complex'"));
    assert.ok(text.includes('followRedirects'));
  });

  it('воронка и этап — только из списков аккаунта; «Неразобранное» и закрытые этапы не берутся', async () => {
    const h = createN8nTemplatesHarness();
    await h.connectAmocrm();
    const pipelines = await h.service.amocrmPipelines(OWNER);
    assert.equal(pipelines[0]!.id, FAKE_PIPELINE);
    assert.deepEqual(
      pipelines[0]!.stages.map((stage) => stage.id),
      [FAKE_STAGE, 8002],
    );
    for (const [fields, field] of [
      [{ pipelineId: 1, statusId: FAKE_STAGE }, 'pipelineId'],
      [{ pipelineId: FAKE_PIPELINE, statusId: 142 }, 'statusId'],
      [{ pipelineId: FAKE_PIPELINE, statusId: 8101 }, 'statusId'],
      [{ pipelineId: FAKE_PIPELINE, statusId: FAKE_STAGE, extra: 1 }, 'extra'],
      [{ pipelineId: '7001; DROP', statusId: FAKE_STAGE }, 'pipelineId'],
    ] as const) {
      await assert.rejects(
        h.enableAmocrm(fields),
        (error: unknown) =>
          error instanceof DeploymentError &&
          error.code === 'fields_invalid' &&
          error.field === field,
      );
    }
    const deployment = await h.enableAmocrm();
    assert.equal(deployment.status, 'active');
    assert.deepEqual(deployment.fields, {
      pipelineId: String(FAKE_PIPELINE),
      statusId: String(FAKE_STAGE),
      language: 'ru',
    });
  });

  it('без подключения — not_connected', async () => {
    const h = createN8nTemplatesHarness();
    await assert.rejects(
      h.enableAmocrm(),
      (error: unknown) => error instanceof DeploymentError && error.code === 'not_connected',
    );
  });

  it('тело сделки: контакт по виду, метка заявки в названии, вопрос и ссылка — в примечании', () => {
    assert.equal(amocrmContactKind('+7 (900) 000-00-00'), 'PHONE');
    assert.equal(amocrmContactKind('anna@example.com'), 'EMAIL');
    assert.equal(amocrmContactKind('@anna_tg'), null);
    const fields = { pipelineId: FAKE_PIPELINE, statusId: FAKE_STAGE, language: 'ru' as const };
    const context = { agentName: 'Помощник', leadUrl: 'https://ketner.org/solutions/sol-1' };
    const phone = buildAmocrmLead(
      { id: 'lead-1', name: 'Анна', contact: '+7 900 000-00-00', question: 'Цена?' },
      fields,
      context,
    );
    assert.deepEqual(phone.lead, {
      name: 'Заявка Ketner: Анна · K-lead1',
      pipeline_id: FAKE_PIPELINE,
      status_id: FAKE_STAGE,
      _embedded: {
        tags: [{ name: 'Ketner' }],
        contacts: [
          {
            name: 'Анна',
            custom_fields_values: [
              { field_code: 'PHONE', values: [{ enum_code: 'WORK', value: '+7 900 000-00-00' }] },
            ],
          },
        ],
      },
    });
    assert.equal(
      phone.note,
      'Цена?\n\nАгент: Помощник\nЗаявка: https://ketner.org/solutions/sol-1',
    );
    const other = buildAmocrmLead(
      { id: 'lead-2', name: '{{ $env.X }}', contact: '@anna_tg', question: 'Q' },
      fields,
      context,
    );
    assert.deepEqual((other.lead._embedded as { contacts: unknown[] }).contacts, [
      { name: '{{ $env.X }}' },
    ]);
    assert.ok(other.note.includes('Контакт: @anna_tg'));
  });
});

describe('amoCRM: доставка заявки', () => {
  async function ready() {
    const h = createN8nTemplatesHarness();
    const connection = await h.connectAmocrm();
    const deployment = await h.enableAmocrm();
    return { h, connection, deployment };
  }

  it('заявка → запуск с адресом аккаунта из подключения; ref — id сделки, ссылка на сделку', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'ok', ref: '15198335' });
    const lead = await h.lead();
    const run = h.n8n.runs.at(-1)!.payload as Record<string, unknown>;
    assert.equal(run.host, FAKE_AMOCRM_HOST);
    assert.equal(run.leadId, lead.id);
    assert.equal((run.lead as { name: string }).name, 'Заявка Ketner: Анна · K-lead1');
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    const states = await h.delivery.states(OWNER, [lead.id], 'amocrm');
    assert.equal(states[lead.id]![0]!.url, 'https://studio.amocrm.ru/leads/detail/15198335');
  });

  it('токен истекает — новая пара до запуска', async () => {
    const { h } = await ready();
    const before = h.amocrm.accessToken;
    h.advance(24 * 60 * MINUTE);
    await h.lead();
    assert.notEqual(h.amocrm.accessToken, before);
    assert.equal(h.n8n.runs.length, 1);
  });

  it('401 — новая пара и один повтор', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'auth', status: 401 });
    const lead = await h.lead();
    assert.equal(h.n8n.runs.length, 2);
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
  });

  it('402 — заявка ждёт оплаты, одно уведомление; удачная запись снимает отметку', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push(
      { kind: 'failed', code: 'provider_other', status: 402 },
      { kind: 'failed', code: 'provider_other', status: 402 },
    );
    const first = await h.lead();
    await h.lead();
    assert.equal((await h.latest(deployment.id, first.id))?.resultMeta.code, 'amocrm_unpaid');
    assert.deepEqual(h.notices, [{ userId: OWNER, notice: 'amocrm_unpaid', provider: 'amocrm' }]);
    assert.equal(h.deployments.get(deployment.id)!.lastErrorCode, 'amocrm_unpaid');
    assert.equal(h.deployments.get(deployment.id)!.status, 'active');
    // После оплаты: «Дописать пропущенные».
    assert.equal(await h.delivery.backfill(OWNER, 'amocrm'), 2);
    assert.equal((await h.latest(deployment.id, first.id))?.status, 'committed');
    assert.equal(h.deployments.get(deployment.id)!.lastErrorCode, null);
  });

  it('403 — доступ запрещён: ждёт, уведомление; 400 — воронку удалили: выбрать заново', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'auth', status: 403 });
    await h.lead();
    assert.equal(h.n8n.runs.length, 1, 'без обновления токена и повтора');
    assert.equal(h.notices.at(-1)?.notice, 'amocrm_forbidden');
    h.n8n.outcomes.push({ kind: 'failed', code: 'validation', status: 400 });
    const lead = await h.lead();
    assert.equal((await h.latest(deployment.id, lead.id))?.resultMeta.code, 'fields_rejected');
    assert.equal(h.deployments.get(deployment.id)!.status, 'needs_attention');
  });

  it('неясный исход: сделка с меткой найдена — записано, не найдена — повтор', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'unknown', reason: 'timeout' });
    const lead = await h.lead();
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'unknown');
    h.amocrm.leads.set(555, 'Заявка Ketner: Анна · K-lead1');
    h.advance(RECONCILE_DELAY_MS + MINUTE);
    await h.delivery.sweep();
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    assert.equal(effect?.resultRef, '555');

    h.n8n.outcomes.push({ kind: 'unknown', reason: 'timeout' });
    const second = await h.lead();
    h.advance(RECONCILE_DELAY_MS + MINUTE);
    await h.delivery.sweep();
    assert.equal((await h.latest(deployment.id, second.id))?.resultMeta.code, 'not_written');
  });

  it('отключение: шаблон снят, учётные данные удалены, токены стёрты; удаление аккаунта — строк нет', async () => {
    const { h, connection } = await ready();
    const off = await h.amocrmConnections.disconnect(OWNER, connection.id);
    assert.equal(off?.status, 'disconnected');
    assert.equal(h.n8n.credentials.size, 0);
    assert.equal(h.n8n.workflows.size, 0);
    assert.equal(h.connections.tokensOf(connection.id), undefined);

    const again = await h.connectAmocrm();
    await h.enableAmocrm();
    const erased = await h.amocrmConnections.eraseAccount(OWNER);
    assert.equal(erased.connections, 2);
    assert.equal(h.connections.get(again.id), undefined);
    assert.equal(h.n8n.credentials.size, 0);
    assert.match(erased.notes.join(' '), /Настройки → Интеграции/);
  });
});
