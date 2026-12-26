import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sealToken } from '../platform/token-crypto.js';
import { openTestSql } from '../testing/sql.js';
import { runMigrations } from './migrate.js';
import { MIGRATIONS } from './migration-list.js';

// 0032 (docs/online-booking/0032_online_booking.proposal.sql, docs/ONLINE_BOOKING.md, 4): запись в
// списке дословно совпадает с предложением; в Postgres — ограничения, каскад, доступ, откат.
const doc = (name: string) =>
  readFileSync(new URL(`../../../../docs/online-booking/${name}`, import.meta.url), 'utf8');
const proposal = doc('0032_online_booking.proposal.sql');
const rollback = doc('0032_online_booking.rollback.sql');
const MARKER = '-- 1. Подключение агента к системе записи.';

test('0032: после 0031, текст дословно совпадает с предложением, только добавление', () => {
  const index = MIGRATIONS.findIndex((migration) => migration.id === '0032_online_booking');
  const entry = MIGRATIONS[index]!;
  assert.equal(MIGRATIONS[index - 1]?.id, '0031_bitrix24');
  assert.ok(proposal.includes(MARKER));
  const reviewed = proposal.slice(proposal.indexOf(MARKER)).trimEnd();
  assert.equal(entry.sql.slice(entry.sql.indexOf(MARKER)).trimEnd(), reviewed);
  assert.doesNotMatch(entry.sql, /^\s*(DROP|DELETE|UPDATE|TRUNCATE|ALTER TABLE (?!booking_))\b/im);
});

test('0032 в Postgres: подключение, состояния записи, каскад, откат', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const q = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    sql.runner.query<T>(text, params);
  const rejects = (label: string, run: Promise<unknown>) =>
    assert.rejects(run, /violates|duplicate key/, label);
  const id = (prefix: string, letter: string) => `${prefix}${letter.repeat(24)}`;
  const secret = 'test-secret-test-secret-test-secret';
  const key = sealToken('ag_bk_pub_test', secret, 'booking-key');
  const code = sealToken('hash', secret, 'booking-record');

  for (const letter of ['a', 'b']) {
    await q(
      `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
       VALUES ($1, $2, 'customer_bot', 'draft', 'Агент', 1, 'support_bot')`,
      [`sol-${letter}`, `u-${letter}`],
    );
  }

  // 1. Подключение.
  const connect = (
    letter: string,
    {
      user = 'u-a',
      agent = 'sol-a',
      system = 'altegio',
      location = 760920 as number,
      ...rest
    } = {},
    { sealed = key as string | null, status = 'connected' } = {},
  ) => {
    assert.deepEqual(rest, {});
    return q(
      `INSERT INTO booking_connections (id, user_id, solution_id, system, location_id, form_id, key_enc, status)
       VALUES ($1, $2, $3, $4, $5, 123, $6, $7)`,
      [id('bc', letter), user, agent, system, location, sealed, status],
    );
  };
  await connect('a');
  await rejects('второе действующее у агента', connect('b'));
  await rejects('чужой агент', connect('b', { agent: 'sol-b' }));
  const other = { user: 'u-b', agent: 'sol-b' };
  await rejects('открытый ключ', connect('b', other, { sealed: 'ag_bk_pub_test' }));
  await rejects('Altegio без ключа', connect('b', other, { sealed: null }));
  await rejects('отключено с ключом', connect('b', other, { status: 'disconnected' }));
  await rejects('неизвестная система', connect('b', { ...other, system: 'other' }));
  await rejects('YCLIENTS с ключом', connect('b', { ...other, system: 'yclients' }));
  await rejects('филиал 0', connect('b', { ...other, location: 0 }));
  await connect('b', { ...other, system: 'yclients' }, { sealed: null });
  await rejects(
    'текст ошибки вместо кода',
    q(`UPDATE booking_connections SET last_error_code = 'Access denied'`),
  );

  // 2. Запись в системе бизнеса.
  const book = (letter: string, user = 'u-a', agent = 'sol-a') =>
    q(
      `INSERT INTO agent_bookings (id, user_id, solution_id, channel, service_key, service_name,
         starts_at, ends_at, customer_name, status, confirmed_by)
       VALUES ($1, $2, $3, 'telegram', 'cut', 'Стрижка', now() + interval '1 day',
         now() + interval '1 day 1 hour', 'Анна', 'confirmed', 'auto')`,
      [id('bk', letter), user, agent],
    );
  for (const letter of ['a', 'b', 'c']) await book(letter);
  const external = (
    letter: string,
    state: string,
    record: number | null,
    sealed: string | null,
    { connection = 'a', user = 'u-a', agent = 'sol-a' } = {},
  ) =>
    q(
      `INSERT INTO booking_external (booking_id, user_id, solution_id, connection_id, state, record_id, record_code_enc)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id('bk', letter), user, agent, id('bc', connection), state, record, sealed],
    );
  await rejects('создана без номера', external('a', 'created', null, code));
  await rejects('создана без кода', external('a', 'created', 11, null));
  await rejects('открытый код', external('a', 'created', 11, 'hash'));
  await rejects('пишется, а номер уже есть', external('a', 'creating', 11, null));
  await rejects('чужое подключение', external('a', 'creating', null, null, { connection: 'b' }));
  await external('a', 'creating', null, null);
  await rejects('вторая строка той же записи', external('a', 'creating', null, null));
  const set = (letter: string, change: string, params: unknown[] = []) =>
    q(`UPDATE booking_external SET ${change} WHERE booking_id = '${id('bk', letter)}'`, params);
  await rejects('перенос незаписанной', set('a', `pending_op = 'move'`));
  await set('a', `state = 'created', record_id = 11, record_code_enc = $1`, [code]);
  await rejects('та же запись у двух строк', external('b', 'created', 11, code));
  await rejects('отменена, а код остался', set('a', `state = 'cancelled'`));
  await set('a', `pending_op = 'move'`);

  // Перенос: номер переходит к новой строке, у прежней код стёрт.
  await rejects(
    'перенесена, а перенос ещё идёт',
    set('a', `state = 'moved', record_code_enc = NULL`),
  );
  await set('a', `state = 'moved', record_code_enc = NULL, pending_op = NULL`);
  await external('b', 'created', 11, code);
  await external('c', 'unknown', null, null);

  // Удалили запись — ушла и её строка; отключили — записи остались.
  await q(`DELETE FROM agent_bookings WHERE id = $1`, [id('bk', 'c')]);
  await q(`UPDATE booking_connections SET status = 'disconnected', key_enc = NULL WHERE id = $1`, [
    id('bc', 'a'),
  ]);
  const count = async (table: string) =>
    (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n;
  assert.equal(await count('booking_external'), 2);
  await connect('c');

  // Удалили агента — ни подключений, ни номеров; чужое цело.
  await q(`DELETE FROM solutions WHERE id = 'sol-a'`);
  assert.equal(await count('booking_external'), 0);
  assert.equal(await count('booking_connections'), 1);

  const rls = await q<{ relname: string; relrowsecurity: boolean }>(
    `SELECT relname, relrowsecurity FROM pg_class
     WHERE relname IN ('booking_connections', 'booking_external')
       AND relnamespace = current_schema()::regnamespace`,
  );
  assert.equal(rls.length, 2);
  assert.ok(rls.every((row) => row.relrowsecurity));

  await q(rollback);
  const [gone] = await q<{ a: string | null; b: string | null }>(
    `SELECT to_regclass('booking_connections')::text AS a, to_regclass('booking_external')::text AS b`,
  );
  assert.deepEqual({ ...gone }, { a: null, b: null });
  await q(proposal);
  await connect('b', other);
});
