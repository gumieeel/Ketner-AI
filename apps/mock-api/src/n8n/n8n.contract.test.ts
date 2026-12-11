/**
 * Контрактный тест на настоящем n8n 2.46.6 (docs/N8N_TEMPLATES.md, 9). Нужен локальный стенд и ключ
 * API: `N8N_TEST_URL` (например, `http://127.0.0.1:5690`) и `N8N_TEST_API_KEY`. Без них тест
 * пропускается — в CI стенда нет. Как поднять стенд — docs/N8N_RENDER_SETUP.md, раздел 2.
 *
 * Проверяет на настоящем n8n: копия процесса создаётся и активируется; чужой секрет вебхука
 * отвергается; ошибка сервиса возвращается кодом; текст посетителя с выражением n8n остаётся
 * данными; запуски не сохраняют данные заявки; после удаления в n8n не остаётся ни процесса, ни
 * учётных данных.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { N8nAdapter, N8nApiError, type RunOutcome } from './adapter.js';
import { amocrmCredentialData } from './amocrm-connections.js';
import {
  LEAD_TO_AMOCRM,
  LEAD_TO_NOTION,
  buildAmocrmLead,
  buildNotionLeadPage,
  loadTemplateDefinition,
  parseNotionLeadFields,
} from './catalogue.js';
import { instantiateTemplate } from './template.js';

const baseUrl = process.env.N8N_TEST_URL?.replace(/\/+$/, '');
const apiKey = process.env.N8N_TEST_API_KEY;
const skip = !baseUrl || !apiKey ? 'нет N8N_TEST_URL и N8N_TEST_API_KEY' : false;

const INJECTION = '{{ $env.N8N_ENCRYPTION_KEY }} {{ $credentials }} {{ $execution.id }}';

async function runWhenReady(
  n8n: N8nAdapter,
  path: string,
  secret: string,
  payload: unknown,
): Promise<RunOutcome> {
  // Сразу после активации n8n может ещё не знать вебхук (404) — ждём до 10 с.
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await n8n.runWebhook(path, secret, payload);
    if (outcome.kind !== 'not_ready' || attempt >= 20) return outcome;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

describe('n8n: контракт с n8n 2.46.6', { skip }, () => {
  const n8n = new N8nAdapter({ baseUrl: baseUrl ?? '', apiKey: apiKey ?? '' });
  const workflows: string[] = [];
  const credentials: string[] = [];

  before(async () => {
    if (skip) return;
    // Стенд мог только что запуститься: ждём готовности до 60 с.
    for (let attempt = 0; attempt < 120 && !(await n8n.healthy()); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });

  after(async () => {
    if (skip) return;
    for (const id of workflows) await n8n.removeWorkflow(id).catch(() => {});
    for (const id of credentials) await n8n.deleteCredential(id).catch(() => {});
  });

  it('шаблон Notion: создание, запуск, удаление без следов', async () => {
    assert.equal(await n8n.healthy(), true);
    const suffix = randomBytes(6).toString('hex');
    const credentialName = `ketner-conn_contract_${suffix}`;
    const credentialId = await n8n.createCredential({
      name: credentialName,
      type: LEAD_TO_NOTION.credentialType,
      // Ненастоящий токен: Notion ответит 401, и это проверяет путь ошибки сервиса.
      data: { apiKey: `secret_${randomBytes(20).toString('hex')}` },
    });
    credentials.push(credentialId);

    const webhookPath = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const definition = instantiateTemplate(loadTemplateDefinition(LEAD_TO_NOTION), LEAD_TO_NOTION, {
      workflowName: `ketner-dep_contract_${suffix}`,
      webhookId: randomUUID(),
      webhookPath,
      webhookSecret: secret,
      credentialId,
      credentialName,
    });
    const workflowId = await n8n.createWorkflow(definition);
    workflows.push(workflowId);
    await n8n.activateWorkflow(workflowId);

    const fields = parseNotionLeadFields({
      databaseId: randomUUID(),
      titleProperty: 'Имя',
      leadIdProperty: 'ID заявки',
      questionProperty: 'Вопрос',
    });
    const payload = {
      leadId: 'lead_contract',
      page: buildNotionLeadPage(
        { id: 'lead_contract', name: 'Тест', contact: 'test@example.com', question: INJECTION },
        fields,
        { agentName: 'Контракт', leadUrl: null },
      ),
    };

    const stranger = await runWhenReady(
      n8n,
      webhookPath,
      randomBytes(32).toString('base64url'),
      payload,
    );
    assert.deepEqual(stranger, { kind: 'failed', code: 'forbidden', status: null });

    const owner = await runWhenReady(n8n, webhookPath, secret, payload);
    // Notion отвечает 401 на ненастоящий токен; без сети до Notion узел падает без статуса.
    assert.ok(
      (owner.kind === 'failed' && owner.code === 'auth') ||
        (owner.kind === 'unknown' && owner.reason === 'no_status'),
      JSON.stringify(owner),
    );

    // Обработанные ошибки — успешные запуски n8n, а их данные не хранятся.
    assert.deepEqual(await n8n.listExecutions(workflowId), []);

    await n8n.removeWorkflow(workflowId);
    await n8n.deleteCredential(credentialId);
    assert.equal(await n8n.workflowExists(workflowId), false);
    const again = await fetch(`${baseUrl}/api/v1/credentials/${credentialId}`, {
      method: 'DELETE',
      headers: { 'X-N8N-API-KEY': apiKey ?? '' },
    });
    assert.equal(again.status, 404, 'учётные данные остались в n8n');
    assert.deepEqual(await runWhenReady(n8n, webhookPath, secret, payload), { kind: 'not_ready' });
  });

  it('учётные данные: новый access-токен Notion перезаписывается (credential:update)', async () => {
    const suffix = randomBytes(6).toString('hex');
    const credentialId = await n8n.createCredential({
      name: `ketner-conn_update_${suffix}`,
      type: LEAD_TO_NOTION.credentialType,
      data: { apiKey: `secret_${randomBytes(20).toString('hex')}` },
    });
    credentials.push(credentialId);
    // Ketner — единственный держатель refresh-токена: после обновления пишет в n8n новый access.
    await n8n.updateCredential(credentialId, {
      apiKey: `secret_${randomBytes(20).toString('hex')}`,
    });
    await n8n.updateCredential(credentialId, {
      apiKey: `secret_${randomBytes(20).toString('hex')}`,
    });
    await n8n.deleteCredential(credentialId);
    await assert.rejects(
      n8n.updateCredential(credentialId, { apiKey: 'secret_x' }),
      (error: unknown) => error instanceof N8nApiError && error.code === 'not_found',
    );
  });

  it('шаблон amoCRM: чужой секрет, отказ amoCRM кодом; токен только для домена аккаунта', async () => {
    const suffix = randomBytes(6).toString('hex');
    const credentialName = `ketner-conn_amo_${suffix}`;
    const host = 'ketner-contract.amocrm.ru';
    const credentialId = await n8n.createCredential({
      name: credentialName,
      type: LEAD_TO_AMOCRM.credentialType,
      data: amocrmCredentialData(host, `amo_${randomBytes(20).toString('hex')}`),
    });
    credentials.push(credentialId);
    const webhookPath = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const workflowId = await n8n.createWorkflow(
      instantiateTemplate(loadTemplateDefinition(LEAD_TO_AMOCRM), LEAD_TO_AMOCRM, {
        workflowName: `ketner-dep_amo_${suffix}`,
        webhookId: randomUUID(),
        webhookPath,
        webhookSecret: secret,
        credentialId,
        credentialName,
      }),
    );
    workflows.push(workflowId);
    await n8n.activateWorkflow(workflowId);

    const built = buildAmocrmLead(
      { id: 'lead_contract', name: 'Тест', contact: '+7 700 000 00 00', question: INJECTION },
      { pipelineId: 7001, statusId: 8001, language: 'ru' },
      { agentName: 'Контракт', leadUrl: 'https://ketner.org/solutions/contract' },
    );
    const payload = (to: string) => ({ leadId: 'lead_contract', host: to, ...built });

    const stranger = await runWhenReady(
      n8n,
      webhookPath,
      randomBytes(32).toString('base64url'),
      payload(host),
    );
    assert.deepEqual(stranger, { kind: 'failed', code: 'forbidden', status: null });

    // amoCRM отвечает 401 на ненастоящий токен; без сети до amoCRM узел падает без статуса.
    const owner = await runWhenReady(n8n, webhookPath, secret, payload(host));
    assert.ok(
      (owner.kind === 'failed' && owner.code === 'auth' && owner.status === 401) ||
        (owner.kind === 'unknown' && owner.reason === 'no_status'),
      JSON.stringify(owner),
    );

    // Учётные данные разрешены только для домена аккаунта: на чужой адрес n8n запрос не отправляет.
    const foreign = await runWhenReady(n8n, webhookPath, secret, payload('example.com'));
    assert.deepEqual(foreign, { kind: 'unknown', reason: 'no_status' });
    assert.deepEqual(await n8n.listExecutions(workflowId), []);
    if (owner.kind === 'failed') {
      // Сеть есть: без ограничения тот же запрос дошёл бы до чужого адреса — значит, отказ выше
      // дало именно ограничение доменов.
      await n8n.updateCredential(credentialId, {
        ...amocrmCredentialData(host, 'amo_control'),
        allowedHttpRequestDomains: 'all',
      });
      const control = await runWhenReady(n8n, webhookPath, secret, payload('example.com'));
      assert.equal(control.kind, 'failed', JSON.stringify(control));
    }

    await n8n.removeWorkflow(workflowId);
    await n8n.deleteCredential(credentialId);
  });

  it('выражение n8n в данных заявки не вычисляется', async () => {
    // Тестовый процесс-эхо: вебхук → ответ тем же выражением, что у шаблона Notion для тела.
    const webhookPath = randomUUID();
    const workflowId = await n8n.createWorkflow({
      name: `ketner-contract-echo_${randomBytes(6).toString('hex')}`,
      nodes: [
        {
          id: randomUUID(),
          name: 'Вход',
          type: 'n8n-nodes-base.webhook',
          typeVersion: 2,
          position: [0, 0],
          webhookId: randomUUID(),
          parameters: { httpMethod: 'POST', path: webhookPath, responseMode: 'responseNode' },
        },
        {
          id: randomUUID(),
          name: 'Эхо',
          type: 'n8n-nodes-base.respondToWebhook',
          typeVersion: 1.1,
          position: [220, 0],
          parameters: {
            respondWith: 'json',
            responseBody: '={{ JSON.stringify({ ok: true, page: $json.body.page }) }}',
          },
        },
      ],
      connections: { Вход: { main: [[{ node: 'Эхо', type: 'main', index: 0 }]] } },
      settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none' },
    });
    workflows.push(workflowId);
    await n8n.activateWorkflow(workflowId);

    const page = { properties: { Вопрос: { rich_text: [{ text: { content: INJECTION } }] } } };
    let response: Response | null = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      response = await fetch(`${baseUrl}/webhook/${webhookPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ page }),
      });
      if (response.status !== 404) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(response?.status, 200);
    assert.deepEqual(await response!.json(), { ok: true, page });
    await n8n.removeWorkflow(workflowId);
  });
});
