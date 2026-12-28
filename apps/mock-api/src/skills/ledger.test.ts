import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { siteLink, type CommandReply } from '../owner-commands/run.js';
import { createLedgerRouter } from '../routes/ledger.js';
import { ledgerHoldoutLocked, ledgerMisses, loadLedgerSet } from '../scripts/eval-ledger.js';
import { openTestSql } from '../testing/sql.js';
import { DealStore } from './deal-store.js';
import { newDeal, type Deal } from './deals.js';
import { LedgerCommands } from './ledger-commands.js';
import { aboutMoney, ledgerSchema, type NewEntry } from './ledger-parse.js';
import { LedgerStore } from './ledger-store.js';
import { dayOf, entryLine, periodDays, totalsOf } from './ledger.js';

/** Доходы и расходы: слова → записи, итоги, кнопки, кабинет. База настоящая, модели нет. */

const NOW = Date.UTC(2027, 0, 13, 12);
const TODAY = '2027-01-13';
const HOSTILE = '<a href="https://evil.example">x</a>';

test('периоды: дни включительно, идущий месяц — против тех же чисел прошлого', () => {
  const days = (period: Parameters<typeof periodDays>[0], today = TODAY) => {
    const range = periodDays(period, today);
    return range && [range.from, range.to, range.previous.from, range.previous.to, range.title];
  };
  assert.deepEqual(days('week'), [
    '2027-01-07',
    '2027-01-13',
    '2026-12-31',
    '2027-01-06',
    'за 7 дней',
  ]);
  assert.deepEqual(days('last_week')!.slice(0, 2), ['2027-01-04', '2027-01-10']);
  assert.deepEqual(days('last_week', '2027-01-17')!.slice(0, 2), ['2027-01-04', '2027-01-10']);
  assert.deepEqual(days('month'), [
    '2027-01-01',
    '2027-01-13',
    '2026-12-01',
    '2026-12-13',
    'за январь',
  ]);
  assert.deepEqual(days('last_month'), [
    '2026-12-01',
    '2026-12-31',
    '2026-11-01',
    '2026-11-30',
    'за декабрь 2026',
  ]);
  assert.deepEqual(days('month', '2027-03-30')!.slice(2, 4), ['2027-02-01', '2027-02-28']);
  assert.deepEqual(days('month', '2027-02-28')!.slice(2, 4), ['2027-01-01', '2027-01-31']);
  assert.deepEqual(days('year')!.slice(0, 4), [
    '2027-01-01',
    '2027-01-13',
    '2026-01-01',
    '2026-01-13',
  ]);
  assert.equal(days('2027-02'), null, 'месяц ещё не начался');
  assert.equal(dayOf(Date.UTC(2027, 0, 13, 22), 'Asia/Almaty'), '2027-01-14');
});

test('суммы: валюты не складываются, копейки не теряются', () => {
  const sum = (category: 'sales' | 'other' | 'ads', currency: string, amount: number) => ({
    category,
    currency,
    amount,
    count: 1,
  });
  assert.deepEqual(
    totalsOf([sum('sales', 'KZT', 0.1), sum('ads', 'KZT', 0.3), sum('sales', 'USD', 5)]),
    [
      { currency: 'USD', income: 5, expense: 0, profit: 5 },
      { currency: 'KZT', income: 0.1, expense: 0.3, profit: -0.2 },
    ],
  );
});

test('ответ модели: сумма и день — только из фразы', () => {
  const entry = (change: object = {}) => ({
    kind: 'expense',
    amount: 15_000,
    category: 'materials',
    date: TODAY,
    what: 'краска',
    customer: null,
    ...change,
  });
  const read = (message: string, ...entries: object[]) =>
    ledgerSchema(message, TODAY).safeParse({ do: 'entries', entries });
  const said = 'потратил 15 000 на краску';
  assert.deepEqual(read(said, entry()).data, {
    do: 'entries',
    entries: [
      {
        kind: 'expense',
        amount: 15_000,
        currency: null,
        category: 'materials',
        note: 'краска',
        occurredOn: TODAY,
        customer: null,
      },
    ],
  });
  for (const wrong of [
    { amount: 50_000 },
    { amount: -15_000 },
    { kind: 'income' },
    { category: 'casino' },
  ]) {
    assert.equal(read(said, entry(wrong)).success, false, JSON.stringify(wrong));
  }
  assert.equal(read(said).success, false, 'пустой список');
  assert.equal(read(said, ...Array.from({ length: 6 }, () => entry())).success, false);
  const first = (result: ReturnType<typeof read>) =>
    (result.data as unknown as { entries: NewEntry[] }).entries[0]!;
  assert.equal(first(read(said, entry({ date: '2027-01-02' }))).occurredOn, TODAY, 'дня не было');
  assert.equal(read(`${said} завтра, 20 января`, entry({ date: '2027-01-20' })).success, false);
  const past = read(`${said} 5 января, 15 тысяч тенге`, entry({ date: '2027-01-05' }));
  assert.deepEqual([first(past).occurredOn, first(past).currency], ['2027-01-05', 'KZT']);
  assert.equal(first(read(said, entry({ what: 'краска 99 банок' }))).note, null, 'чужое число');
  assert.deepEqual(read('потратил пятнадцать тысяч', entry()).data, { do: 'digits' });
  const totals = (period: string | null) =>
    ledgerSchema('сколько?', TODAY).parse({ do: 'totals', period, category: 'ads' });
  assert.deepEqual(totals('2026-12'), {
    do: 'totals',
    period: 'last_month',
    kind: 'expense',
    category: 'ads',
    file: false,
  });
  const asked = ledgerSchema('Пришли расходы за декабрь файлом', TODAY).parse({ do: 'totals' });
  assert.equal('file' in asked && asked.file, true);
  assert.equal(
    ledgerSchema('?', TODAY).safeParse({ do: 'totals', period: '2027-13' }).success,
    false,
  );
});

test('о деньгах ли фраза', () => {
  for (const yes of ['такси 2300', 'Сколько заработали?', 'материалға жұмсадым']) {
    assert.equal(aboutMoney(yes), true, yes);
  }
  for (const no of ['Кто записан на завтра?', 'Добавь сделку: Марат, 450 000', 'Запомни: 5000']) {
    assert.equal(aboutMoney(no), false, no);
  }
});

test('набор eval:ledger цел, сверка видит чужую сумму', () => {
  const set = loadLedgerSet();
  assert.deepEqual([set.filter(({ split }) => split === 'dev').length, set.length], [37, 49]);
  assert.ok(ledgerHoldoutLocked());
  const item = set.find(({ id }) => id === 'materials')!;
  const entry: NewEntry = {
    kind: 'expense',
    amount: 15_000,
    currency: null,
    category: 'materials',
    note: null,
    occurredOn: TODAY,
    customer: null,
  };
  assert.deepEqual(ledgerMisses(item, { do: 'entries', entries: [entry] }).misses, []);
  const wrong = ledgerMisses(item, { do: 'entries', entries: [{ ...entry, amount: 1 }] });
  assert.equal(wrong.wrongMoney, true);
  assert.equal(ledgerMisses(item, { do: 'unknown' }).wrongMoney, true);
});

const deal = (title: string, name: string, change: Partial<Deal> = {}): Deal => ({
  ...newDeal(
    'u-a',
    {
      at: new Date(NOW - 3_600_000).toISOString(),
      agentId: null,
      conversationId: null,
      sourceKey: null,
      source: 'manual',
      title,
      name,
      contact: null,
    },
    'agreed',
  ),
  ...change,
});

interface Answer {
  currency: string;
  from: string;
  to: string;
  entries: unknown[];
  totals: unknown[];
  entry: { id: string; kind: string; amount: number; note: string | null; voided: boolean };
}

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const deals = new DealStore(sql.runner, () => NOW);
  const store = new LedgerStore(sql.runner, () => NOW);
  const state = { open: true };
  const commands = new LedgerCommands({
    enabledFor: () => state.open,
    store: () => store,
    deals: () => deals,
    link: (path) => siteLink('https://example.com', path),
  });
  const entry = (change: Partial<NewEntry> = {}): NewEntry => ({
    kind: 'expense',
    amount: 15_000,
    currency: null,
    category: 'materials',
    note: null,
    occurredOn: TODAY,
    customer: null,
    ...change,
  });
  const record = async (key: string | null, ...entries: NewEntry[]) =>
    (await commands.run('u-a', { do: 'entries', entries }, TODAY, key))!;
  const press = async (reply: CommandReply, text: string, user = 'u-a') => {
    const button = reply.buttons.flat().find((item) => item.text.includes(text));
    assert.ok(button && 'callback_data' in button, `нет кнопки «${text}»`);
    assert.ok(Buffer.byteLength(button.callback_data) <= 64, 'больше Telegram не примет');
    const [cm, action, ...parts] = button.callback_data.split(':');
    assert.deepEqual([cm, action], ['cm', 'k']);
    return (await commands.button(user, parts, TODAY))!;
  };
  const month = periodDays('month', TODAY)!;
  const all = () => store.list('u-a', month);
  return { sql, deals, store, state, commands, entry, record, press, month, all };
}
/** Неразрывные пробелы в суммах — обычными. */
const plain = (reply: CommandReply | null) => reply!.html.replace(/[\u00a0\u202f]/g, ' ');

test('бот: записал сразу, повтор сообщения не удваивает, кнопки — только своему', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const reply = await h.record('tg:1:7', h.entry({ note: HOSTILE }));
  assert.match(plain(reply), /^✅ Расход 15 000 ₸ · Материалы · сегодня · &#60;a/);
  assert.doesNotMatch(reply.html, /<a /);
  await h.record('tg:1:7', h.entry());
  assert.equal((await h.all()).length, 1);
  await h.record('tg:1:8', h.entry());
  assert.equal((await h.all()).length, 2, 'другое сообщение — другая запись');

  assert.equal((await h.press(reply, 'Убрать', 'u-b')).html, 'Такой записи уже нет.');
  const gone = await h.press(reply, 'Убрать');
  assert.match(gone.html, /^Убрал: <s>/);
  assert.equal((await h.store.sums('u-a', h.month))[0]!.amount, 15_000);
  assert.equal((await h.all()).length, 2, 'убранная остаётся видна');
  assert.match((await h.press(reply, 'Исправить')).html, /Эта запись убрана/);
  const back = await h.press(gone, 'Вернуть');
  const menu = await h.press(back, 'Исправить');
  assert.match(plain(await h.press(menu, 'Реклама')), /15 000 ₸ · Реклама/);
  const flipped = await h.press(menu, 'Это приход');
  assert.match(plain(flipped), /^Приход 15 000 ₸ · Прочий доход/);
  assert.match(plain(await h.press(flipped, 'Продажи')), /Приход 15 000 ₸ · Продажи/);
  assert.match((await h.commands.button('u-a', ['c', 'le1', 'casino'], TODAY))!.html, /уже нет/);

  h.state.open = false;
  assert.equal(await h.commands.run('u-a', { do: 'tax' }, TODAY, null), null);
  assert.equal(await h.commands.button('u-a', ['x', 'le1'], TODAY), null);
});

test('бот: чья сделка — одна привязана, несколько — вопрос, чужая не подходит', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const paid = (customer: string, amount = 40_000) =>
    h.entry({ kind: 'income', category: 'sales', amount, customer });
  const off = await h.record('tg:1:1', paid('Марат'));
  assert.doesNotMatch(off.html, /сделк/i, '«Продажи» выключены — о сделках молчим');
  await h.deals.saveSettings('u-a', { enabled: true, currency: 'RUB' });
  const bath = deal('Ванная', 'Марат');
  const kitchen = deal('Кухня', 'Марат');
  const foreign = deal('Чужая', 'Лена', { userId: 'u-b' });
  for (const item of [bath, foreign]) await h.deals.create(item);

  const one = await h.record('tg:1:2', paid('Марата'));
  assert.match(plain(one), /Приход 40 000 ₽[^\n]+\nСделка: Марат — Ванная/);
  const button = one.buttons.flat().find(({ text }) => /оплачена/.test(text))!;
  assert.equal('callback_data' in button && button.callback_data, `cm:d:won:${bath.id}`);
  assert.deepEqual((await h.all()).map((item) => item.deal).filter(Boolean), ['Марат — Ванная']);

  await h.deals.create(kitchen);
  const two = await h.record('tg:1:3', paid('Марат'));
  assert.doesNotMatch(two.html, /Сделка:/);
  const picked = await h.press(two, 'К сделке: Марат — Кухня');
  assert.match(picked.html, /Сделка: Марат — Кухня/);

  const none = await h.record('tg:1:4', paid('Лена'));
  assert.match(none.html, /Сделки «Лена» не нашёл/);
  // Чужая сделка по номеру — ни из бота, ни мимо него.
  const id = (await h.all())[0]!.id;
  assert.match((await h.commands.button('u-a', ['t', id, foreign.id], TODAY))!.html, /уже нет/);
  assert.equal((await h.store.edit('u-a', id, { dealId: foreign.id }))!.dealId, null);
  const added = await h.store.add('u-a', {
    kind: 'income',
    amount: 1,
    currency: 'KZT',
    category: 'sales',
    note: null,
    occurredOn: TODAY,
    source: 'manual',
    sourceKey: null,
    dealId: foreign.id,
  });
  assert.equal(added.dealId, null);
});

test('бот: итоги, налоги, сумма словами', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const ask = (command: object) =>
    h.commands.run('u-a', { kind: null, category: null, ...command } as never, TODAY, null);
  assert.match(plain(await ask({ do: 'totals', period: 'month' })), /за январь: записей нет/);
  await h.record(
    'tg:1:1',
    h.entry({ kind: 'income', category: 'sales', amount: 100_000 }),
    h.entry({ amount: 30_000 }),
    h.entry({ category: 'ads', amount: 5_000 }),
    h.entry({ category: 'ads', amount: 10, currency: 'USD' }),
    h.entry({ amount: 20_000, occurredOn: '2026-12-05' }),
  );
  const month = plain(await ask({ do: 'totals', period: 'month' }));
  assert.match(month, /<b>Деньги за январь<\/b>/);
  assert.match(month, /Приход: 100 000 ₸\nРасход: 35 000 ₸\nРазница: 65 000 ₸/);
  assert.match(month, /ушло на:\n• Материалы: 30 000 ₸\n• Реклама: 5 000 ₸/);
  assert.match(month, /за столько же дней: приход 0 ₸, расход 20 000 ₸/);
  assert.match(month, /Расход: 10 \$[\s\S]+записей нет[\s\S]+не налоговый учёт/);
  const ads = plain(await ask({ do: 'totals', period: 'month', kind: 'expense', category: 'ads' }));
  assert.match(ads, /<b>Реклама за январь<\/b>\n\nВсего: 5 000 ₸/);
  assert.doesNotMatch(ads, /Материалы|налоговый/);
  assert.match(plain(await ask({ do: 'tax' })), /Налоги Ketner не считает/);
  assert.match(plain(await ask({ do: 'digits' })), /сумму цифрами/);
  const five = await h.record(null, h.entry(), h.entry({ amount: 7 }));
  assert.match(plain(five), /^1\. Расход[^\n]+\n2\. Расход 7 ₸/);
  assert.ok(five.buttons.flat().some(({ text }) => text === 'Убрать 2'));
  assert.match(
    entryLine({ ...(await h.all())[0]!, occurredOn: '2026-12-31' }, TODAY),
    /31 декабря 2026/,
  );
});

test('кабинет: записи и суммы, правка, отмена, чужое и лишнее — нет', async (t) => {
  const h = await setup(t);
  if (!h) return;
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createLedgerRouter({
      enabledFor: () => h.state.open,
      store: () => h.store,
      deals: () => h.deals,
      today: async () => TODAY,
      now: () => NOW,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const call = async (method: string, path = '', body?: object, user: string | null = 'u-a') => {
    const response = await fetch(`http://127.0.0.1:${port}/ledger${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, json: (await response.json()) as Answer };
  };
  assert.equal((await call('GET', '', undefined, null)).status, 401);
  const key = 'b3c1e6de-7c0f-4b6f-9a4e-0c7f4f1d2a11';
  const item = { amount: 1500.555, currency: 'KZT', category: 'ads', occurredOn: TODAY, key };
  const made = await call('POST', '', item);
  assert.equal(made.status, 201);
  assert.deepEqual([made.json.entry.kind, made.json.entry.amount], ['expense', 1500.56]);
  await call('POST', '', item);
  const month = await call('GET');
  assert.equal(month.json.entries.length, 1, 'двойное нажатие — одна запись');
  assert.deepEqual(month.json.totals, [
    { currency: 'KZT', income: 0, expense: 1500.56, profit: -1500.56 },
  ]);
  assert.deepEqual(
    [month.json.from, month.json.to, month.json.currency],
    ['2027-01-01', TODAY, 'KZT'],
  );
  assert.equal((await call('GET', '', undefined, 'u-b')).json.entries.length, 0);

  for (const wrong of [
    { ...item, amount: 0 },
    { ...item, amount: 0.001 },
    { ...item, occurredOn: '2027-01-14' },
    { ...item, occurredOn: '1027-01-14' },
    { ...item, category: 'casino' },
    { ...item, kind: 'income' },
    { ...item, key: 'x' },
  ]) {
    assert.equal((await call('POST', '', wrong)).status, 400, JSON.stringify(wrong));
  }
  assert.equal((await call('GET', '?period=2027-02')).status, 400);
  const path = `/${made.json.entry.id}`;
  assert.equal((await call('PATCH', path, { voided: true }, 'u-b')).status, 404);
  assert.equal((await call('PATCH', path, {})).status, 400);
  assert.equal((await call('PATCH', path, { occurredOn: '2028-01-01' })).status, 400);
  const changed = await call('PATCH', path, { category: 'sales', note: 'за торт' });
  assert.deepEqual([changed.json.entry.kind, changed.json.entry.note], ['income', 'за торт']);
  assert.equal((await call('PATCH', path, { voided: true })).json.entry.voided, true);
  const after = await call('GET');
  assert.deepEqual([after.json.entries.length, after.json.totals], [1, []]);
  h.state.open = false;
  assert.equal((await call('GET')).status, 503);
});
