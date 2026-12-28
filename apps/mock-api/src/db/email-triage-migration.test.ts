import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0028 (docs/product-v2/0028_email_triage.proposal.sql, docs/PRODUCT_V2.md, 2.4, шаг 2a) одобрена
// владельцем в принципе 19.12.2026. Тест: запись в списке дословно совпадает с предложением; в
// Postgres — ограничения ящиков и писем; сроки хранения 30 / 180 дней — запросами, которыми их будет выполнять обход;
// однократный учёт обращения; откат и повторное применение.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/product-v2/${name}`, import.meta.url), 'utf8');
const proposal = doc('0028_email_triage.proposal.sql');
const rollback = doc('0028_email_triage.rollback.sql');

const ACCOUNT = `ma${'a'.repeat(24)}`;
const IMAP = `ma${'c'.repeat(24)}`;
const SEALED = 'v1.aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbb.cccccccccccc';

const MARKER = '-- 1. Ящики владельца.';

test('0028: после 0027, перед 0029, текст дословно совпадает с одобренным', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0028_email_triage');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0027_sales_followups');
  assert.equal(MIGRATIONS[index + 1]?.id, '0029_scenarios');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).replace(/\n+$/, '');
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).replace(/\n+$/, ''), reviewed);
  // Других миграций с этими таблицами нет.
  assert.equal(
    MIGRATIONS.filter((migration) => /email_(accounts|messages)/.test(migration.sql)).length,
    1,
  );
});

test('0028 в Postgres: ящики и письма, сроки хранения; откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string) => sql.runner.query<T>(text, []);
  const rejects = (label: string, text: string) =>
    assert.rejects(() => q(text), /violates|duplicate key|invalid input/, label);

  // Ящики: IMAP — с провайдером, адресом и паролем приложения; пароль стирается при отключении.
  await q(`INSERT INTO email_accounts (id, user_id, kind, inbound_local, status)
           VALUES ('${ACCOUNT}', 'u-a', 'forward', 'salon-k7f3x9q2', 'connected')`);
  await rejects(
    'IMAP без пароля приложения',
    `INSERT INTO email_accounts (id, user_id, kind, provider, address, status)
     VALUES ('ma${'b'.repeat(24)}', 'u-a', 'imap', 'yandex', 'owner@example.com', 'connected')`,
  );
  await rejects(
    'IMAP без провайдера',
    `INSERT INTO email_accounts (id, user_id, kind, address, secret_enc, status)
     VALUES ('ma${'b'.repeat(24)}', 'u-a', 'imap', 'owner@example.com', '${SEALED}', 'connected')`,
  );
  await rejects(
    'пароль не в формате sealToken',
    `INSERT INTO email_accounts (id, user_id, kind, provider, address, secret_enc, status)
     VALUES ('ma${'b'.repeat(24)}', 'u-a', 'imap', 'gmail', 'owner@example.com', 'app-password-plain', 'connected')`,
  );
  await rejects(
    'неизвестный провайдер',
    `INSERT INTO email_accounts (id, user_id, kind, provider, address, secret_enc, status)
     VALUES ('ma${'b'.repeat(24)}', 'u-a', 'imap', 'outlook', 'owner@example.com', '${SEALED}', 'connected')`,
  );
  await q(`INSERT INTO email_accounts (id, user_id, kind, provider, address, secret_enc, status)
           VALUES ('${IMAP}', 'u-a', 'imap', 'yandex', 'owner@example.com', '${SEALED}', 'connected')`);
  await rejects(
    'отключённый ящик хранит пароль',
    `UPDATE email_accounts SET status = 'disconnected' WHERE id = '${IMAP}'`,
  );
  await rejects(
    'адрес пересылки у IMAP',
    `UPDATE email_accounts SET inbound_local = 'salon-zzzzzzzz' WHERE id = '${IMAP}'`,
  );

  // Один ящик подключён один раз, без учёта регистра; отключённый не мешает подключить снова.
  const again = (letter: string, user = 'u-a') =>
    `INSERT INTO email_accounts (id, user_id, kind, provider, address, secret_enc, status)
     VALUES ('ma${letter.repeat(24)}', '${user}', 'imap', 'yandex', 'Owner@Example.com', '${SEALED}', 'connected')`;
  await rejects('тот же ящик второй раз', again('d'));
  await q(again('d', 'u-b'));
  await q(
    `UPDATE email_accounts SET status = 'disconnected', secret_enc = NULL WHERE user_id = 'u-b'`,
  );
  await q(again('e', 'u-b'));

  // Агент ящика — только существующий; удалили агента — ящик остаётся без него.
  await q(`INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
           VALUES ('sol-1', 'u-a', 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`);
  await rejects(
    'несуществующий агент',
    `UPDATE email_accounts SET solution_id = 'sol-none' WHERE id = '${IMAP}'`,
  );
  await q(`UPDATE email_accounts SET solution_id = 'sol-1' WHERE id = '${IMAP}'`);
  await q(`DELETE FROM solutions WHERE id = 'sol-1'`);
  const [orphan] = await q<{ solution_id: string | null; status: string }>(
    `SELECT solution_id, status FROM email_accounts WHERE id = '${IMAP}'`,
  );
  assert.deepEqual(orphan, { solution_id: null, status: 'connected' });

  // Письма: повторная доставка — одна строка; черновик только вместе с состоянием ответа.
  const message = (id: string, key: string, receivedDaysAgo: number, extra = `'none', NULL`) =>
    `INSERT INTO email_messages (id, account_id, user_id, message_key, received_at, from_address,
       body_text, triage_status, reply_status, draft)
     VALUES ('${id}', '${IMAP}', 'u-a', '${key}', now() - interval '${receivedDaysAgo} days',
       'client@example.com', 'Здравствуйте, сколько стоит?', 'queued', ${extra})`;
  const id = (letter: string) => `em${letter.repeat(24)}`;
  await q(message(id('a'), 'a'.repeat(64), 1));
  await rejects('повторная доставка', message(id('b'), 'a'.repeat(64), 1));
  await rejects('черновик ждёт без текста', message(id('b'), 'b'.repeat(64), 1, `'pending', NULL`));
  await rejects(
    'текст черновика без состояния',
    message(id('b'), 'b'.repeat(64), 1, `'none', 'Добрый день!'`),
  );
  await rejects('пустой адрес для ответа', `UPDATE email_messages SET reply_to = ''`);
  await q(`UPDATE email_messages SET reply_to = 'daria@example.com' WHERE id = '${id('a')}'`);
  await rejects('неверный ключ письма', message(id('b'), 'not-a-sha256', 1));
  await rejects(
    'неизвестная категория',
    `UPDATE email_messages SET category = 'urgent' WHERE id = '${id('a')}'`,
  );
  await rejects(
    'отправлено без времени ответа',
    `UPDATE email_messages SET reply_status = 'sent', draft = 'Добрый день!' WHERE id = '${id('a')}'`,
  );
  await rejects(
    'стёрт, но текст остался',
    `UPDATE email_messages SET body_purged_at = now() WHERE id = '${id('a')}'`,
  );

  // Обращение тарифа — один раз: второй перевод в 'done' не находит строк.
  const finish = () =>
    q(`UPDATE email_messages SET triage_status = 'done', category = 'lead', summary = 'Клиент спрашивает цену.'
       WHERE id = '${id('a')}' AND triage_status = 'queued' RETURNING id`);
  assert.equal((await finish()).length, 1);
  assert.equal((await finish()).length, 0);

  // Сроки хранения: текст — 30 дней, строка — 180 дней.
  await q(message(id('c'), 'c'.repeat(64), 45));
  await q(message(id('d'), 'd'.repeat(64), 200));
  const purged = await q(
    `UPDATE email_messages SET body_text = NULL, body_purged_at = now()
     WHERE body_text IS NOT NULL AND received_at < now() - interval '30 days' RETURNING id`,
  );
  assert.deepEqual(purged.map((row) => row.id).sort(), [id('c'), id('d')]);
  const expired = await q(
    `DELETE FROM email_messages WHERE received_at < now() - interval '180 days' RETURNING id`,
  );
  assert.deepEqual(
    expired.map((row) => row.id),
    [id('d')],
  );
  const left = await q<{ id: string; has_text: boolean }>(
    `SELECT id, body_text IS NOT NULL AS has_text FROM email_messages ORDER BY id`,
  );
  assert.deepEqual(
    [...left],
    [
      { id: id('a'), has_text: true },
      { id: id('c'), has_text: false },
    ],
  );
  const indexes = await q<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'email_messages'`,
  );
  const names = indexes.map((row) => row.indexname);
  assert.ok(names.includes('email_messages_purge'));
  assert.ok(names.includes('email_messages_expiry'));

  // Удаление ящика убирает его письма; доступ только серверу.
  await q(`DELETE FROM email_accounts WHERE id = '${IMAP}'`);
  assert.equal((await q(`SELECT 1 FROM email_messages`)).length, 0);
  const rls = await q<{ relrowsecurity: boolean }>(
    `SELECT relrowsecurity FROM pg_class
     WHERE relname IN ('email_accounts', 'email_messages') AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(rls.length, 2);
  assert.ok(rls.every((row) => row.relrowsecurity));

  // Откат и повторное применение.
  await q(rollback);
  const tables = await q(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema()
     AND table_name IN ('email_accounts', 'email_messages')`,
  );
  assert.equal(tables.length, 0);
  await q(proposal);
  await q(`INSERT INTO email_accounts (id, user_id, kind, inbound_local, status)
           VALUES ('${ACCOUNT}', 'u-a', 'forward', 'salon-k7f3x9q2', 'connected')`);
});
