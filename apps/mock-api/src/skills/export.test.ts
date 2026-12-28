import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { TABLE_NOTE, tableTabId, writeTables } from '../google/table-sheet.js';
import { GoogleSheetsError } from '../google/sheets.js';
import { createExportsRouter } from '../routes/exports.js';
import { createFakeScenarioSheets } from '../testing/fake-scenario-sheets.js';
import { openTestSql } from '../testing/sql.js';
import { TelegramBotService } from '../telegram/bot.js';
import { DealStore } from './deal-store.js';
import { newDeal } from './deals.js';
import { csvOf, dealsTable, ledgerTable, type Table } from './export.js';
import { ExportStore } from './export-store.js';
import { LedgerCommands } from './ledger-commands.js';
import { LedgerStore } from './ledger-store.js';
import { StockStore } from './stock-store.js';
import { SheetExport } from './sheet-export.js';

/** Выгрузка: файл и листы. База настоящая, Google — в памяти. */

const NOW = Date.UTC(2027, 0, 13, 4); // 9:00 в Алматы
const TODAY = '2027-01-13';
const DAY = 86_400_000;
/** 13.01.2027 в числах Google Таблиц. */
const SERIAL = 46_400;

const table = (rows: Table['rows'], cut = false): Table => ({
  key: 'ledger',
  title: 'Деньги',
  columns: [{ title: 'Дата', day: true }, { title: 'За что' }, { title: 'Сумма' }],
  rows,
  cut,
});

test('CSV: Excel откроет с кириллицей и колонками, формула остаётся текстом', () => {
  const file = table([
    [TODAY, '=HYPERLINK("https://evil.example";"x")', 1500.5],
    [TODAY, 'клей; "Момент"\nдва тюбика', 7],
    [TODAY, '+7 700 000-00-01', null],
    [TODAY, '@SUM(A1)', 1],
  ]);
  assert.equal(
    csvOf(file),
    '\ufeffДата;За что;Сумма\r\n' +
      '2027-01-13;"\'=HYPERLINK(""https://evil.example"";""x"")";1500,5\r\n' +
      '2027-01-13;"клей; ""Момент""\nдва тюбика";7\r\n' +
      '2027-01-13;+7 700 000-00-01;\r\n' +
      "2027-01-13;'@SUM(A1);1\r\n",
  );
  assert.match(csvOf(file, true), /^\ufeffДата,За что,Сумма\r\n[^\n]+,1500\.5\r\n/);
});

test('лист: создаётся, переписывается целиком, чужие колонки и листы не тронуты', async () => {
  const google = createFakeScenarioSheets();
  const sheet = { accessToken: 't', spreadsheetId: 's', fetchImpl: google.fetchImpl };
  const id = tableTabId('ledger');
  google.tabs.set(5, { title: 'Деньги', rows: [['моё']] });
  await writeTables(sheet, [
    table([
      [TODAY, '=1+1', 5],
      [TODAY, 'клей', 7],
    ]),
  ]);
  const tab = () => google.tabs.get(id)!;
  assert.equal(tab().title, 'Деньги (2)');
  assert.deepEqual(tab().rows, [
    [TABLE_NOTE, '', ''],
    ['Дата', 'За что', 'Сумма'],
    [SERIAL, "'=1+1", 5],
    [SERIAL, 'клей', 7],
  ]);
  tab().title = 'Учёт';
  tab().rows[3]!.push('моя заметка');
  const long = Array.from({ length: 1_200 }, (_, at): [string, string, number] => [
    TODAY,
    'клей',
    at,
  ]);
  await writeTables(sheet, [table(long, true)]);
  assert.equal(tab().title, 'Учёт');
  assert.equal(tab().rows.length, 1_202, 'лист вырос');
  assert.equal(tab().rows[3]![3], 'моя заметка');
  assert.match(String(tab().rows[0]![0]), /^Здесь последние записи/);
  await writeTables(sheet, [table([])]);
  assert.deepEqual(tab().rows[2], ['', '', ''], 'прежних записей не осталось');
  assert.deepEqual(google.tabs.get(5)!.rows, [['моё']]);
  assert.deepEqual(google.tabs.get(0)!.rows, [['Дата', 'Бот']]);
});

test('лист: два обновления разом не мешают; отказ Google — ошибка с кодом', async () => {
  const google = createFakeScenarioSheets();
  const sheet = { accessToken: 't', spreadsheetId: 's', fetchImpl: google.fetchImpl };
  google.state.writeDelayMs = 20;
  await Promise.all([writeTables(sheet, [table([])]), writeTables(sheet, [table([])])]);
  assert.equal(google.tabs.size, 2);
  google.state.nextWrite = 403;
  await assert.rejects(
    writeTables(sheet, [table([])]),
    (error) => error instanceof GoogleSheetsError && error.code === 'forbidden',
  );
});

async function setup(t: TestContext) {
  const sql = await openTestSql();
  if (!sql) {
    t.skip('нет PGlite и TEST_DATABASE_URL');
    return null;
  }
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const google = createFakeScenarioSheets();
  const state = { now: NOW, open: true, failure: null as string | null };
  const clock = () => state.now;
  const deals = new DealStore(sql.runner, clock);
  const ledger = new LedgerStore(sql.runner, clock);
  const stock = new StockStore(sql.runner, clock);
  const store = new ExportStore(sql.runner, clock);
  const make = () =>
    new SheetExport({
      enabledFor: () => state.open,
      store: () => store,
      deals: () => deals,
      ledger: () => ledger,
      stock: () => stock,
      sheets: {
        available: () => true,
        withSheet: async (_userId, run) =>
          state.failure
            ? { ok: false as const, code: state.failure, retry: true }
            : { ok: true as const, value: await run({ accessToken: 't', spreadsheetId: 'book' }) },
      },
      connection: () => ({ status: 'connected', spreadsheetId: 'book' }),
      timeZoneOf: async () => 'Asia/Almaty',
      fetchImpl: google.fetchImpl,
      now: clock,
    });
  const add = (userId: string, note: string, more: object = {}) =>
    ledger.add(userId, {
      kind: 'expense',
      amount: 100,
      currency: 'KZT',
      category: 'materials',
      note,
      occurredOn: TODAY,
      source: 'manual',
      sourceKey: null,
      ...more,
    });
  const rows = (key: Table['key']) => google.tabs.get(tableTabId(key))?.rows.slice(2) ?? null;
  return { sql, google, state, deals, ledger, stock, store, make, add, rows };
}

const customer = (userId: string, title: string) =>
  newDeal(
    userId,
    {
      at: new Date(NOW - DAY).toISOString(),
      agentId: null,
      conversationId: null,
      sourceKey: null,
      source: 'manual',
      title,
      name: 'Марат',
      contact: '+7 700 000 00 01',
    },
    'agreed',
  );

test('обновление раз в сутки: только у включивших, сбой повторится, второй сервер не дублирует', async (t) => {
  const h = await setup(t);
  if (!h) return;
  await h.add('u-a', 'краска');
  await h.add('u-b', 'чужое');
  const gone = await h.add('u-a', 'ошибка');
  await h.ledger.edit('u-a', gone.id, { voided: true });
  await h.deals.create(customer('u-a', 'Ванная'));
  assert.equal(await h.make().sweep(), 0, 'никто не включил');

  await h.deals.saveSettings('u-a', { currency: 'RUB' });
  await h.store.save('u-a', { enabled: true });
  assert.equal((await h.deals.settings('u-a')).currency, 'RUB', 'валюта на месте');
  h.state.failure = 'quota';
  assert.equal(await h.make().sweep(), 0);
  assert.equal((await h.store.settings('u-a')).error, 'quota');
  h.state.failure = null;
  const written = await Promise.all([h.make().sweep(), h.make().sweep()]);
  assert.equal(written[0]! + written[1]!, 1);
  assert.equal(h.google.state.writes, 1);
  assert.deepEqual(
    h.rows('ledger')!.map((row) => row[5]),
    ['краска'],
    'ни чужих, ни убранных',
  );
  assert.equal(h.rows('deals'), null, '«Продажи» выключены — листа нет');
  assert.equal(h.rows('stock'), null, 'товаров не заводили — листа нет');
  assert.deepEqual(await h.store.settings('u-a'), {
    enabled: true,
    at: new Date(NOW).toISOString(),
    error: null,
  });

  h.state.now = NOW + DAY;
  await h.deals.saveSettings('u-a', { enabled: true });
  const wax = (await h.stock.add('u-a', '=Воск', 'kg'))!;
  await h.stock.move('u-a', { itemId: wax.id, quantity: 1.5, reason: 'in', sourceKey: null });
  await h.stock.edit('u-a', wax.id, { lowAt: 2 });
  await h.stock.add('u-b', 'Чужой', 'pcs');
  // Доступ отозван: сам не пройдёт, до завтра не повторяем.
  h.state.failure = 'reconnect_required';
  assert.equal(await h.make().sweep(), 0);
  h.state.failure = null;
  assert.equal(await h.make().sweep(), 0);
  h.state.now = NOW + 2 * DAY;
  assert.equal(await h.make().sweep(), 1);
  assert.deepEqual(h.rows('deals')![0]!.slice(1, 5), [
    'Договорились',
    'Ванная',
    'Марат',
    '+7 700 000 00 01',
  ]);
  assert.deepEqual(h.rows('stock'), [["'=Воск", 1.5, 'кг', 2, 'да']]);
  // Убрали последний товар — на листе его тоже нет.
  await h.stock.edit('u-a', wax.id, { archived: true });
  assert.equal(await h.make().run('u-a'), null);
  assert.ok(
    h
      .rows('stock')!
      .flat()
      .every((cell) => cell === ''),
  );

  h.state.now = NOW + 3 * DAY;
  await h.store.save('u-a', { enabled: false });
  assert.equal(await h.make().sweep(), 0);
});

test('бот: файл по просьбе и по кнопке, только нужные записи', async (t) => {
  const h = await setup(t);
  if (!h) return;
  await h.add('u-a', 'краска');
  await h.add('u-a', 'баннер', { category: 'ads' });
  await h.add('u-a', 'заказ', { kind: 'income', category: 'sales' });
  await h.add('u-b', 'чужое');
  const commands = new LedgerCommands({
    enabledFor: () => true,
    store: () => h.ledger,
    deals: () => h.deals,
    link: () => [],
  });
  const ask = { do: 'totals', period: 'month', kind: 'expense', category: null } as const;
  const sent = (await commands.run('u-a', { ...ask, file: true }, TODAY, null))!;
  assert.equal(sent.html, 'Записи за январь: 2.');
  assert.equal(sent.file!.name, 'ketner-dengi-2027-01-01_2027-01-13.csv');
  assert.match(String(sent.file!.content), /краска/);
  assert.doesNotMatch(String(sent.file!.content), /заказ|чужое/);

  const shown = (await commands.run('u-a', { ...ask, category: 'ads', file: false }, TODAY, null))!;
  const button = shown.buttons.flat().find(({ text }) => text === 'Скачать файлом')!;
  const data = 'callback_data' in button ? button.callback_data : '';
  assert.equal(data, 'cm:k:d:month:ads');
  const pressed = (await commands.button('u-a', data.split(':').slice(2), TODAY))!;
  assert.match(String(pressed.file!.content), /баннер/);
  assert.doesNotMatch(String(pressed.file!.content), /краска/);
  assert.equal((await commands.button('u-a', ['d', 'month', 'rent'], TODAY))!.file, undefined);
  assert.match((await commands.button('u-a', ['d', 'x'], TODAY))!.html, /уже нет/);
});

test('кабинет: файлы и лист — только своё, с пределом нажатий', async (t) => {
  const h = await setup(t);
  if (!h) return;
  await h.add('u-a', 'краска', { amount: 1500.5 });
  await h.add('u-a', 'давно', { occurredOn: '2026-12-01' });
  await h.deals.create(customer('u-a', 'Ванная'));
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => {
    const id = request.headers['x-user'];
    if (id) request.user = { id: String(id) } as typeof request.user;
    next();
  });
  app.use(
    createExportsRouter({
      enabledFor: () => h.state.open,
      ledger: () => h.ledger,
      deals: () => h.deals,
      stock: () => h.stock,
      sheet: h.make(),
      timeZoneOf: async () => 'Asia/Almaty',
      now: () => h.state.now,
    }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const call = (path: string, init: RequestInit = {}, user: string | null = 'u-a') =>
    fetch(`http://127.0.0.1:${port}/exports/${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
    });
  assert.equal((await call('ledger.csv', {}, null)).status, 401);
  const file = await call('ledger.csv?period=month');
  assert.match(file.headers.get('content-type')!, /^text\/csv/);
  assert.equal(
    file.headers.get('content-disposition'),
    'attachment; filename="ketner-dengi-2027-01-01_2027-01-13.csv"',
  );
  const bytes = new Uint8Array(await file.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  const body = new TextDecoder().decode(bytes);
  assert.match(body, /1500,5;KZT;Материалы;краска/);
  assert.doesNotMatch(body, /давно/);
  assert.match(await (await call('ledger.csv?lang=en')).text(), /1500\.5,KZT/);
  assert.equal((await call('ledger.csv?period=..%2Fx')).status, 400);
  assert.equal((await (await call('ledger.csv', {}, 'u-b')).text()).trim().split('\n').length, 1);
  assert.match(await (await call('deals.csv')).text(), /Договорились;Ванная;Марат/);
  assert.doesNotMatch(await (await call('deals.csv', {}, 'u-b')).text(), /Марат/);

  await h.stock.add('u-a', 'Маска', 'pcs');
  const stock = await call('stock.csv');
  assert.match(stock.headers.get('content-disposition')!, /ketner-ostatki-2027-01-13\.csv/);
  assert.match(await stock.text(), /Маска;0;шт\.;;/);
  assert.doesNotMatch(await (await call('stock.csv', {}, 'u-b')).text(), /Маска/);

  const put = (body: object) => call('sheet', { method: 'PUT', body: JSON.stringify(body) });
  assert.equal((await put({ enabled: 'yes' })).status, 400);
  assert.deepEqual(await (await put({ enabled: true })).json(), {
    enabled: true,
    at: new Date(NOW).toISOString(),
    error: null,
    available: true,
    connected: true,
    url: `https://docs.google.com/spreadsheets/d/book/edit#gid=${tableTabId('ledger')}`,
  });
  h.state.failure = 'sheet_missing';
  const failed = (await (await call('sheet', { method: 'POST' })).json()) as { error: string };
  assert.equal(failed.error, 'sheet_missing');
  for (let at = 0; at < 3; at += 1) await call('sheet', { method: 'POST' });
  assert.equal((await call('sheet', { method: 'POST' })).status, 429);
  h.state.open = false;
  assert.equal((await call('sheet')).status, 503);
});

test('пустые поля таблиц — пустые ячейки', () => {
  const [row] = dealsTable([customer('u-a', 'Ванная')], 'Asia/Almaty').rows;
  assert.equal(row![0], '2027-01-12');
  assert.deepEqual(row!.slice(5), [null, null, null, null, null, null]);
  assert.deepEqual(ledgerTable([]).rows, []);
});

test('Telegram: файл уходит формой с подписью и кнопками', async () => {
  const sent: Array<{ method: string; body: unknown }> = [];
  class Bot extends TelegramBotService {
    override async callApi<T>(method: string, body: Record<string, unknown> | FormData) {
      sent.push({ method, body });
      return { message_id: 7 } as T;
    }
  }
  const bot = new Bot({
    token: '1:t',
    userStore: { findById: () => ({ telegramChatId: 42 }) },
  } as unknown as ConstructorParameters<typeof TelegramBotService>[0]);
  await bot.sendOwnerQuestion('u-a', {
    html: 'Записи',
    buttons: [[{ text: 'x', callback_data: 'cm:k:e:1' }]],
    file: { name: 'a.csv', content: '\ufeffДата' },
  });
  assert.equal(sent[0]!.method, 'sendDocument');
  const form = sent[0]!.body as FormData;
  assert.deepEqual([form.get('chat_id'), form.get('caption')], ['42', 'Записи']);
  assert.match(String(form.get('reply_markup')), /cm:k:e:1/);
  const file = form.get('document') as File;
  assert.equal(file.name, 'a.csv');
  assert.equal(file.size, new TextEncoder().encode('\ufeffДата').length);
});
