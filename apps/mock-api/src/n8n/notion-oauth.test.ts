import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  NOTION_STATE_TTL_MS,
  NotionOAuthError,
  createNotionState,
  exchangeNotionCode,
  notionAuthorizeUrl,
  notionOAuthSettings,
  readNotionState,
  refreshNotionTokens,
  revokeNotionToken,
} from './notion-oauth.js';
import { FAKE_NOTION_SETTINGS } from '../testing/fake-notion.js';

const SECRET = 'state-secret-0123456789abcdef';

function respond(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
}

describe('Notion OAuth', () => {
  it('настройки: без id или секрета клиента — null; адрес возврата по умолчанию — сайт', () => {
    assert.equal(notionOAuthSettings({ NOTION_CLIENT_ID: 'a' }), null);
    const settings = notionOAuthSettings({ NOTION_CLIENT_ID: ' a ', NOTION_CLIENT_SECRET: ' b ' });
    assert.equal(settings?.clientId, 'a');
    assert.equal(settings?.clientSecret, 'b');
    assert.match(settings!.redirectUri, /\/api\/integrations\/notion\/callback$/);
    assert.equal(
      notionOAuthSettings({
        NOTION_CLIENT_ID: 'a',
        NOTION_CLIENT_SECRET: 'b',
        NOTION_REDIRECT_URI: 'https://x.test/cb',
      })?.redirectUri,
      'https://x.test/cb',
    );
  });

  it('адрес входа: owner=user, code, state; без секрета', () => {
    const url = new URL(notionAuthorizeUrl(FAKE_NOTION_SETTINGS, 'st'));
    assert.equal(url.origin + url.pathname, 'https://api.notion.com/v1/oauth/authorize');
    assert.equal(url.searchParams.get('owner'), 'user');
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('client_id'), FAKE_NOTION_SETTINGS.clientId);
    assert.equal(url.searchParams.get('redirect_uri'), FAKE_NOTION_SETTINGS.redirectUri);
    assert.equal(url.searchParams.get('state'), 'st');
    assert.ok(!url.toString().includes(FAKE_NOTION_SETTINGS.clientSecret));
  });

  it('state: подпись, срок, подмена', () => {
    const now = 1_800_000_000_000;
    const { state, nonce } = createNotionState('u1', 'https://ketner.org/x', SECRET, now);
    assert.deepEqual(readNotionState(state, SECRET, now), {
      userId: 'u1',
      nonce,
      returnTo: 'https://ketner.org/x',
      expiresAt: now + NOTION_STATE_TTL_MS,
    });
    assert.equal(readNotionState(state, SECRET, now + NOTION_STATE_TTL_MS + 1), null);
    assert.equal(readNotionState(state, 'other-secret', now), null);
    const [body, signature] = state.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), u: 'u2' }),
    ).toString('base64url');
    assert.equal(readNotionState(`${forged}.${signature}`, SECRET, now), null);
    assert.equal(readNotionState(`${state}.x`, SECRET, now), null);
  });

  it('обмен кода: Basic, JSON, версия; рабочее пространство и токены', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return respond(200, {
        access_token: 'ntn_access_00000001',
        refresh_token: 'ntn_refresh_0000001',
        workspace_id: 'ws-1',
        workspace_name: '  Студия  ',
        bot_id: 'bot-1',
      })(url, init);
    }) as unknown as typeof fetch;
    const grant = await exchangeNotionCode(FAKE_NOTION_SETTINGS, 'code-1', fetchImpl);
    assert.deepEqual(grant, {
      accessToken: 'ntn_access_00000001',
      refreshToken: 'ntn_refresh_0000001',
      workspaceId: 'ws-1',
      workspaceName: 'Студия',
      botId: 'bot-1',
    });
    const headers = seen!.init.headers as Record<string, string>;
    assert.equal(seen!.url, 'https://api.notion.com/v1/oauth/token');
    assert.equal(
      headers.Authorization,
      `Basic ${Buffer.from('notion-client-id:notion-client-secret').toString('base64')}`,
    );
    assert.equal(headers['Notion-Version'], '2026-03-11');
    assert.deepEqual(JSON.parse(String(seen!.init.body)), {
      grant_type: 'authorization_code',
      code: 'code-1',
      redirect_uri: FAKE_NOTION_SETTINGS.redirectUri,
    });
  });

  it('ошибки обмена — только коды, без текста Notion', async () => {
    const cases: Array<[number, unknown, string]> = [
      [400, { error: 'invalid_grant', error_description: 'secret detail' }, 'invalid_grant'],
      [401, { error: 'unauthorized' }, 'invalid_client'],
      [400, { error: 'invalid_request' }, 'exchange_failed'],
      [502, {}, 'unavailable'],
      [200, { access_token: 'ntn_access_00000001' }, 'bad_response'],
      [200, { access_token: 'x', workspace_id: 'ws' }, 'bad_response'],
    ];
    for (const [status, body, code] of cases) {
      await assert.rejects(
        exchangeNotionCode(FAKE_NOTION_SETTINGS, 'c', respond(status, body)),
        (error: unknown) =>
          error instanceof NotionOAuthError &&
          error.code === code &&
          !error.message.includes('secret detail'),
      );
    }
    const offline = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await assert.rejects(
      exchangeNotionCode(FAKE_NOTION_SETTINGS, 'c', offline),
      (error: unknown) => error instanceof NotionOAuthError && error.code === 'unavailable',
    );
  });

  it('обновление: новая пара; без refresh-токена в ответе прежний остаётся', async () => {
    assert.deepEqual(
      await refreshNotionTokens(
        FAKE_NOTION_SETTINGS,
        'ntn_refresh_0000001',
        respond(200, { access_token: 'ntn_access_00000002', refresh_token: 'ntn_refresh_0000002' }),
      ),
      { accessToken: 'ntn_access_00000002', refreshToken: 'ntn_refresh_0000002' },
    );
    assert.deepEqual(
      await refreshNotionTokens(
        FAKE_NOTION_SETTINGS,
        'ntn_refresh_0000001',
        respond(200, { access_token: 'ntn_access_00000002' }),
      ),
      { accessToken: 'ntn_access_00000002', refreshToken: 'ntn_refresh_0000001' },
    );
  });

  it('отзыв: не бросает, возвращает подтверждение', async () => {
    assert.equal(await revokeNotionToken(FAKE_NOTION_SETTINGS, 'tok', respond(200, {})), true);
    assert.equal(await revokeNotionToken(FAKE_NOTION_SETTINGS, 'tok', respond(400, {})), false);
    assert.equal(await revokeNotionToken(FAKE_NOTION_SETTINGS, '', respond(200, {})), false);
    const offline = (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    assert.equal(await revokeNotionToken(FAKE_NOTION_SETTINGS, 'tok', offline), false);
  });
});
