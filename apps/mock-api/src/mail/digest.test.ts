import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCounterStore } from '../billing/cost-counters.js';
import {
  DIGEST_LINES,
  digestPeriod,
  digestText,
  sendMailDigests,
  type MailDigestDeps,
} from './digest.js';
import type { MailDigestData } from './mail-store.js';

const data = (extra: Partial<MailDigestData> = {}): MailDigestData => ({
  counts: [
    { category: 'newsletter', count: 4 },
    { category: 'lead', count: 2 },
    { category: null, count: 1 },
  ],
  toAnswer: { total: 0, items: [] },
  invoices: { total: 0, items: [] },
  tasks: { total: 0, items: [] },
  ...extra,
});

test('период: сутки до часа сводки по поясу владельца, отправка — ещё 4 часа', () => {
  const at = (iso: string, zone = 'Asia/Almaty') => digestPeriod(Date.parse(iso), 8, zone);
  // Алматы — UTC+5: 8:00 — это 03:00 UTC.
  assert.equal(at('2026-12-24T02:59:59Z'), null);
  assert.deepEqual(at('2026-12-24T03:00:00Z'), {
    since: '2026-12-23T03:00:00.000Z',
    until: '2026-12-24T03:00:00.000Z',
    today: '2026-12-24',
  });
  assert.equal(at('2026-12-24T06:59:59Z')?.today, '2026-12-24');
  assert.equal(at('2026-12-24T07:00:00Z'), null, 'в полдень сводка уже не приходит');
  // День владельца, а не UTC; граница года.
  assert.equal(at('2026-12-31T20:30:00Z', 'Pacific/Auckland')?.today, '2027-01-01');
  // Перевод стрелок: сутки в 23 часа, без разрыва с прошлой сводкой.
  assert.deepEqual(at('2027-03-28T06:10:00Z', 'Europe/Berlin'), {
    since: '2027-03-27T07:00:00.000Z',
    until: '2027-03-28T06:00:00.000Z',
    today: '2027-03-28',
  });
});

test('текст: важное первым, списки с «и ещё», писем нет — сообщения нет', () => {
  assert.equal(digestText(data({ counts: [] })), null);
  assert.equal(
    digestText(data()),
    '☀️ <b>Почта за сутки: новых писем — 7</b>\nновые заявки — 2, рассылки — 4, без разбора — 1',
  );
  const text = digestText(
    data({
      toAnswer: { total: 7, items: [{ from: 'Дарья', about: 'Спрашивает цену стрижки' }] },
      tasks: { total: 1, items: [{ text: 'Отправить договор', from: 'ООО «Ромашка»' }] },
      invoices: {
        total: 2,
        items: [
          { value: 15000, currency: 'KZT', what: 'аренда', from: 'БЦ' },
          { value: 99.5, currency: null, what: '', from: 'shop@example.com' },
        ],
      },
    }),
  )!.replace(/\u00a0/g, ' ');
  assert.match(
    text,
    /<b>Нужен ваш ответ: 7<\/b>\n• Дарья: Спрашивает цену стрижки\nи ещё 6\n\n<b>Срок сегодня: 1<\/b>\n• Отправить договор \(ООО «Ромашка»\)\n/,
  );
  assert.match(text, /• 15 000 KZT — аренда \(БЦ\)\n• 99,5 — счёт \(shop@example\.com\)$/);
});

test('всё из письма экранировано, в одну строку и помещается в сообщение Telegram', () => {
  const evil = `<a href="https://evil.example">x</a> & <b>\n${'<'.repeat(500)}`;
  const many = <T>(item: T) => ({ total: 99, items: Array<T>(DIGEST_LINES).fill(item) });
  const text = digestText(
    data({
      toAnswer: many({ from: evil, about: evil }),
      tasks: many({ text: evil, from: evil }),
      invoices: many({ value: 1, currency: evil, what: evil, from: evil }),
    }),
  )!;
  assert.deepEqual([...new Set(text.match(/<[^>]*>/g))].sort(), ['</b>', '<b>']);
  assert.equal(text.match(/<b>/g)!.length, 4, 'только наши заголовки');
  assert.ok(/&(lt|#60);a href=/.test(text));
  assert.equal(text.split('\n').filter((line) => line.startsWith('•')).length, 3 * DIGEST_LINES);
  // Предел Telegram — 4096 символов после разбора разметки.
  const shown = text.replace(/<\/?b>/g, '').replace(/&(lt|gt|amp|quot|#\d+);/g, 'x');
  assert.ok(shown.length < 4096, String(shown.length));
});

function setup(extra: Partial<MailDigestDeps> = {}) {
  const state = { fail: false, now: Date.parse('2026-12-24T05:05:00Z'), data: data() };
  const sent: string[] = [];
  const periods: string[] = [];
  const deps: MailDigestDeps = {
    store: () => ({
      owners: async () => ['u-a'],
      digest: async (_userId, period) => {
        periods.push(period.today);
        return state.data;
      },
    }),
    claims: (() => {
      const claims = new MemoryCounterStore();
      return () => claims;
    })(),
    allowed: () => true,
    hourOf: () => 8,
    timeZoneOf: () => null,
    telegram: {
      canNotify: () => true,
      send: async (userId) => {
        if (state.fail) throw new Error('Telegram не принял сообщение');
        sent.push(userId);
      },
    },
    now: () => state.now,
    ...extra,
  };
  return { state, sent, periods, deps };
}

test('одна в день, даже при двух обходах сразу; на следующий день — снова', async () => {
  const { state, sent, deps } = setup();
  await Promise.all([sendMailDigests(deps), sendMailDigests(deps)]);
  await sendMailDigests(deps);
  assert.deepEqual(sent, ['u-a']);
  state.now += 24 * 3_600_000;
  assert.equal(await sendMailDigests(deps), 1);
  assert.equal(sent.length, 2);
});

test('не ушла — следующий обход повторит; писем нет — не спрашиваем снова', async () => {
  const { state, sent, periods, deps } = setup();
  state.fail = true;
  assert.equal(await sendMailDigests(deps), 0);
  state.fail = false;
  assert.equal(await sendMailDigests(deps), 1);
  assert.deepEqual(sent, ['u-a']);

  state.now += 24 * 3_600_000;
  state.data = data({ counts: [] });
  periods.length = 0;
  await sendMailDigests(deps);
  await sendMailDigests(deps);
  assert.equal(sent.length, 1);
  assert.deepEqual(periods, ['2026-12-25']);
});

test('выключена, закрыта, Telegram не привязан или ещё рано — ничего', async () => {
  for (const extra of [
    { hourOf: () => null },
    { hourOf: () => 9 },
    { allowed: () => false },
    { telegram: { canNotify: () => false, send: async () => assert.fail('не должно уйти') } },
    { claims: () => null },
    { store: () => null },
  ] satisfies Partial<MailDigestDeps>[]) {
    const { sent, periods, deps } = setup(extra);
    assert.equal(await sendMailDigests(deps), 0);
    assert.deepEqual([sent, periods], [[], []]);
  }
});
