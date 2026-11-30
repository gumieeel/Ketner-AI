import assert from 'node:assert/strict';
import test from 'node:test';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { createTelegramChannelStore } from './channel-store.js';
import { attachTelegramChannelStore } from './db.js';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

test('каналы Telegram в Postgres: подключение, перезапуск, отключение, удаление решения', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  for (const id of ['sol-a', 'sol-b']) {
    await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, active_version, template)
             VALUES ('${id}', 'u-t', 'customer_bot', 'active', 'Бот', 1, 1, 'customer_bot')`);
  }

  const store = createTelegramChannelStore({ secret: 'server-secret' });
  await attachTelegramChannelStore(sql.runner, store);
  const { channel, webhookSecret } = await store.connect({
    userId: 'u-t',
    solutionId: 'sol-a',
    telegramBotId: 123456789,
    username: 'shop_bot',
    token: TOKEN,
  });

  // В строке нет открытого токена; после «перезапуска» токен и секрет читаются.
  const rows = await q<Record<string, unknown>>('SELECT * FROM telegram_channels');
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(TOKEN));
  const restarted = createTelegramChannelStore({ secret: 'server-secret' });
  await attachTelegramChannelStore(sql.runner, restarted);
  assert.equal(restarted.tokenOf(channel.id), TOKEN);
  assert.equal(restarted.verifyWebhookSecret(channel.id, webhookSecret), true);
  assert.equal(restarted.holderOf(123456789)?.solutionId, 'sol-a');
  // Сменился BETTER_AUTH_SECRET — токен не прочитать.
  const rekeyed = createTelegramChannelStore({ secret: 'new-secret' });
  await attachTelegramChannelStore(sql.runner, rekeyed);
  assert.equal(rekeyed.tokenOf(channel.id), undefined);

  // Тот же бот ко второму решению база не пустит, пока канал держит бота.
  await assert.rejects(
    () =>
      restarted.connect({
        userId: 'u-t',
        solutionId: 'sol-b',
        telegramBotId: 123456789,
        username: 'shop_bot',
        token: TOKEN,
      }),
    /duplicate key/,
  );
  assert.equal(restarted.forSolution('sol-b'), undefined, 'в памяти не осталось');

  await restarted.disconnect(channel.id);
  const [off] = await q<{
    status: string;
    token_enc: string | null;
    webhook_secret_hash: string | null;
  }>(`SELECT status, token_enc, webhook_secret_hash FROM telegram_channels WHERE id = $1`, [
    channel.id,
  ]);
  assert.deepEqual(off, { status: 'disconnected', token_enc: null, webhook_secret_hash: null });
  // Отключённый канал бота не держит.
  await restarted.connect({
    userId: 'u-t',
    solutionId: 'sol-b',
    telegramBotId: 123456789,
    username: 'shop_bot',
    token: TOKEN,
  });

  // Удаление решения — канал уходит каскадом.
  await q(`DELETE FROM solutions WHERE id = 'sol-b'`);
  const left = await q<{ solution_id: string }>('SELECT solution_id FROM telegram_channels');
  assert.deepEqual(
    left.map((row) => row.solution_id),
    ['sol-a'],
  );
});
