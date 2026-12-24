import assert from 'node:assert/strict';
import test from 'node:test';
import type { SqlRunner } from '../code/postgres-driver.js';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { AccountErasure } from '../platform/account-erasure.js';
import { openTestSql } from '../testing/sql.js';
import { registerMailErasure } from './erasure.js';
import {
  MemoryMailStore,
  PostgresMailStore,
  type IncomingLetter,
  type MailStore,
} from './mail-store.js';
import { createMailStyleStore } from './style.js';
import type { Letter, MailTriage } from './triage.js';

// Один набор на память и Postgres: поведение хранилищ совпадает.

const SECRET = 'mail-store-test-secret-at-least-32-chars';
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const triage = (extra: Partial<MailTriage> = {}): MailTriage => ({
  category: 'lead',
  summary: 'Дарья спрашивает цену',
  tasks: [{ text: 'Назвать цену', due: null }],
  amounts: [{ value: 15000, currency: 'KZT', what: 'стрижка' }],
  needsReply: true,
  ...extra,
});

const incoming = (
  id: string | null,
  letter: Partial<Letter> = {},
  extra: Partial<IncomingLetter> = {},
): IncomingLetter => ({
  letter: {
    fromAddress: 'daria@example.com',
    fromName: 'Дарья',
    subject: 'Вопрос',
    text: 'Сколько стоит стрижка?',
    headers: {},
    receivedAt: ago(1),
    ...letter,
  },
  messageId: id,
  replyTo: null,
  triage: null,
  ...extra,
});

const box = (userId: string, address = 'owner@example.com') => ({
  userId,
  provider: 'yandex' as const,
  address,
  password: 'app-password-1',
});

async function eachStore(
  t: test.TestContext,
  body: (store: MailStore, sql: SqlRunner | null) => Promise<void>,
) {
  await t.test('память', () => body(new MemoryMailStore(SECRET), null));
  await t.test('Postgres', async (t) => {
    const sql = await openTestSql();
    if (!sql) {
      t.skip('нет PGlite и TEST_DATABASE_URL');
      return;
    }
    t.after(() => sql.close());
    await runMigrations(sql.db, MIGRATIONS);
    await body(new PostgresMailStore(sql.runner, SECRET), sql.runner);
  });
}

test('ящик: подключить, заменить пароль, отключить, подключить снова', async (t) => {
  await eachStore(t, async (store, sql) => {
    const first = await store.connect(box('u-a'));
    assert.match(first.id, /^ma[0-9a-v]{24}$/);
    assert.equal(first.status, 'connected');
    assert.equal(first.cursor, null);
    assert.ok(!JSON.stringify(first).includes('app-password'), 'пароля в ящике нет');
    assert.equal(await store.password(first.id), 'app-password-1');
    if (sql) {
      const [row] = await sql.query<{ secret_enc: string }>(
        `SELECT secret_enc FROM email_accounts`,
        [],
      );
      assert.ok(!row!.secret_enc.includes('app-password-1'), 'в базе — только шифр');
      const other = new PostgresMailStore(sql, 'another-secret-at-least-32-characters-long');
      assert.equal(await other.password(first.id), null, 'чужим ключом не читается');
    }

    // Неверный пароль: предупреждаем один раз, ящик не обходим; новый пароль возвращает его.
    await store.polled(first.id, { uidValidity: 4_294_967_295, lastUid: 17 });
    assert.equal(await store.pollFailed(first.id, 'ETIMEDOUT', false), false);
    assert.equal((await store.toPoll(10)).length, 1);
    assert.equal(await store.pollFailed(first.id, 'AUTHENTICATIONFAILED', true), true);
    assert.equal(await store.pollFailed(first.id, 'AUTHENTICATIONFAILED', true), false);
    assert.deepEqual(await store.toPoll(10), []);
    assert.equal((await store.accountsOf('u-a'))[0]!.status, 'auth_failed');
    const again = await store.connect({ ...box('u-a', ' Owner@Example.com '), password: 'new' });
    assert.equal(again.id, first.id, 'тот же ящик — та же строка');
    assert.equal(again.lastErrorCode, null);
    assert.deepEqual(again.cursor, { uidValidity: 4_294_967_295, lastUid: 17 });
    assert.equal(await store.password(first.id), 'new');

    // Чужой ящик не отключить; отключение стирает пароль.
    assert.equal(await store.disconnect('u-b', first.id), false);
    assert.equal(await store.disconnect('u-a', first.id), true);
    assert.equal(await store.disconnect('u-a', first.id), false);
    assert.equal(await store.password(first.id), null);
    assert.deepEqual(await store.accountsOf('u-a'), []);
    await store.polled(first.id, { uidValidity: 1, lastUid: 99 });

    const revived = await store.connect(box('u-a'));
    assert.equal(revived.id, first.id);
    assert.equal(revived.cursor, null, 'после отключения — снова только последние дни');

    // Тот же адрес у другого владельца — отдельный ящик; две вкладки сразу — один.
    const pair = await Promise.all([store.connect(box('u-b')), store.connect(box('u-b'))]);
    assert.equal(pair[0].id, pair[1].id);
    assert.notEqual(pair[0].id, first.id);
    assert.equal((await store.accountsOf('u-b')).length, 1);
  });
});

test('обход: давно не тронутый ящик — первым, сбойный не держит очередь', async (t) => {
  await eachStore(t, async (store) => {
    const read = await store.connect(box('u-a', 'a@example.com'));
    const fresh = await store.connect(box('u-b', 'b@example.com'));
    await store.polled(read.id, { uidValidity: 1, lastUid: 1 });
    assert.deepEqual(
      (await store.toPoll(10)).map((row) => row.id),
      [fresh.id, read.id],
    );
    await store.pollFailed(fresh.id, 'ETIMEDOUT', false);
    assert.deepEqual(
      (await store.toPoll(1)).map((row) => row.id),
      [read.id],
    );
  });
});

test('письма: повтор — одна строка, обращение — один раз, рассылка без текста', async (t) => {
  await eachStore(t, async (store, sql) => {
    const account = await store.connect(box('u-a'));
    const lead = incoming('<1@example.com>', {}, { replyTo: 'client@example.com' });
    assert.equal(await store.add(account.id, lead), true);
    assert.equal(await store.add(account.id, lead), false);
    // Без Message-ID ключ — отправитель, тема и дата.
    const bare = incoming(null, { subject: 'Без id' });
    assert.equal(await store.add(account.id, bare), true);
    assert.equal(await store.add(account.id, bare), false);
    // Рассылка: в очередь не идёт, текст не хранится.
    await store.add(
      account.id,
      incoming(
        '<news@example.com>',
        { text: 'Скидки недели' },
        {
          triage: triage({
            category: 'newsletter',
            summary: null,
            tasks: [],
            amounts: [],
            needsReply: false,
          }),
        },
      ),
    );
    const queue = await store.queued(10, 10);
    assert.equal(queue.length, 2);
    const [message] = queue;
    assert.match(message!.id, /^em[0-9a-v]{24}$/);
    assert.equal(message!.userId, 'u-a');
    assert.equal(message!.replyTo, 'client@example.com');
    assert.equal(message!.headerMessageId, '<1@example.com>');
    assert.equal(message!.receivedAt, lead.letter.receivedAt);
    assert.equal(message!.text, 'Сколько стоит стрижка?');

    // Два обхода сразу (выкладка): засчитывается один.
    const done = await Promise.all([
      store.finish(message!.id, triage(), 'Здравствуйте! Уточним и ответим.'),
      store.finish(message!.id, triage(), null),
    ]);
    assert.deepEqual(done.sort(), [false, true]);
    assert.equal(await store.fail(message!.id), false, 'готовое не портится');
    assert.equal(await store.fail(queue[1]!.id), true);
    assert.equal(await store.finish(queue[1]!.id, triage(), null), false);
    assert.deepEqual(await store.queued(10, 10), []);
    if (sql) {
      const [news] = await sql.query<Record<string, unknown>>(
        `SELECT body_text, category, triage_status FROM email_messages WHERE category = 'newsletter'`,
        [],
      );
      assert.deepEqual(news, {
        body_text: null,
        category: 'newsletter',
        triage_status: 'skipped',
      });
      const [saved] = await sql.query<Record<string, unknown>>(
        `SELECT tasks, needs_reply FROM email_messages WHERE id = $1`,
        [message!.id],
      );
      assert.deepEqual(saved, { tasks: triage().tasks, needs_reply: true });
    }

    // Отключили и подключили снова: разобранное письмо второй раз не разбирается.
    await store.add(account.id, incoming('<2@example.com>'));
    await store.disconnect('u-a', account.id);
    assert.deepEqual(await store.queued(10, 10), [], 'отключённый ящик не разбираем');
    assert.equal(await store.add(account.id, incoming('<3@example.com>')), false);
    await store.connect(box('u-a'));
    assert.equal(await store.add(account.id, lead), false);
    assert.equal((await store.queued(10, 10)).length, 1);
  });
});

test('очередь: большой ящик не вытесняет маленький', async (t) => {
  await eachStore(t, async (store) => {
    const big = await store.connect(box('u-a', 'big@example.com'));
    const small = await store.connect(box('u-b', 'small@example.com'));
    for (let index = 0; index < 5; index += 1) {
      await store.add(big.id, incoming(`<big-${index}@example.com>`));
    }
    await store.add(small.id, incoming('<small@example.com>'));
    const accounts = (await store.queued(10, 2)).map((row) => row.accountId);
    assert.deepEqual(accounts, [big.id, big.id, small.id]);
    assert.equal((await store.queued(2, 2)).length, 2);
  });
});

test('чужие данные: длинное, NUL и негодные адреса не роняют запись', async (t) => {
  await eachStore(t, async (store) => {
    const account = await store.connect(box('u-a'));
    const added = await store.add(
      account.id,
      incoming(
        `<${'x'.repeat(1_500)}@example.com>`,
        {
          fromAddress: '',
          fromName: `Имя\u0000\r\nBcc: x@example.com ${'я'.repeat(400)}`,
          subject: `Тема\u0000\n${'т'.repeat(900)}`,
          text: `Текст\u0000 ${'слово '.repeat(3_000)}`,
        },
        { replyTo: `${'a'.repeat(400)}@example.com` },
      ),
    );
    assert.equal(added, true);
    const [row] = await store.queued(1, 1);
    assert.equal(row!.headerMessageId, null);
    assert.equal(row!.replyTo, null);
    assert.equal(row!.fromAddress, 'unknown');
    assert.ok(row!.fromName!.startsWith('Имя Bcc:') && row!.fromName!.length <= 200);
    assert.ok(row!.subject!.length <= 500);
    assert.ok(row!.text!.length <= 8_000);
    assert.ok(!JSON.stringify(row).includes('\\u0000'));
  });
});

test('сроки хранения: текст — 30 дней, строка — 180', async (t) => {
  await eachStore(t, async (store) => {
    const account = await store.connect(box('u-a'));
    for (const days of [1, 29, 31, 179, 181]) {
      await store.add(account.id, incoming(`<${days}@example.com>`, { receivedAt: ago(days) }));
    }
    const now = new Date().toISOString();
    assert.deepEqual(await store.purge(now), { bodies: 2, rows: 1 });
    assert.deepEqual(await store.purge(now), { bodies: 0, rows: 0 });
    // Без текста разбирать нечего: из очереди такие письма уходят.
    assert.equal((await store.queued(10, 10)).length, 2);
  });
});

test('удаление аккаунта: ящики и письма владельца, чужие остаются', async (t) => {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return;
  }
  t.after(() => sql.close());
  const registry = new AccountErasure();
  const styles = createMailStyleStore();
  registerMailErasure(registry, { sql: () => sql.runner, styles });
  const counts = (report: { steps: { items: { count: number }[] }[] }) =>
    report.steps[0]!.items.map((item) => item.count);

  // До миграции 0028 шаг проходит и ничего не находит.
  const before = await registry.erase('u-a');
  assert.equal(before.complete, true);
  assert.deepEqual(counts(before), [0, 0, 0]);

  await runMigrations(sql.db, MIGRATIONS);
  const store = new PostgresMailStore(sql.runner, SECRET);
  const mine = await store.connect(box('u-a'));
  const other = await store.connect(box('u-b'));
  await store.add(mine.id, incoming('<1@example.com>'));
  await store.add(mine.id, incoming('<2@example.com>'));
  await store.add(other.id, incoming('<1@example.com>'));

  await styles.set('u-a', { note: 'Коротко', samples: [] });
  await styles.set('u-b', { note: 'Подробно', samples: [] });
  assert.deepEqual(counts(await registry.preview('u-a')), [1, 2, 1]);
  assert.ok(styles.of('u-a'));
  assert.equal((await store.accountsOf('u-a')).length, 1, 'сводка ничего не удаляет');
  const report = await registry.erase('u-a');
  assert.equal(report.complete, true);
  assert.deepEqual(counts(report), [1, 2, 1]);
  assert.deepEqual([styles.of('u-a'), styles.of('u-b')?.note], [null, 'Подробно']);
  assert.match(report.steps[0]!.notes[0]!, /отозвать их может только владелец/);
  assert.deepEqual(await store.accountsOf('u-a'), []);
  assert.deepEqual(
    (await store.queued(10, 10)).map((row) => row.userId),
    ['u-b'],
  );

  // База не подключена — шаг честно падает.
  const broken = new AccountErasure();
  registerMailErasure(broken, { sql: () => null, styles });
  assert.equal((await broken.erase('u-a')).complete, false);
});

test('недельный отчёт: разобранные моделью и ответы по черновикам — в своей неделе', async (t) => {
  await eachStore(t, async (store) => {
    const mine = await store.connect(box('u-a'));
    const other = await store.connect(box('u-b', 'b@example.com'));
    const silent = await store.connect(box('u-c', 'c@example.com'));
    for (const id of ['1', '2', '3', '4']) await store.add(mine.id, incoming(`<${id}@x>`));
    await store.add(mine.id, incoming('<5@x>', {}, { triage: triage({ category: 'newsletter' }) }));
    await store.add(other.id, incoming('<1@x>'));
    await store.add(silent.id, incoming('<1@x>'));
    const queued = await store.queued(10, 10);
    const of = (userId: string) => queued.filter((item) => item.userId === userId);
    const [first, second, third] = of('u-a');
    await store.finish(first!.id, triage(), 'Черновик');
    await store.finish(second!.id, triage(), 'Черновик');
    await store.finish(third!.id, triage(), null);
    await store.finish(of('u-b')[0]!.id, triage(), 'Черновик');
    await store.close('u-a', first!.id, true); // ответил по черновику
    await store.close('u-a', second!.id, false); // отвечать не будет
    await store.close('u-a', third!.id, true); // ответил, но черновика не было
    const [from, to] = [ago(1), ago(-1)];
    const counts = await store.weekCounts(from, to);
    assert.deepEqual(
      counts.sort((a, b) => a.userId.localeCompare(b.userId)),
      [
        { userId: 'u-a', triaged: 3, answered: 1 },
        { userId: 'u-b', triaged: 1, answered: 0 },
      ],
    );
    assert.deepEqual(await store.weekCounts(ago(8), from), []);
  });
});

test('обращения тарифа: только разобранные моделью, за период и по владельцам', async (t) => {
  await eachStore(t, async (store) => {
    const mine = await store.connect(box('u-a'));
    const other = await store.connect(box('u-b', 'b@example.com'));
    await store.add(mine.id, incoming('<1@x>'));
    await store.add(mine.id, incoming('<2@x>'));
    await store.add(mine.id, incoming('<3@x>', {}, { triage: triage({ category: 'newsletter' }) }));
    await store.add(other.id, incoming('<1@x>'));
    const [first, second] = (await store.queued(10, 10)).filter((item) => item.userId === 'u-a');
    const theirs = (await store.queued(10, 10)).find((item) => item.userId === 'u-b')!;
    await store.finish(first!.id, triage(), null);
    await store.finish(first!.id, triage(), null);
    await store.fail(second!.id);
    await store.finish(theirs.id, triage(), null);
    const [from, to] = [ago(1), ago(-1)];
    assert.deepEqual(await store.countTriaged(from, to, 'u-a'), [{ userId: 'u-a', count: 1 }]);
    assert.equal((await store.countTriaged(from, to)).length, 2);
    assert.deepEqual(await store.countTriaged(ago(3), from), []);
    // Отключённый ящик обращений не возвращает, а пароль без подключения не выдаётся.
    await store.disconnect('u-a', mine.id);
    assert.equal(await store.password(mine.id), null);
    assert.deepEqual(await store.countTriaged(from, to, 'u-a'), [{ userId: 'u-a', count: 1 }]);
  });
});

test('письма отключённого ящика стираются раньше срока; счёт обращений остаётся', async (t) => {
  await eachStore(t, async (store, sql) => {
    const gone = await store.connect(box('u-a'));
    const live = await store.connect(box('u-a', 'live@example.com'));
    const other = await store.connect(box('u-b'));
    for (const id of [gone.id, live.id, other.id]) await store.add(id, incoming('<1@x>'));
    await store.add(gone.id, incoming('<2@x>'));
    await store.add(gone.id, incoming('<3@x>', {}, { triage: triage({ category: 'newsletter' }) }));
    const queue = await store.queued(10, 10);
    const done = queue.find((item) => item.accountId === gone.id)!;
    await store.finish(done.id, triage({ needsReply: true }), 'Здравствуйте!');
    assert.equal(await store.close('u-a', done.id, true), true);
    assert.equal(await store.leftover('u-a'), 0, 'ящик ещё подключён');
    assert.equal(await store.eraseLeftover('u-a'), 0);

    await store.disconnect('u-a', gone.id);
    await store.disconnect('u-b', other.id);
    assert.equal(await store.leftover('u-a'), 3);
    assert.equal(await store.eraseLeftover('u-a'), 3);
    assert.equal(await store.leftover('u-a'), 0);
    assert.equal(await store.eraseLeftover('u-a'), 0, 'повтор ничего не меняет');
    assert.equal(await store.leftover('u-b'), 1, 'чужие письма на месте');
    const [from, to] = [ago(1), ago(-1)];
    assert.deepEqual(await store.countTriaged(from, to, 'u-a'), [{ userId: 'u-a', count: 1 }]);
    const left = (await store.queued(10, 10)).filter((item) => item.userId === 'u-a');
    assert.deepEqual(
      left.map((item) => item.accountId),
      [live.id],
      'письма подключённого ящика на месте',
    );
    if (sql) {
      const rows = await sql.query<Record<string, unknown>>(
        `SELECT from_address, from_name, reply_to, subject, header_message_id, body_text, summary,
                draft, tasks, amounts, category
           FROM email_messages WHERE account_id = $1`,
        [gone.id],
      );
      const { from_address, tasks, amounts, ...rest } = rows[0]!;
      assert.equal(rows.length, 1);
      assert.deepEqual([from_address, tasks, amounts], ['unknown', [], []]);
      assert.ok(
        Object.values(rest).every((value) => value === null),
        JSON.stringify(rest),
      );
    }

    // Ящик подключили снова: стёртое не всплывает и второй раз обращением не становится.
    await store.connect(box('u-a'));
    assert.equal(await store.add(gone.id, incoming('<1@x>')), false);
    assert.deepEqual(await store.waiting('u-a', ago(7), 10), []);
    const digest = await store.digest('u-a', { since: from, until: to, today: '2026-12-24' }, 5);
    assert.deepEqual(digest.counts, [{ category: null, count: 1 }], 'только письмо другого ящика');
  });
});

test('агент ящика: выбирает владелец, письма его знают, переподключение сохраняет', async (t) => {
  await eachStore(t, async (store, sql) => {
    if (sql) {
      await sql.query(
        `INSERT INTO solutions (id, user_id, type, status, name, current_version, template)
         VALUES ('sol-1', 'u-a', 'customer_bot', 'active', 'Агент', 1, 'support_bot')`,
        [],
      );
    }
    const account = await store.connect(box('u-a'));
    assert.equal(account.solutionId, null);
    assert.equal(await store.setAgent('u-b', account.id, 'sol-1'), null, 'чужой ящик');
    assert.equal((await store.setAgent('u-a', account.id, 'sol-1'))?.solutionId, 'sol-1');
    await store.add(account.id, incoming('<1@x>'));
    assert.equal((await store.queued(10, 10))[0]!.solutionId, 'sol-1');
    await store.disconnect('u-a', account.id);
    assert.equal(await store.setAgent('u-a', account.id, null), null, 'отключённый ящик');
    assert.equal((await store.connect(box('u-a'))).solutionId, 'sol-1');
    assert.equal((await store.setAgent('u-a', account.id, null))?.solutionId, null);
  });
});

test('«Входящие»: письма, которые ждут владельца; закрывает их только он и один раз', async (t) => {
  await eachStore(t, async (store, sql) => {
    const mine = await store.connect(box('u-a'));
    const other = await store.connect(box('u-b'));
    const add = async (id: string, days: number, extra: Partial<IncomingLetter> = {}) => {
      await store.add(mine.id, incoming(id, { subject: id, receivedAt: ago(days) }, extra));
      return (await store.queued(100, 100)).find((item) => item.subject === id)?.id ?? '';
    };
    const drafted = await add('с черновиком', 1);
    await store.finish(drafted, triage(), 'Здравствуйте!');
    const plain = await add('без черновика', 2);
    await store.finish(plain, triage(), null);
    const broken = await add('без разбора', 3);
    await store.fail(broken);
    await store.finish(await add('ответ не нужен', 1), triage({ needsReply: false }), null);
    await store.finish(await add('старое', 8), triage(), 'Поздно');
    await add('рассылка', 1, { triage: triage({ needsReply: false }) });
    await add('в очереди', 1);
    await store.add(other.id, incoming('<чужое@x>'));

    const waiting = await store.waiting('u-a', ago(7), 10);
    assert.deepEqual(
      waiting.map((item) => [item.id, item.sorted, item.draft]),
      [
        [drafted, true, 'Здравствуйте!'],
        [plain, true, null],
        [broken, false, null],
      ],
    );
    assert.equal(waiting[0]!.account, 'owner@example.com');
    assert.equal(waiting[0]!.summary, 'Дарья спрашивает цену');
    assert.equal(waiting[0]!.text, 'Сколько стоит стрижка?');
    assert.equal((await store.waiting('u-a', ago(7), 1)).length, 1);
    assert.deepEqual(await store.waiting('u-b', ago(7), 10), []);

    assert.equal(await store.close('u-b', drafted, true), false, 'чужое письмо');
    assert.deepEqual(
      await Promise.all([store.close('u-a', drafted, true), store.close('u-a', drafted, false)]),
      [true, false],
      'два нажатия сразу',
    );
    assert.equal(await store.close('u-a', plain, true), true);
    assert.equal(await store.close('u-a', broken, false), true);
    assert.deepEqual(await store.waiting('u-a', ago(7), 10), []);
    if (sql) {
      const rows = await sql.query<{ reply_status: string; replied: boolean }>(
        `SELECT reply_status, replied_at IS NOT NULL AS replied FROM email_messages
          WHERE id = ANY($1::text[]) ORDER BY received_at DESC`,
        [[drafted, plain, broken]],
      );
      assert.deepEqual(
        rows.map((row) => [row.reply_status, row.replied]),
        [
          ['sent', true],
          ['none', false],
          ['none', false],
        ],
      );
    }

    const last = await add('ещё одно', 1);
    await store.finish(last, triage(), 'Черновик');
    await store.disconnect('u-a', mine.id);
    assert.deepEqual(await store.waiting('u-a', ago(7), 10), [], 'ящик отключён');
    assert.equal(await store.close('u-a', last, true), false);
  });
});

test('сводка: письма за период, ответы, счета и задачи со сроком сегодня', async (t) => {
  await eachStore(t, async (store) => {
    const today = '2026-12-24';
    const mine = await store.connect(box('u-a'));
    const second = await store.connect(box('u-a', 'second@example.com'));
    const other = await store.connect(box('u-b'));
    assert.deepEqual((await store.owners()).sort(), ['u-a', 'u-b']);
    const add = async (
      account: string,
      id: string,
      days: number,
      done: Partial<MailTriage> | null,
      letter: Partial<Letter> = {},
    ) => {
      await store.add(account, incoming(id, { subject: id, receivedAt: ago(days), ...letter }));
      const row = (await store.queued(100, 100)).find((item) => item.subject === id)!;
      if (done) await store.finish(row.id, triage({ tasks: [], amounts: [], ...done }), null);
      return row.id;
    };
    const due = (text: string, date: string | null) => ({ text, due: date });
    await add(mine.id, 'заявка', 2, { summary: 'Спрашивает цену' });
    await add(second.id, 'без имени', 1, { summary: null }, { fromName: null });
    const closed = await add(mine.id, 'закрыто', 1, {});
    await store.close('u-a', closed, true);
    await add(mine.id, 'счёт', 1, {
      category: 'invoice',
      needsReply: false,
      amounts: [
        { value: 15000, currency: 'KZT', what: 'аренда' },
        { value: 20.5, currency: null, what: 'свет' },
      ],
      tasks: [due('Оплатить аренду', today), due('Оплатить свет', '2026-12-25')],
    });
    await add(mine.id, 'старая задача', 9, {
      category: 'supplier',
      needsReply: false,
      amounts: [{ value: 7, currency: 'USD', what: 'не счёт' }],
      tasks: [due('Без срока', null), due('Забрать заказ', today)],
    });
    await add(mine.id, 'в очереди', 1, null);
    await store.add(
      mine.id,
      incoming('рассылка', {}, { triage: triage({ category: 'newsletter', needsReply: false }) }),
    );
    await add(other.id, 'чужое', 1, { tasks: [due('Чужая задача', today)] });

    const period = { since: ago(1), until: ago(-1), today };
    const digest = await store.digest('u-a', period, 10);
    assert.deepEqual(
      Object.fromEntries(digest.counts.map((item) => [String(item.category), item.count])),
      { lead: 3, invoice: 1, supplier: 1, newsletter: 1, null: 1 },
    );
    assert.deepEqual(digest.toAnswer, {
      total: 2,
      items: [
        { from: 'daria@example.com', about: 'без имени' },
        { from: 'Дарья', about: 'Спрашивает цену' },
      ],
    });
    assert.deepEqual(digest.invoices, {
      total: 2,
      items: [
        { value: 15000, currency: 'KZT', what: 'аренда', from: 'Дарья' },
        { value: 20.5, currency: null, what: 'свет', from: 'Дарья' },
      ],
    });
    assert.deepEqual(digest.tasks, {
      total: 2,
      items: [
        { text: 'Оплатить аренду', from: 'Дарья' },
        { text: 'Забрать заказ', from: 'Дарья' },
      ],
    });
    const short = await store.digest('u-a', period, 1);
    assert.deepEqual([short.toAnswer.total, short.toAnswer.items.length], [2, 1]);
    assert.deepEqual([short.tasks.total, short.tasks.items.length], [2, 1]);

    // Письма пришли не в этот период, а задачи дня — всё равно есть.
    const empty = await store.digest('u-a', { ...period, until: ago(0.5) }, 10);
    assert.deepEqual(
      [empty.counts, empty.toAnswer.total, empty.invoices.total, empty.tasks.total],
      [[], 0, 0, 2],
    );

    await store.disconnect('u-a', mine.id);
    const left = await store.digest('u-a', period, 10);
    assert.deepEqual([left.counts, left.tasks.total], [[{ category: 'lead', count: 1 }], 0]);
    await store.disconnect('u-a', second.id);
    assert.deepEqual(await store.owners(), ['u-b']);
  });
});

test('ящики без чтения: сбой и пропавший обход; предел, неверный пароль и отключённые — нет', async (t) => {
  await eachStore(t, async (store) => {
    // «Не читали с завтрашнего дня»: так стареют все ящики сразу, без ожидания.
    const later = ago(-1);
    const connect = (name: string) => store.connect(box(`u-${name}`, `${name}@example.com`));
    const names = ['silent', 'failing', 'limited', 'password', 'gone'] as const;
    const ids = Object.fromEntries(
      await Promise.all(names.map(async (name) => [name, (await connect(name)).id])),
    ) as Record<(typeof names)[number], string>;
    assert.deepEqual(await store.unread(ago(1)), [], 'подключены только что');
    await store.polled(ids.failing, { uidValidity: 1, lastUid: 1 });
    await store.pollFailed(ids.failing, 'ETIMEDOUT', false);
    await store.pollFailed(ids.limited, 'daily_limit', false);
    await store.pollFailed(ids.password, 'auth', true);
    await store.disconnect('u-gone', ids.gone);
    assert.deepEqual(await store.unread(ago(1)), [], 'сбой был, но сутки не прошли');
    assert.deepEqual(
      (await store.unread(later)).sort((a, b) => a.userId.localeCompare(b.userId)),
      [
        { userId: 'u-failing', code: 'ETIMEDOUT' },
        { userId: 'u-silent', code: null },
      ],
    );
  });
});
