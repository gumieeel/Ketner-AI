import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createIntegrationConnectionStore } from './connection-store.js';
import { createNotionConnections, NotionConnectionError } from './notion-connections.js';
import { exchangeNotionCode } from './notion-oauth.js';
import { memoryPurgeQueue } from './purge.js';
import { FAKE_NOTION_SETTINGS, createFakeN8n, createFakeNotion } from '../testing/fake-notion.js';

const SECRET = 'test-secret-for-notion-connections-0123456789';

function setup(options: { n8n?: boolean } = {}) {
  const notion = createFakeNotion();
  const n8n = createFakeN8n();
  const store = createIntegrationConnectionStore({ secret: SECRET });
  const purge = memoryPurgeQueue();
  const logs: string[] = [];
  const service = createNotionConnections({
    store,
    n8n: () => (options.n8n === false ? null : n8n.adapter),
    settings: () => FAKE_NOTION_SETTINGS,
    purge: () => purge,
    fetchImpl: notion.fetchImpl,
    log: (line) => logs.push(line),
  });
  const grant = () => exchangeNotionCode(FAKE_NOTION_SETTINGS, 'code-1', notion.fetchImpl);
  return { notion, n8n, store, purge, logs, service, grant };
}

describe('подключение Notion: Ketner — единственный держатель refresh-токена', () => {
  it('подключение: в n8n только access-токен, в Ketner — зашифрованная пара', async () => {
    const { n8n, store, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    assert.equal(connection.status, 'connected');
    assert.equal(connection.provider, 'notion');
    assert.equal(connection.accountRef, 'ws-1');
    assert.equal(connection.accountLabel, 'Студия');
    assert.match(connection.id, /^conn_[0-9a-f]{24}$/);
    const credential = n8n.credentials.get(connection.n8nCredentialId!)!;
    assert.equal(credential.type, 'notionApi');
    assert.equal(credential.name, `ketner-${connection.id}`);
    assert.deepEqual(credential.data, { apiKey: 'ntn_access_00000001' });
    assert.deepEqual(store.tokensOf(connection.id), {
      accessToken: 'ntn_access_00000001',
      refreshToken: 'ntn_refresh_0000001',
    });
    // Токены не в открытом виде и не в публичном объекте.
    assert.ok(!JSON.stringify(connection).includes('ntn_'));
  });

  it('повторное согласие с тем же пространством: то же подключение, токен в n8n обновлён', async () => {
    const { notion, n8n, store, service, grant } = setup();
    const first = await service.connect('u1', await grant());
    notion.grant.accessToken = 'ntn_access_00000002';
    notion.grant.refreshToken = 'ntn_refresh_0000002';
    const second = await service.connect('u1', await grant());
    assert.equal(second.id, first.id);
    assert.equal(second.n8nCredentialId, first.n8nCredentialId);
    assert.equal(n8n.credentials.size, 1);
    assert.deepEqual(n8n.credentials.get(first.n8nCredentialId!)!.data, {
      apiKey: 'ntn_access_00000002',
    });
    assert.equal(store.tokensOf(first.id)!.refreshToken, 'ntn_refresh_0000002');
    assert.deepEqual(notion.revoked, []);
  });

  it('повторное согласие, а учётных данных в n8n нет: создаются заново', async () => {
    const { n8n, service, grant } = setup();
    const first = await service.connect('u1', await grant());
    n8n.credentials.clear();
    const second = await service.connect('u1', await grant());
    assert.equal(second.id, first.id);
    assert.notEqual(second.n8nCredentialId, first.n8nCredentialId);
    assert.ok(n8n.credentials.has(second.n8nCredentialId!));
  });

  it('другое рабочее пространство: отказ, новый доступ отозван, прежнее подключение цело', async () => {
    const { notion, store, service, grant } = setup();
    const first = await service.connect('u1', await grant());
    notion.grant.workspaceId = 'ws-2';
    notion.grant.accessToken = 'ntn_access_other001';
    await assert.rejects(
      service.connect('u1', await grant()),
      (error: unknown) =>
        error instanceof NotionConnectionError && error.code === 'other_workspace',
    );
    assert.deepEqual(notion.revoked, ['ntn_access_other001']);
    assert.equal(store.activeOf('u1', 'notion')!.id, first.id);
  });

  it('n8n недоступен при новом подключении: строки нет, доступ отозван', async () => {
    const { notion, n8n, store, service, grant } = setup();
    n8n.down = 'unavailable';
    await assert.rejects(
      service.connect('u1', await grant()),
      (error: unknown) =>
        error instanceof NotionConnectionError && error.code === 'n8n_unavailable',
    );
    assert.equal(store.listOf('u1').length, 0);
    assert.deepEqual(notion.revoked, ['ntn_access_00000001']);
  });

  it('n8n не настроен: отказ и отзыв', async () => {
    const { notion, service, grant } = setup({ n8n: false });
    await assert.rejects(
      service.connect('u1', await grant()),
      (error: unknown) => error instanceof NotionConnectionError && error.code === 'not_configured',
    );
    assert.deepEqual(notion.revoked, ['ntn_access_00000001']);
  });

  it('n8n недоступен при повторном согласии: без отзыва (прежнее подключение работает)', async () => {
    const { notion, n8n, service, grant } = setup();
    await service.connect('u1', await grant());
    n8n.down = 'unavailable';
    await assert.rejects(service.connect('u1', await grant()));
    assert.deepEqual(notion.revoked, []);
  });

  it('строка не записалась: учётные данные в n8n удалены, доступ отозван', async () => {
    const { notion, n8n, store, service, grant } = setup();
    store.setDbDriver({
      upsert: async () => {
        throw new Error('db down');
      },
      remove: async () => {},
    });
    await assert.rejects(
      service.connect('u1', await grant()),
      (error: unknown) => error instanceof NotionConnectionError && error.code === 'storage_failed',
    );
    assert.equal(n8n.credentials.size, 0);
    assert.deepEqual(notion.revoked, ['ntn_access_00000001']);
  });

  it('обновление: новая пара сохранена в Ketner до записи в n8n, refresh-токен ротирован', async () => {
    const { notion, n8n, store, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    const order: string[] = [];
    const replace = store.replaceTokens.bind(store);
    store.replaceTokens = async (...args) => {
      order.push('ketner');
      return replace(...args);
    };
    const update = n8n.adapter.updateCredential.bind(n8n.adapter);
    n8n.adapter.updateCredential = async (...args) => {
      order.push('n8n');
      return update(...args);
    };
    assert.equal(await service.refresh(connection.id), 'refreshed');
    assert.deepEqual(order, ['ketner', 'n8n']);
    assert.deepEqual(store.tokensOf(connection.id), {
      accessToken: 'ntn_access_r000001',
      refreshToken: 'ntn_refresh_r000001',
    });
    assert.deepEqual(n8n.credentials.get(connection.n8nCredentialId!)!.data, {
      apiKey: 'ntn_access_r000001',
    });
    // Второе обновление идёт уже с новым refresh-токеном.
    assert.equal(await service.refresh(connection.id), 'refreshed');
    assert.equal(notion.refreshCount, 2);
    const refreshBodies = notion.calls
      .filter((call) => call.body.grant_type === 'refresh_token')
      .map((call) => call.body.refresh_token);
    assert.deepEqual(refreshBodies, ['ntn_refresh_0000001', 'ntn_refresh_r000001']);
    // Basic-авторизация и версия API на каждом вызове token endpoint.
    for (const call of notion.calls) {
      assert.match(call.headers.Authorization!, /^Basic /);
      assert.equal(call.headers['Notion-Version'], '2026-03-11');
    }
  });

  it('два обновления одновременно: один вызов Notion (ротация не ломается)', async () => {
    const { notion, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    const [a, b] = await Promise.all([
      service.refresh(connection.id),
      service.refresh(connection.id),
    ]);
    assert.equal(a, 'refreshed');
    assert.equal(b, 'refreshed');
    assert.equal(notion.refreshCount, 1);
  });

  it('доступ отозван в Notion: reconnect_required', async () => {
    const { notion, store, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    notion.failNext = 'invalid_grant';
    assert.equal(await service.refresh(connection.id), 'reconnect_required');
    const after = store.get(connection.id)!;
    assert.equal(after.status, 'reconnect_required');
    assert.equal(after.lastErrorCode, 'revoked');
  });

  it('Notion не ответил: подключение не трогается', async () => {
    const { notion, store, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    notion.failNext = 'unavailable';
    assert.equal(await service.refresh(connection.id), 'unavailable');
    assert.equal(store.get(connection.id)!.status, 'connected');
    assert.equal(store.tokensOf(connection.id)!.refreshToken, 'ntn_refresh_0000001');
  });

  it('n8n не принял новый токен: пара в Ketner сохранена, код сбоя записан', async () => {
    const { n8n, store, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    n8n.down = 'unavailable';
    assert.equal(await service.refresh(connection.id), 'unavailable');
    assert.equal(store.tokensOf(connection.id)!.refreshToken, 'ntn_refresh_r000001');
    assert.equal(store.get(connection.id)!.lastErrorCode, 'n8n_update_failed');
    // Следующее обновление работает с новым refresh-токеном.
    n8n.down = null;
    assert.equal(await service.refresh(connection.id), 'refreshed');
  });

  it('новая пара не сохранилась: reconnect_required (прежний refresh-токен уже недействителен)', async () => {
    const { store, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    store.replaceTokens = async () => {
      throw new Error('db down');
    };
    assert.equal(await service.refresh(connection.id), 'reconnect_required');
    assert.equal(store.get(connection.id)!.lastErrorCode, 'storage_failed');
  });

  it('без refresh-токена: reconnect_required', async () => {
    const { store, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    await store.replaceTokens(connection.id, {
      accessToken: 'ntn_access_only0001',
      refreshToken: null,
    });
    assert.equal(await service.refresh(connection.id), 'reconnect_required');
    assert.equal(store.get(connection.id)!.lastErrorCode, 'no_refresh_token');
  });

  it('отключение: учётные данные удалены, доступ отозван, строка без токенов', async () => {
    const { notion, n8n, store, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    assert.equal(await service.disconnect('u2', connection.id), undefined);
    const after = await service.disconnect('u1', connection.id);
    assert.equal(after!.status, 'disconnected');
    assert.equal(after!.n8nCredentialId, null);
    assert.equal(store.hasStoredToken(connection.id), false);
    assert.equal(n8n.credentials.size, 0);
    assert.deepEqual(notion.revoked, ['ntn_access_00000001']);
    assert.equal(store.activeOf('u1', 'notion'), undefined);
  });

  it('отключение при недоступном n8n: учётные данные в очереди очистки', async () => {
    const { n8n, purge, service, grant } = setup();
    const connection = await service.connect('u1', await grant());
    const credentialId = connection.n8nCredentialId!;
    n8n.down = 'unavailable';
    await service.disconnect('u1', connection.id);
    assert.deepEqual(
      [...purge.items.values()],
      [{ kind: 'credential', n8nId: credentialId, attempts: 0 }],
    );
  });

  it('удаление аккаунта: отзыв, учётные данные, строки', async () => {
    const { notion, n8n, store, service, grant } = setup();
    await service.connect('u1', await grant());
    const result = await service.eraseAccount('u1');
    assert.deepEqual(result, {
      deployments: 0,
      workflowsDeleted: 0,
      connections: 1,
      revoked: 1,
      n8nDeleted: 1,
      queued: 0,
      notes: [],
    });
    assert.equal(store.listOf('u1').length, 0);
    assert.equal(n8n.credentials.size, 0);
    assert.equal(notion.revoked.length, 1);
  });

  it('удаление аккаунта при недоступном n8n: учётные данные в очереди, строки удалены', async () => {
    const { n8n, purge, store, service, grant } = setup();
    await service.connect('u1', await grant());
    n8n.down = 'unavailable';
    const result = await service.eraseAccount('u1');
    assert.equal(result.queued, 1);
    assert.equal(result.n8nDeleted, 0);
    assert.equal(store.listOf('u1').length, 0);
    assert.equal(purge.items.size, 1);
  });
});
