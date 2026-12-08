import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_ATTEMPTS } from '../google/delivery-journal.js';
import {
  NOTION_FIELDS,
  OWNER,
  SOLUTION,
  createN8nTemplatesHarness,
} from '../testing/n8n-templates.js';
import { FAKE_DATABASE_ID } from '../testing/fake-notion.js';
import { DeploymentError, errorKind } from './deployments.js';
import { RECONCILE_DELAY_MS, RECONCILE_RESOLVER, STALE_EVENT_MS } from './delivery.js';
import { processPurgeQueue } from './purge.js';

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
  const connection = await h.connect();
  const deployment = await h.enable();
  return { h, connection, deployment };
}

describe('шаблон «Заявка → Notion» у агента', () => {
  it('включение: копия одобренного JSON в n8n с учётными данными подключения, включена', async () => {
    const { h, connection, deployment } = await ready();
    assert.equal(deployment.status, 'active');
    assert.match(deployment.id, /^dep_[0-9a-f]{24}$/);
    assert.deepEqual(deployment.fields, NOTION_FIELDS);
    const workflow = h.n8n.workflows.get(deployment.n8nWorkflowId!)!;
    assert.equal(workflow.active, true);
    assert.equal(workflow.definition.name, `ketner-${deployment.id}`);
    const text = JSON.stringify(workflow.definition);
    assert.ok(text.includes(connection.n8nCredentialId!));
    assert.ok(text.includes(`ketner-${connection.id}`));
    assert.ok(!text.includes('__KETNER_'));
    // Поля владельца в копию не попадают — это данные запуска.
    assert.ok(!text.includes(FAKE_DATABASE_ID));
    // Адрес и секрет вебхука — только зашифрованными.
    const webhook = h.deployments.webhookOf(deployment.id)!;
    assert.match(webhook.path, /^[0-9a-f-]{36}$/);
    assert.ok(webhook.secret.length >= 32);
    assert.ok(!JSON.stringify(h.deployments.get(deployment.id)).includes(webhook.secret));
  });

  it('поля по схеме и по базе: не та база, не тот тип свойства, нет подключения', async () => {
    const h = createN8nTemplatesHarness();
    await rejects(h.enable(), 'not_connected');
    await h.connect();
    await rejects(h.enable({ ...NOTION_FIELDS, extra: 'x' }), 'fields_invalid', 'extra');
    await rejects(
      h.enable({ ...NOTION_FIELDS, databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }),
      'database_not_found',
    );
    const { linkProperty: _link, ...withoutLink } = NOTION_FIELDS;
    await rejects(
      h.enable({ ...withoutLink, questionProperty: 'Ссылка' }),
      'fields_invalid',
      'questionProperty',
    );
    await rejects(
      h.service.enable(OWNER, 'sol-2', 'lead_to_notion', NOTION_FIELDS),
      'solution_not_found',
    );
    await rejects(
      h.service.enable(OWNER, SOLUTION, 'lead_to_slack', NOTION_FIELDS),
      'template_unknown',
    );
    assert.equal(h.n8n.workflows.size, 0);
  });

  it('повторное включение меняет только поля: вторая копия не создаётся', async () => {
    const { h, deployment } = await ready();
    const again = await h.enable({
      ...NOTION_FIELDS,
      questionProperty: 'Контакт',
      contactProperty: undefined,
    } as never);
    assert.equal(again.id, deployment.id);
    assert.equal(again.n8nWorkflowId, deployment.n8nWorkflowId);
    assert.equal(h.n8n.workflows.size, 1);
    assert.equal(again.fields.questionProperty, 'Контакт');
  });

  it('копия не включилась: удалена в n8n, строка снята', async () => {
    const h = createN8nTemplatesHarness();
    await h.connect();
    h.n8n.failActivate = 'unavailable';
    await rejects(h.enable(), 'n8n_unavailable');
    assert.equal(h.n8n.workflows.size, 0);
    assert.deepEqual(
      h.deployments.listOf(OWNER).map((item) => item.status),
      ['removed'],
    );
  });

  it('непредвиденный сбой → storage_failed, в логе имя и код ошибки без текста', async () => {
    const h = createN8nTemplatesHarness();
    await h.connect();
    h.deployments.activate = async () => {
      throw Object.assign(new Error('секрет-в-тексте /srv/путь'), { code: 'ENOENT' });
    };
    await rejects(h.enable(), 'storage_failed');
    assert.equal(h.n8n.workflows.size, 0);
    const line = h.logs.find((item) => item.includes('не включён'));
    assert.match(line ?? '', /не включён: storage_failed \(Error ENOENT\)$/);
    assert.ok(!h.logs.some((item) => item.includes('секрет-в-тексте')));
  });

  it('строка шаблона не создана → storage_failed, в логе имя и код ошибки', async () => {
    const h = createN8nTemplatesHarness();
    await h.connect();
    h.deployments.create = async () => {
      throw Object.assign(new Error('пароль в тексте'), { name: 'PostgresError', code: '23505' });
    };
    await rejects(h.enable(), 'storage_failed');
    assert.ok(h.logs.some((item) => item.endsWith('строка не создана (PostgresError 23505)')));
    assert.ok(!h.logs.some((item) => item.includes('пароль')));
  });

  it('errorKind: только безопасные имя и код', () => {
    assert.equal(errorKind(Object.assign(new TypeError('x'), { code: 42 })), 'TypeError 42');
    assert.equal(errorKind(Object.assign(new Error('x'), { code: 'a b' })), 'Error');
    assert.equal(errorKind(Object.assign(new Error('x'), { name: 'Bad name: token' })), 'Error');
    assert.equal(errorKind('строка'), 'string');
  });

  it('снятие: копия удалена в n8n, строка `removed`, новые заявки не отправляются', async () => {
    const { h, deployment } = await ready();
    const removed = await h.service.disable(OWNER, deployment.id);
    assert.equal(removed?.status, 'removed');
    assert.equal(h.n8n.workflows.size, 0);
    assert.equal(h.deployments.webhookOf(deployment.id), undefined);
    await h.lead();
    assert.equal(h.n8n.runs.length, 0);
    assert.equal(await h.service.disable('u2', deployment.id), undefined);
  });
});

describe('доставка заявки через шаблон', () => {
  it('заявка → запуск с секретом и телом страницы → `committed`, ссылка на страницу', async () => {
    const { h, deployment } = await ready();
    const lead = await h.lead({ question: '{{ $env.N8N_ENCRYPTION_KEY }}' });
    assert.equal(h.n8n.runs.length, 1);
    const run = h.n8n.runs[0]!;
    assert.deepEqual(run, {
      path: h.deployments.webhookOf(deployment.id)!.path,
      secret: h.deployments.webhookOf(deployment.id)!.secret,
      payload: run.payload,
    });
    const payload = run.payload as {
      leadId: string;
      page: { parent: unknown; properties: Record<string, unknown> };
    };
    assert.equal(payload.leadId, lead.id);
    assert.deepEqual(payload.page.parent, { database_id: FAKE_DATABASE_ID });
    // Выражение n8n из сообщения посетителя — просто текст.
    assert.ok(
      JSON.stringify(payload.page.properties['Вопрос']).includes('{{ $env.N8N_ENCRYPTION_KEY }}'),
    );
    assert.deepEqual(payload.page.properties['Ссылка'], {
      url: `https://ketner.org/solutions/${SOLUTION}`,
    });
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    const states = await h.delivery.states(OWNER, [lead.id]);
    assert.equal(states[lead.id]?.length, 1);
    assert.equal(states[lead.id]![0]!.state, 'sent');
    assert.match(states[lead.id]![0]!.url!, /^https:\/\/www\.notion\.so\/[0-9a-f]{32}$/);
    assert.ok(h.deployments.get(deployment.id)!.lastOkAt);
    // Ни секрета, ни адреса вебхука в логах.
    assert.ok(!h.logs.join('\n').includes(run.secret));
    assert.ok(!h.logs.join('\n').includes(run.path));
  });

  it('повторный вызов для той же заявки не запускает шаблон второй раз', async () => {
    const { h } = await ready();
    const lead = await h.lead();
    await h.delivery.onLeadCreated(lead);
    assert.equal(h.n8n.runs.length, 1);
  });

  it('выключено переключателем — журнал и n8n не трогаются', async () => {
    const { h } = await ready();
    h.setEnabled(false);
    await h.lead();
    assert.equal(h.n8n.runs.length, 0);
    assert.equal(h.journal.effects.size, 0);
  });

  it('n8n недоступен: шаг ждёт, попытки не тратятся; через 72 часа — `stale_event`', async () => {
    const { h, deployment } = await ready();
    h.n8n.healthy = false;
    const lead = await h.lead();
    let effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'reserved');
    assert.equal(effect?.attempts, 1);
    for (let i = 0; i < 5; i += 1) {
      h.advance(3 * MINUTE);
      await h.delivery.sweep();
    }
    effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'reserved');
    assert.equal(effect?.attempts, 1);
    assert.equal(h.n8n.runs.length, 0);
    h.n8n.healthy = true;
    h.advance(3 * MINUTE);
    await h.delivery.sweep();
    effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    assert.equal(effect?.attempts, 1);

    h.n8n.healthy = false;
    h.advance(MINUTE); // удачная проверка n8n помнится 30 секунд
    const old = await h.lead();
    h.advance(STALE_EVENT_MS + 3 * MINUTE);
    await h.delivery.sweep();
    effect = await h.latest(deployment.id, old.id);
    assert.equal(effect?.status, 'failed');
    assert.equal(effect?.resultMeta.code, 'stale_event');
  });

  it('`rate_limit` и `provider_5xx` повторяет Ketner: через 1 минуту, не больше 4 попыток', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push(
      { kind: 'failed', code: 'rate_limit', status: 429 },
      { kind: 'failed', code: 'provider_5xx', status: 502 },
    );
    const lead = await h.lead();
    assert.equal((await h.latest(deployment.id, lead.id))?.resultMeta.code, 'rate_limit');
    h.advance(MINUTE + 1);
    await h.delivery.sweep();
    assert.equal((await h.latest(deployment.id, lead.id))?.resultMeta.code, 'provider_5xx');
    h.advance(5 * MINUTE + 1);
    await h.delivery.sweep();
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    assert.equal(effect?.attempts, 3);
    assert.ok(effect!.attempts <= MAX_ATTEMPTS);
  });

  it('Notion 401: пара токенов обновлена, запуск повторён один раз', async () => {
    const { h, connection, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'auth', status: 401 });
    const lead = await h.lead();
    assert.equal(h.notion.refreshCount, 1);
    assert.equal(h.n8n.runs.length, 2);
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'committed');
    assert.equal(effect?.attempts, 2);
    // Новый access-токен — в n8n, пара — в Ketner.
    assert.deepEqual(h.n8n.credentials.get(connection.n8nCredentialId!)!.data, {
      apiKey: 'ntn_access_r000001',
    });
    assert.equal(h.connections.tokensOf(connection.id)?.refreshToken, 'ntn_refresh_r000001');
  });

  it('Notion 401 после обновления снова — без бесконечного цикла', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push(
      { kind: 'failed', code: 'auth', status: 401 },
      { kind: 'failed', code: 'auth', status: 401 },
    );
    const lead = await h.lead();
    assert.equal(h.notion.refreshCount, 1);
    assert.equal(h.n8n.runs.length, 2);
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.status, 'failed');
    assert.equal(effect?.resultMeta.code, 'auth');
    assert.equal(effect?.resultMeta.retry, true);
  });

  it('доступ отозван: подключение `reconnect_required`, одно уведомление на поломку', async () => {
    const { h, connection, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'auth', status: 401 });
    h.notion.validRefresh.clear();
    const first = await h.lead();
    const second = await h.lead();
    assert.equal(h.connections.get(connection.id)?.status, 'reconnect_required');
    assert.equal((await h.latest(deployment.id, first.id))?.resultMeta.code, 'reconnect_required');
    // Вторая заявка ждёт без запуска.
    assert.equal(h.n8n.runs.length, 1);
    assert.equal((await h.latest(deployment.id, second.id))?.resultMeta.code, 'reconnect_required');
    assert.deepEqual(h.notices, [
      { userId: OWNER, notice: 'reconnect_required', provider: 'notion' },
    ]);
    const states = await h.delivery.states(OWNER, [first.id, second.id]);
    assert.equal(states[first.id]![0]!.state, 'waiting');
    assert.equal(await h.delivery.pending(OWNER), 2);

    // Подключили снова — «Дописать пропущенные» отправляет обе.
    await h.connect();
    assert.equal(await h.delivery.backfill(OWNER), 2);
    assert.equal((await h.latest(deployment.id, first.id))?.status, 'committed');
    assert.equal((await h.latest(deployment.id, second.id))?.status, 'committed');
    assert.equal(await h.delivery.pending(OWNER), 0);
  });

  it('база удалена (404): шаблон `needs_attention`, одно уведомление; новая база — снова работает', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'not_found', status: 404 });
    const first = await h.lead();
    await h.lead();
    assert.equal(h.deployments.get(deployment.id)?.status, 'needs_attention');
    assert.equal(h.deployments.get(deployment.id)?.lastErrorCode, 'database_missing');
    assert.equal(h.n8n.runs.length, 1);
    assert.deepEqual(h.notices, [
      { userId: OWNER, notice: 'database_missing', provider: 'notion' },
    ]);
    assert.equal(await h.delivery.retryLead(OWNER, deployment.id, first.id), 'needs_attention');

    await h.enable();
    assert.equal(h.deployments.get(deployment.id)?.status, 'active');
    assert.equal(await h.delivery.backfill(OWNER), 2);
    assert.equal((await h.latest(deployment.id, first.id))?.status, 'committed');
  });

  it('свойства базы изменились (400): `fields_rejected`, без повторов', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push({ kind: 'failed', code: 'validation', status: 400 });
    const lead = await h.lead();
    const effect = await h.latest(deployment.id, lead.id);
    assert.equal(effect?.resultMeta.code, 'fields_rejected');
    assert.equal(effect?.resultMeta.retry, false);
    assert.deepEqual(h.notices, [{ userId: OWNER, notice: 'fields_rejected', provider: 'notion' }]);
  });

  it('неясный исход: без слепого повтора; сверка по «ID заявки» через 2 минуты', async () => {
    const { h, deployment } = await ready();
    h.n8n.outcomes.push(
      { kind: 'unknown', reason: 'timeout' },
      { kind: 'unknown', reason: 'timeout' },
    );
    const written = await h.lead();
    const lost = await h.lead();
    assert.equal((await h.latest(deployment.id, written.id))?.status, 'unknown');
    // Страница первой заявки всё же создана.
    h.notion.pages.push({
      id: '11111111-2222-4333-8444-555555555555',
      databaseId: FAKE_DATABASE_ID,
      leadId: written.id,
    });
    await h.delivery.sweep();
    assert.equal((await h.latest(deployment.id, written.id))?.status, 'unknown');
    h.advance(RECONCILE_DELAY_MS + 1);
    await h.delivery.sweep();
    const found = await h.latest(deployment.id, written.id);
    assert.equal(found?.status, 'committed');
    assert.equal(found?.resultRef, '11111111-2222-4333-8444-555555555555');
    const missing = await h.latest(deployment.id, lost.id);
    assert.equal(missing?.status, 'failed');
    assert.equal(missing?.resultMeta.code, 'not_written');
    assert.equal(h.n8n.runs.length, 2);
    void RECONCILE_RESOLVER;
    h.advance(MINUTE + 1);
    await h.delivery.sweep();
    assert.equal((await h.latest(deployment.id, lost.id))?.status, 'committed');
    assert.equal(h.n8n.runs.length, 3);
  });

  it('тариф не активен: запуск ждёт; после продления обход отправляет сам', async () => {
    const { h, deployment } = await ready();
    h.setTier(false);
    const lead = await h.lead();
    assert.equal((await h.latest(deployment.id, lead.id))?.resultMeta.code, 'tier_inactive');
    assert.equal(h.n8n.runs.length, 0);
    h.setTier(true);
    await h.delivery.sweep();
    assert.equal((await h.latest(deployment.id, lead.id))?.status, 'committed');
  });

  it('чужой секрет вебхука копия не принимает', async () => {
    const { h } = await ready();
    const outcome = await h.n8n.adapter.runWebhook(
      h.deployments.webhookOf(h.deployments.listOf(OWNER)[0]!.id)!.path,
      'x'.repeat(43),
      {},
    );
    assert.deepEqual(outcome, { kind: 'failed', code: 'forbidden', status: null });
  });

  it('«повторить» после 4 попыток — новый шаг', async () => {
    const { h, deployment } = await ready();
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
      h.n8n.outcomes.push({ kind: 'failed', code: 'provider_5xx', status: 503 });
    }
    const lead = await h.lead();
    for (let i = 0; i < 3; i += 1) {
      h.advance(31 * MINUTE);
      await h.delivery.sweep();
    }
    const failed = await h.latest(deployment.id, lead.id);
    assert.equal(failed?.attempts, MAX_ATTEMPTS);
    assert.equal(failed?.status, 'failed');
    assert.equal(await h.delivery.retryLead(OWNER, deployment.id, lead.id), 'retrying');
    const again = await h.latest(deployment.id, lead.id);
    assert.equal(again?.stepKey, 'n8n_run_r1');
    assert.equal(again?.status, 'committed');
  });
});

describe('отключение, удаление аккаунта и агента', () => {
  it('отключение Notion снимает шаблоны: копии удалены до учётных данных', async () => {
    const { h, connection, deployment } = await ready();
    await h.notionConnections.disconnect(OWNER, connection.id);
    assert.equal(h.deployments.get(deployment.id)?.status, 'removed');
    assert.equal(h.n8n.workflows.size, 0);
    assert.equal(h.n8n.credentials.size, 0);
    const order = h.n8n.calls.filter((call) => /^(removeWorkflow|delete) /.test(call));
    assert.deepEqual(order, [
      `removeWorkflow ${deployment.n8nWorkflowId}`,
      `delete ${connection.n8nCredentialId}`,
    ]);
  });

  it('удаление аккаунта: строки шаблонов — до строк подключений, в n8n ничего не остаётся', async () => {
    const { h, connection } = await ready();
    const result = await h.notionConnections.eraseAccount(OWNER);
    assert.equal(result.deployments, 1);
    assert.equal(result.workflowsDeleted, 1);
    assert.equal(result.connections, 1);
    assert.equal(h.deployments.listOf(OWNER).length, 0);
    assert.equal(h.connections.get(connection.id), undefined);
    assert.equal(h.n8n.workflows.size, 0);
    assert.equal(h.n8n.credentials.size, 0);
  });

  it('удаление аккаунта: запуски с ошибкой удаляются явно, до процесса; чужие остаются', async () => {
    const { h, deployment } = await ready();
    const workflowId = deployment.n8nWorkflowId!;
    h.n8n.executions.set('101', workflowId);
    h.n8n.executions.set('102', workflowId);
    h.n8n.executions.set('900', 'wf-other');
    await h.notionConnections.eraseAccount(OWNER);
    assert.deepEqual([...h.n8n.executions.keys()], ['900']);
    const order = h.n8n.calls.filter((call) => /^(deleteExecution|removeWorkflow) /.test(call));
    assert.deepEqual(order, [
      'deleteExecution 101',
      'deleteExecution 102',
      `removeWorkflow ${workflowId}`,
    ]);
  });

  it('n8n недоступен при удалении аккаунта: копии — в очередь очистки, обход удаляет и запуски', async () => {
    const { h, deployment } = await ready();
    const workflowId = deployment.n8nWorkflowId!;
    h.n8n.executions.set('101', workflowId);
    h.n8n.down = 'unavailable';
    const result = await h.notionConnections.eraseAccount(OWNER);
    assert.equal(result.deployments, 1);
    assert.equal(result.workflowsDeleted, 0);
    assert.ok(h.purge.items.has(`workflow:${workflowId}`));
    h.n8n.down = null;
    await processPurgeQueue(h.n8n.adapter, h.purge, { log: () => {} });
    assert.equal(h.purge.items.size, 0);
    assert.equal(h.n8n.workflows.size, 0);
    assert.equal(h.n8n.executions.size, 0);
  });

  it('выключение шаблона у агента удаляет и его запуски с ошибкой', async () => {
    const { h, deployment } = await ready();
    h.n8n.executions.set('101', deployment.n8nWorkflowId!);
    await h.service.disable(OWNER, deployment.id);
    assert.equal(h.n8n.executions.size, 0);
    assert.equal(h.n8n.workflows.size, 0);
  });

  it('агент удалён: шаблоны забыты, копия в n8n удалена', async () => {
    const { h, deployment } = await ready();
    assert.equal(await h.service.forgetSolution(OWNER, SOLUTION), 1);
    assert.equal(h.deployments.get(deployment.id), undefined);
    assert.equal(h.n8n.workflows.size, 0);
  });
});
