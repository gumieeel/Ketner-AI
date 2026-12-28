import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeScenarioSheets } from '../testing/fake-scenario-sheets.js';
import {
  ID_COLUMN,
  NOTE_COLUMN,
  hasScenarioRow,
  removeScenarioRow,
  scenarioTabId,
  writeScenarioRow,
  type ScenarioRow,
} from './scenario-sheet.js';
import { GoogleSheetsError } from './sheets.js';

const SCENARIO = 'sc1';

function setup() {
  const google = createFakeScenarioSheets();
  const tab = {
    accessToken: 'token',
    spreadsheetId: 'sheet-1',
    scenarioId: SCENARIO,
    fetchImpl: google.fetchImpl,
  };
  const row = (id: string, more: Partial<ScenarioRow> = {}): ScenarioRow => ({
    title: 'Заявки с сайта',
    columns: ['Имя', 'Бюджет'],
    cells: ['Айгерим', 150_000],
    trial: false,
    id,
    ...more,
  });
  const sheet = () => google.tabs.get(scenarioTabId(SCENARIO))!;
  return { google, tab, row, sheet };
}

test('первая строка создаёт свой лист с заголовками, лист «Заявки» не тронут', async () => {
  const { google, tab, row, sheet } = setup();
  assert.equal(await writeScenarioRow(tab, row('ac1', { trial: true })), 'written');
  assert.equal(google.state.writes, 1, 'одним запросом');
  assert.equal(sheet().title, 'Заявки с сайта');
  assert.deepEqual(sheet().rows, [
    ['Имя', 'Бюджет', NOTE_COLUMN, ID_COLUMN],
    ['Айгерим', 150_000, 'Проба', 'ac1'],
  ]);
  assert.deepEqual(google.tabs.get(0)!.rows, [['Дата', 'Бот']]);

  assert.equal(await writeScenarioRow(tab, row('ac1')), 'present', 'та же строка второй раз');
  assert.equal(sheet().rows.length, 2);
  assert.equal(await hasScenarioRow(tab, 'ac1'), true);
  assert.equal(await hasScenarioRow(tab, 'ac2'), false);
});

test('колонки ищутся по названию: переставленные и новые, лист можно переименовать', async () => {
  const { tab, row, sheet } = setup();
  await writeScenarioRow(tab, row('ac1'));
  sheet().title = 'Мои заявки';
  sheet().rows = [['Статус', ID_COLUMN, 'бюджет ', 'Имя', NOTE_COLUMN]];
  await writeScenarioRow(
    tab,
    row('ac2', { columns: ['Имя', 'Город'], cells: ['Тимур', 'Алматы'] }),
  );
  assert.deepEqual(sheet().rows, [
    ['Статус', ID_COLUMN, 'бюджет ', 'Имя', NOTE_COLUMN, 'Город'],
    ['', 'ac2', '', 'Тимур', '', 'Алматы'],
  ]);
});

test('название листа занято — новое с номером; две первые заявки разом — обе строки', async () => {
  const { google, tab, row, sheet } = setup();
  google.tabs.set(5, { title: 'заявки с сайта', rows: [] });
  const outcomes = await Promise.all([
    writeScenarioRow(tab, row('ac1')),
    writeScenarioRow(tab, row('ac2')),
  ]);
  assert.deepEqual(outcomes, ['written', 'written']);
  assert.equal(sheet().title, 'Заявки с сайта (2)');
  assert.deepEqual(
    sheet()
      .rows.map((item) => item[3])
      .sort(),
    [ID_COLUMN, 'ac1', 'ac2'].sort(),
  );
});

test('ответа нет или сбой Google — «не знаем»; отказ и сбой чтения — точно не записано', async () => {
  const { google, tab, row } = setup();
  for (const failure of ['lost_before', 503] as const) {
    google.state.nextWrite = failure;
    assert.equal(await writeScenarioRow(tab, row('ac1')), 'unknown');
    assert.equal(await hasScenarioRow(tab, 'ac1'), false);
  }
  google.state.nextWrite = 'lost';
  assert.equal(await writeScenarioRow(tab, row('ac1')), 'unknown');
  assert.equal(await hasScenarioRow(tab, 'ac1'), true, 'а строка есть');

  const refused = (code: string) => (error: unknown) =>
    error instanceof GoogleSheetsError && error.code === code;
  google.state.nextWrite = 403;
  await assert.rejects(writeScenarioRow(tab, row('ac2')), refused('forbidden'));
  const before = google.state.writes;
  google.state.readStatus = 503;
  await assert.rejects(writeScenarioRow(tab, row('ac2')), refused('http_5xx'));
  assert.equal(google.state.writes, before);
});

test('убрать строку: нетронутую — да, изменённую владельцем — нет', async () => {
  const { tab, row, sheet } = setup();
  assert.equal(await removeScenarioRow(tab, row('ac1')), 'gone', 'листа нет');
  for (const id of ['ac1', 'ac2', 'ac3']) await writeScenarioRow(tab, row(id));
  assert.equal(await removeScenarioRow(tab, row('ac2')), 'removed');
  assert.deepEqual(
    sheet().rows.map((item) => item[3]),
    [ID_COLUMN, 'ac1', 'ac3'],
  );
  assert.equal(await removeScenarioRow(tab, row('ac2')), 'gone');

  sheet().rows[1]![1] = 200_000;
  assert.equal(await removeScenarioRow(tab, row('ac1')), 'changed');
  // Своя колонка владельца рядом — тоже его работа.
  sheet().rows[2]![4] = 'позвонил';
  assert.equal(await removeScenarioRow(tab, row('ac3')), 'changed');
  assert.equal(sheet().rows.length, 3);
});

test('значение, похожее на формулу, уходит текстом', async () => {
  const { tab, row, sheet } = setup();
  const bodies: string[] = [];
  const inner = tab.fetchImpl;
  tab.fetchImpl = (async (url, init) => {
    bodies.push(String(init?.body ?? ''));
    return inner(url, init);
  }) as typeof fetch;
  await writeScenarioRow(tab, row('ac1', { cells: [`'=IMPORTXML("x")`, 1] }));
  assert.ok(!bodies.join('').includes('formulaValue'));
  // Google отдаёт значение без апострофа: отмене это не мешает.
  sheet().rows[1]![0] = '=IMPORTXML("x")';
  assert.equal(
    await removeScenarioRow(tab, row('ac1', { cells: [`'=IMPORTXML("x")`, 1] })),
    'removed',
  );
});
