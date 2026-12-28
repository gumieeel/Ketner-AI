import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../db/migrate.js';
import { MIGRATIONS } from '../db/migration-list.js';
import { openTestSql } from '../testing/sql.js';
import { DealStore } from './deal-store.js';
import { moved, newDeal, type Deal, type DealStage } from './deals.js';
import { periodDays } from './ledger.js';
import { SalesSummary, asksSales, salesTotals, totalsText, type SalesRow } from './sales-totals.js';

/** Итоги продаж: что считаем, чего не говорим при малом числе и где проходит граница дня. */

const TODAY = '2027-01-13';
const WEEK = periodDays('last_week', TODAY)!; // 4–10 января

function row(stage: DealStage, change: Partial<SalesRow> = {}): SalesRow {
  return {
    source: 'telegram',
    stage,
    reached: { new: '2027-01-05T06:00:00.000Z' },
    lostReason: null,
    amount: null,
    currency: null,
    createdOn: '2027-01-05',
    wonOn: stage === 'won' ? '2027-01-08' : null,
    ...change,
  };
}
const times = (count: number, item: SalesRow) => Array.from({ length: count }, () => item);

test('воронка, оплаты, источники и где теряем', () => {
  const lost = (reason: SalesRow['lostReason']) =>
    row('lost', { reached: { offered: '2027-01-06T06:00:00.000Z' }, lostReason: reason });
  const rows = [
    ...times(4, row('new', { source: 'web' })),
    ...times(3, row('won', { amount: 100_000, currency: 'KZT' })),
    row('won'),
    ...times(2, row('agreed')),
    ...times(2, lost('price')),
    lost('other'),
    row('lost', { lostReason: 'no_reply' }),
    // Заявка прошлой недели, оплата — этой: в воронке её нет, в оплатах есть.
    row('won', { createdOn: '2026-12-30', amount: 50_000, currency: 'KZT' }),
    // Прошлая неделя.
    row('new', { createdOn: '2026-12-31' }),
  ];
  const totals = salesTotals(rows, WEEK);
  assert.deepEqual(
    [totals.leads, totals.offered, totals.agreed, totals.won, totals.percent],
    [14, 9, 6, 4, 29],
  );
  assert.deepEqual(totals.paid, {
    count: 5,
    unpriced: 1,
    sums: [{ currency: 'KZT', amount: 350_000, average: 87_500 }],
  });
  assert.deepEqual(totals.sources, [
    { source: 'telegram', count: 10 },
    { source: 'web', count: 4 },
  ]);
  assert.deepEqual(totals.lost, {
    after: 'offered',
    count: 3,
    of: 9,
    reason: { code: 'price', count: 2 },
  });
  assert.equal(totals.before.leads, 2);

  const text = totalsText(totals, WEEK, TODAY);
  assert.match(text, /Заявок 14 → предложили 9 → договорились 6 → оплатили 4 \(29%\)/);
  assert.match(
    text,
    /Оплат за это время: 5 на 350\s000\s₸, средний чек 87\s500\s₸\. Без суммы: 1\./,
  );
  assert.match(text, /Где теряем: после цены — 3 из 9\. Чаще всего: «дорого» \(2\)\./);
  assert.match(text, /Перед этим: заявок 2, оплат 0\./);
});

test('мало заявок — без процентов; валюты не складываем; пусто — так и говорим', () => {
  const few = salesTotals(
    [
      row('won', { amount: 1000, currency: 'KZT' }),
      row('won', { amount: 20, currency: 'USD' }),
      row('talking'),
    ],
    WEEK,
  );
  assert.equal(few.percent, null);
  assert.equal(few.paid.sums.length, 2);
  const text = totalsText(few, WEEK, TODAY);
  assert.doesNotMatch(text, /%/);
  assert.match(text, /Долю оплат считаю от 10 заявок/);
  assert.match(totalsText(salesTotals([], WEEK), WEEK, TODAY), /Заявок и оплат нет\./);
});

test('возврат денег: оплата исчезает, заявка остаётся среди потерянных', () => {
  const totals = salesTotals(
    [row('lost', { reached: { agreed: '2027-01-06T06:00:00.000Z' }, wonOn: null })],
    WEEK,
  );
  assert.deepEqual([totals.won, totals.paid.count, totals.lost?.after], [0, 0, 'agreed']);
});

test('узнаём вопрос и период, чужое не трогаем', () => {
  for (const [text, period] of [
    ['Итоги продаж', 'week'],
    ['итоги продаж за месяц', 'month'],
    ['Как продажи за прошлый месяц?', 'last_month'],
    ['Как идут продажи на прошлой неделе?', 'last_week'],
    ['Отчёт по продажам за декабрь', '2026-12'],
    ['итоги продаж за январь', '2027-01'],
    ['Как продажи сегодня?', 'today'],
    ['Где мы теряем клиентов?', 'week'],
    ['sales report for last month', 'last_month'],
  ] as const) {
    assert.equal(asksSales(text, TODAY), period, text);
  }
  for (const text of [
    'Продал диван за 45 000',
    'Сколько заработали за месяц?',
    'Сколько заявок за неделю?',
    'Кому написать сегодня?',
    'Потратил 15 000 на рекламу для продаж',
    `Итоги продаж ${'и ещё '.repeat(40)}`,
  ]) {
    assert.equal(asksSales(text, TODAY), null, text);
  }
});

test('рабочие примеры остальных поручений итоги не перехватывают', () => {
  let seen = 0;
  for (const path of [
    '../owner-commands/fixtures/eval-commands/dev.json',
    './fixtures/eval-ledger/dev.json',
  ]) {
    const file = fileURLToPath(new URL(path, import.meta.url));
    assert.ok(existsSync(file), path);
    for (const text of readFileSync(file, 'utf8').matchAll(/"message":\s*("(?:[^"\\]|\\.)*")/gu)) {
      const message = JSON.parse(text[1]!) as string;
      assert.equal(asksSales(message, TODAY), null, message);
      seen += 1;
    }
  }
  assert.ok(seen > 20, `примеров: ${seen}`);
});

test('база: день по часам бизнеса, «не сделки» и чужие не считаем; ответ и понедельник', async (t) => {
  const sql = await openTestSql();
  if (!sql) return t.skip('нет PGlite и TEST_DATABASE_URL');
  t.after(() => sql.close());
  await runMigrations(sql.db, MIGRATIONS);
  const now = Date.UTC(2027, 0, 13, 4);
  const store = new DealStore(sql.runner, () => now);
  const add = (at: string, userId = 'u-a', change: (deal: Deal) => Deal = (deal) => deal) =>
    store.create(
      change(
        newDeal(
          userId,
          {
            at,
            agentId: null,
            conversationId: null,
            sourceKey: null,
            source: 'manual',
            title: '<b>Ремонт</b>',
            name: 'Марат',
            contact: null,
          },
          'talking',
        ),
      ),
    );
  // 23:30 воскресенья в Алматы (UTC+5) — ещё прошлая неделя, 00:30 понедельника — уже эта.
  await add('2027-01-10T18:30:00.000Z');
  await add('2027-01-10T19:30:00.000Z');
  await add('2027-01-06T10:00:00.000Z', 'u-b');
  await add('2027-01-06T10:00:00.000Z', 'u-a', (deal) =>
    moved(deal, 'lost', 'owner', '2027-01-07T10:00:00.000Z', 'not_a_deal'),
  );
  await add('2026-11-06T10:00:00.000Z', 'u-a', (deal) => ({
    ...moved(deal, 'won', 'owner', '2027-01-07T10:00:00.000Z'),
    amount: 45_000,
    currency: 'KZT',
  }));

  const state = { open: true };
  const summary = new SalesSummary({
    enabledFor: () => state.open,
    store: () => store,
    timeZoneOf: async () => 'Asia/Almaty',
    link: (path) => [{ text: 'Открыть', url: `https://example.com${path}` }],
    now: () => now,
  });
  const week = (await summary.view('u-a', 'last_week'))!;
  assert.deepEqual([week.totals.leads, week.totals.paid.count], [1, 1]);
  assert.equal(week.totals.paid.sums[0]!.amount, 45_000);
  assert.equal((await summary.view('u-a', 'week'))!.totals.leads, 2);
  assert.equal((await summary.view('u-b', 'last_week'))!.totals.leads, 1);
  assert.equal(await summary.view('u-a', '2027-02'), null);

  assert.match((await summary.show('u-a', 'week'))!.html, /«Продажи» выключены/);
  await store.saveSettings('u-a', { enabled: true });
  const reply = (await summary.show('u-a', 'week'))!;
  assert.match(reply.html, /Продажи за 7 дней/);
  assert.doesNotMatch(reply.html, /Ремонт|Марат/);
  assert.deepEqual(
    reply.buttons[0]!.map((item) => ('callback_data' in item ? item.callback_data : '')),
    ['cm:t:last_week', 'cm:t:month', 'cm:t:last_month'],
  );
  assert.match((await summary.show('u-a', 'чушь'))!.html, /ещё не начался/);
  assert.match((await summary.weekly('u-a'))!.html, /за прошлую неделю/);
  assert.equal(await summary.weekly('u-c'), null, 'пустая неделя');
  state.open = false;
  assert.equal(await summary.show('u-a', 'week'), null);
  assert.equal(await summary.weekly('u-a'), null);
});
