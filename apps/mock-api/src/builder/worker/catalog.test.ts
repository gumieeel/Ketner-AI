import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createFakePriceSheet, PRICE_SHEET_TOKEN } from '../../testing/fake-price-sheet.js';
import {
  CATALOG_CACHE_MS,
  CATALOG_FAILURE_MS,
  CatalogError,
  CatalogReader,
  cellText,
  findItems,
  previewCatalog,
  readCatalog,
  sheetRange,
  type CatalogItem,
} from './catalog.js';

const FILE = '1AbcDefGhiJklMnoPqrStuVwxYz_0123456789';
const COLUMNS = { name: 0, price: 1, stock: 2 };

function priceSheet() {
  const sheet = createFakePriceSheet();
  sheet.add(FILE, 'Прайс', {
    Товары: [
      ['Название', 'Цена', 'Остаток', 'Ед.', 'E', 'F', 'G', 'H', 'I', 'J', 'K — одиннадцатая'],
      ['Ёлка живая 2 м', '4 500 ₽', '12', 'шт'],
      ['Ёлка искусственная', '3 200 ₽', '0', 'шт'],
      ['', '100 ₽'],
      ['Гирлянда', '900 ₽'],
    ],
    "Лист 'старый'": [['Имя'], ['x']],
  });
  return sheet;
}

const item = (name: string): CatalogItem => ({ name, price: null, stock: null, unit: null });

test('cellText: без управляющих символов, обрезка до 100 знаков, числа — текстом', () => {
  assert.equal(cellText('  Цена\n\tза штуку  '), 'Цена за штуку');
  assert.equal(cellText(1500), '1500');
  assert.equal(cellText(null), '');
  assert.equal(cellText({ toString: () => 'x' }), '');
  const long = cellText('а'.repeat(300));
  assert.equal(long.length, 100);
  assert.ok(long.endsWith('…'));
});

test('sheetRange: имя листа в кавычках, кавычка удваивается', () => {
  assert.equal(sheetRange("Лист 'старый'", 'A1:J1'), "'Лист ''старый'''!A1:J1");
});

test('findItems: все слова запроса, без регистра, ё = е; сначала точное и начало названия', () => {
  const items = [
    item('Ёлка искусственная'),
    item('Подставка для ёлки'),
    item('Ёлка'),
    item('Гирлянда'),
  ];
  assert.deepEqual(
    findItems(items, 'ЕЛК').map((found) => found.name),
    ['Ёлка', 'Ёлка искусственная', 'Подставка для ёлки'],
  );
  assert.deepEqual(
    findItems(items, 'елка  искусств').map((found) => found.name),
    ['Ёлка искусственная'],
  );
  assert.deepEqual(findItems(items, '   '), []);
  const many = Array.from({ length: 30 }, (_, index) => item(`Шар ${index}`));
  assert.equal(findItems(many, 'шар').length, 10, 'не больше 10 строк модели');
});

test('previewCatalog: название, листы и первая строка (не больше 10 колонок)', async () => {
  const sheet = priceSheet();
  const preview = await previewCatalog(PRICE_SHEET_TOKEN, FILE, sheet.fetchImpl);
  assert.equal(preview.title, 'Прайс');
  assert.deepEqual(
    preview.sheets.map((value) => value.title),
    ['Товары', "Лист 'старый'"],
  );
  assert.equal(preview.sheets[0].headers.length, 10);
  assert.deepEqual(preview.sheets[0].headers.slice(0, 3), ['Название', 'Цена', 'Остаток']);
  assert.deepEqual(preview.sheets[1].headers, ['Имя']);
});

test('readCatalog: строки без заголовка, выбранные колонки, пустое название пропускается', async () => {
  const sheet = priceSheet();
  const items = await readCatalog(
    PRICE_SHEET_TOKEN,
    { fileId: FILE, sheet: 'Товары', columns: { ...COLUMNS, unit: 3 } },
    sheet.fetchImpl,
  );
  assert.deepEqual(items, [
    { name: 'Ёлка живая 2 м', price: '4 500 ₽', stock: '12', unit: 'шт' },
    { name: 'Ёлка искусственная', price: '3 200 ₽', stock: '0', unit: 'шт' },
    { name: 'Гирлянда', price: '900 ₽', stock: null, unit: null },
  ]);
  // Только чтение и только диапазон A2:J2001 выбранного листа.
  assert.ok(sheet.requests.at(-1)!.includes('A2%3AJ2001'));
});

test('readCatalog: сбои Google → коды', async () => {
  const sheet = priceSheet();
  const read = (fileId = FILE, name = 'Товары') =>
    readCatalog(PRICE_SHEET_TOKEN, { fileId, sheet: name, columns: COLUMNS }, sheet.fetchImpl);
  const code = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      assert.ok(error instanceof CatalogError);
      return error.code;
    }
  };
  assert.equal(await code(read('1MissingFile_00000000')), 'no_access');
  assert.equal(await code(read(FILE, 'Нет такого')), 'no_sheet');
  sheet.fail(401);
  assert.equal(await code(read()), 'reconnect');
  sheet.fail(403);
  assert.equal(await code(read()), 'no_access');
  sheet.fail(503);
  assert.equal(await code(read()), 'unavailable');
  sheet.fail(429);
  assert.equal(await code(read()), 'unavailable');
});

test('CatalogReader: кэш 5 минут, «обновить» мимо кэша, сбой помнится минуту, forget', async () => {
  const sheet = priceSheet();
  let now = 0;
  let tokenCalls = 0;
  const reader = new CatalogReader({
    token: async () => {
      tokenCalls += 1;
      return PRICE_SHEET_TOKEN;
    },
    fetchImpl: sheet.fetchImpl,
    now: () => now,
  });
  const catalog = { fileId: FILE, sheet: 'Товары', columns: COLUMNS };
  const first = await reader.items('u1', 's1', catalog);
  assert.equal(first.items.length, 3);
  const reads = sheet.requests.length;
  now += CATALOG_CACHE_MS - 1;
  await reader.items('u1', 's1', catalog);
  assert.equal(sheet.requests.length, reads, 'из кэша');
  await reader.items('u1', 's1', catalog, true);
  assert.equal(sheet.requests.length, reads + 1, '«Обновить сейчас» — мимо кэша');

  now += CATALOG_CACHE_MS;
  sheet.fail(503);
  await assert.rejects(reader.items('u1', 's1', catalog), CatalogError);
  sheet.fail(null);
  const afterFailure = sheet.requests.length;
  await assert.rejects(reader.items('u1', 's1', catalog), CatalogError);
  assert.equal(sheet.requests.length, afterFailure, 'сбой помнится минуту');
  now += CATALOG_FAILURE_MS;
  assert.equal((await reader.items('u1', 's1', catalog)).items.length, 3);

  reader.forget('s1');
  const beforeForget = sheet.requests.length;
  await reader.items('u1', 's1', catalog);
  assert.equal(sheet.requests.length, beforeForget + 1, 'после forget — снова из Google');
  assert.ok(tokenCalls >= 4);
});

test('CatalogReader: токен Таблицы — отозван или не подключено → reconnect, иначе unavailable', async () => {
  const fail = (code: string) =>
    new CatalogReader({
      token: async () => {
        throw Object.assign(new Error('x'), { code });
      },
    });
  const catalog = { fileId: FILE, sheet: 'Товары', columns: COLUMNS };
  for (const [code, expected] of [
    ['invalid_grant', 'reconnect'],
    ['disconnected', 'reconnect'],
    ['token_unreadable', 'reconnect'],
    ['unavailable', 'unavailable'],
  ] as const) {
    await assert.rejects(fail(code).items('u1', 's1', catalog), (error: unknown) => {
      assert.ok(error instanceof CatalogError);
      assert.equal(error.code, expected);
      return true;
    });
  }
});
