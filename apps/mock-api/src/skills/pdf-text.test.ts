import assert from 'node:assert/strict';
import test from 'node:test';
import { fakePdf } from '../testing/fake-pdf.js';
import { PDF_BYTES, PDF_CHARS, pdfText } from './pdf-text.js';

/** Текст чужого PDF: отдельный поток, пределы, понятный отказ. */

const INVOICE = [
  'Invoice No 118 from 12.01.2027',
  'Supplier: Example LLP',
  'Total due: 184 000 KZT',
];

test('текст страниц по порядку, строки не слиплись', async () => {
  const found = await pdfText(fakePdf([INVOICE, ['Pay before 20.01.2027']]));
  assert.ok(found.ok);
  assert.equal(found.cut, false);
  assert.match(found.text, /^Invoice No 118 from 12\.01\.2027\nSupplier: Example LLP\nTotal due/);
  assert.match(found.text, /Pay before 20\.01\.2027$/);
});

test('скан, битый файл, не PDF, большой, зависший — отказ, а не падение', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const reason = async (content: Uint8Array, ms?: number) => {
    const found = await pdfText(content, ms);
    return found.ok ? 'ok' : found.reason;
  };
  assert.equal(await reason(fakePdf([[]])), 'scan');
  assert.equal(await reason(Buffer.from('%PDF-1.7\nсломан')), 'unreadable');
  assert.equal(await reason(Buffer.from('<html>')), 'unreadable');
  assert.equal(
    await reason(Buffer.concat([fakePdf([INVOICE]), Buffer.alloc(PDF_BYTES)])),
    'unreadable',
  );
  assert.equal(await reason(fakePdf([INVOICE]), 1), 'unreadable', 'предел времени');
  assert.equal(await reason(fakePdf([INVOICE])), 'ok', 'следующий файл читается');
});

test('длинный файл: начало и отметка, что прочитан не весь', async () => {
  const page = Array.from({ length: 60 }, (_, at) => `Line ${at} of a long agreement text here`);
  const long = await pdfText(fakePdf(Array.from({ length: 12 }, () => page)));
  assert.ok(long.ok && long.cut && long.text.length <= PDF_CHARS);
  const many = await pdfText(fakePdf(Array.from({ length: 22 }, () => INVOICE)));
  assert.ok(many.ok && many.cut);
});

test('очередь не растёт без предела', async () => {
  const found = await Promise.all(Array.from({ length: 7 }, () => pdfText(fakePdf([INVOICE]))));
  assert.deepEqual(
    found.map((item) => (item.ok ? 'ok' : item.reason)),
    ['ok', 'ok', 'ok', 'ok', 'ok', 'busy', 'busy'],
  );
});
