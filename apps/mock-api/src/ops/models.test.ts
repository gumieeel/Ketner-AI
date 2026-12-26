import assert from 'node:assert/strict';
import test from 'node:test';
import { checkModels } from './models.js';

const NOW = Date.parse('2027-01-15T00:00:00Z');

function openRouter(catalog: { id: string; expiration_date?: string | null }[], chat = 200) {
  const asked: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: catalog });
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    asked.push(model);
    return Response.json({}, { status: model === 'a/dead:free' ? 404 : chat });
  }) as unknown as typeof fetch;
  return { asked, fetchImpl };
}

const check = (models: string[], fetchImpl: typeof fetch, apiKey: string | undefined = 'k') =>
  checkModels({ baseUrl: 'https://or.test/api/v1/', apiKey, models, now: NOW, fetchImpl });

test('модель пропала из каталога, бесплатная отвечает 404, у третьей скоро дата отключения', async () => {
  const { asked, fetchImpl } = openRouter([
    { id: 'a/dead:free' },
    { id: 'a/live:free', expiration_date: null },
    { id: 'b/paid' },
    { id: 'b/soon', expiration_date: '2027-01-28' },
    { id: 'b/later', expiration_date: '2027-06-01' },
  ]);
  const health = await check(
    ['a/dead:free', 'a/live:free', 'b/paid', 'b/soon', 'b/later', 'c/missing', 'c/missing'],
    fetchImpl,
  );
  assert.deepEqual(health, {
    gone: ['c/missing', 'a/dead:free'],
    expiring: ['b/soon — 2027-01-28'],
    checked: 6,
  });
  assert.deepEqual(asked, ['a/dead:free', 'a/live:free'], 'платным моделям вопросов не задаём');
});

test('перегрузка и сбои — не пропажа модели; без каталога или ключа ничего не известно', async () => {
  for (const status of [429, 502]) {
    const { fetchImpl } = openRouter([{ id: 'a/live:free' }], status);
    assert.deepEqual((await check(['a/live:free'], fetchImpl))?.gone, []);
  }
  assert.equal(await check(['a/live:free'], openRouter([]).fetchImpl), null);
  assert.equal(await check(['a'], (async () => Response.error()) as typeof fetch), null);
  assert.equal(
    await check(['a'], (async () => {
      throw new Error('сеть');
    }) as typeof fetch),
    null,
  );
  assert.equal(
    await checkModels({ baseUrl: 'https://or.test', apiKey: undefined, models: ['a'] }),
    null,
  );
});
