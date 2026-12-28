/**
 * PDF исходящего документа (docs/SKILLS_V4.md, 4.2): `pdfkit` и Noto Sans — в нём есть казахские буквы
 * и ₸. Текст только рисуем: разметки и ссылок из него не делаем.
 */

import { createRequire } from 'node:module';
import PDFDocument from 'pdfkit';
import { moneyText } from './money.js';
import { filledBody } from './doc-templates.js';
import { DOCUMENTS, longDay } from './document-kinds.js';
import { shiftDay } from './ledger.js';
import { LINES_MARK, lineTotal, offerTotal, qtyText, type OfferLine } from './offers.js';
import type { BusinessCard, Outgoing } from './outgoing-store.js';

const resolve = createRequire(import.meta.url).resolve;
const FONTS = {
  regular: resolve('@expo-google-fonts/noto-sans/400Regular/NotoSans_400Regular.ttf'),
  bold: resolve('@expo-google-fonts/noto-sans/700Bold/NotoSans_700Bold.ttf'),
};
const MARGIN = 50;
const GREY = '#5b6170';
const LINE = '#d5d8df';

export interface PrintedDocument {
  business: BusinessCard;
  /** «Коммерческое предложение № 3 от 28 декабря 2026 г.» */
  title: string;
  customer: string | null;
  body: string;
  lines: readonly OfferLine[];
  currency: string;
  /** «Действует до 11 января 2027 г.» */
  footer: string | null;
  /** Текст владельца целиком: шапка и подпись в нём уже есть. */
  own: boolean;
}

/** Готовый документ так, как его видит клиент: и в PDF, и по ссылке. */
export function printedOffer(offer: Outgoing, business: BusinessCard): PrintedDocument {
  const kind = DOCUMENTS[offer.kind];
  // У КП, готовых до появления поля, день считается от срока.
  const from = offer.day ?? (offer.dueOn && shiftDay(offer.dueOn, -(kind.days ?? 0)));
  const day = from && longDay(from);
  const { own } = offer;
  return {
    business,
    title: `${kind.title} № ${offer.number}${day ? ` от ${day}` : ''}`,
    customer: offer.customer,
    body: own ? filledBody(offer, business, from) : offer.body,
    lines: own && !offer.body.includes(LINES_MARK) ? [] : offer.lines,
    currency: offer.currency ?? 'KZT',
    own,
    footer: offer.dueOn && !own ? kind.footer.replace('%', longDay(offer.dueOn)) : null,
  };
}

export const documentFileName = ({ kind, number }: Pick<Outgoing, 'kind' | 'number'>) =>
  `${DOCUMENTS[kind].file}-${number.replace(/[^\w-]/gu, '')}.pdf`;

export async function documentPdf(input: PrintedDocument): Promise<Buffer> {
  const pdf = new PDFDocument({
    size: 'A4',
    margin: MARGIN,
    bufferPages: true,
    info: { Title: input.title, Author: input.business.name, Creator: 'Ketner' },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((settle, fail) => {
    pdf.on('data', (chunk: Buffer) => chunks.push(chunk));
    pdf.on('end', () => settle(Buffer.concat(chunks)));
    pdf.on('error', fail);
  });
  pdf.registerFont('regular', FONTS.regular).registerFont('bold', FONTS.bold);
  const width = pdf.page.width - 2 * MARGIN;
  const text = (value: string, font: keyof typeof FONTS, size: number, color = '#111111') =>
    pdf.font(font).fontSize(size).fillColor(color).text(value, MARGIN, pdf.y, { width });

  if (!input.own) {
    text(input.business.name, 'bold', 13);
    if (input.business.details) text(input.business.details, 'regular', 9, GREY);
    pdf.moveDown(1.5);
    text(input.title, 'bold', 16);
    if (input.customer) text(`Для: ${input.customer}`, 'regular', 11, GREY);
    pdf.moveDown(1);
  }
  const [before = '', after = ''] = input.body.split(LINES_MARK);
  if (before.trim()) {
    text(before.trim(), 'regular', 11);
    pdf.moveDown(1);
  }
  if (input.lines.length > 0) table(pdf, input.lines, input.currency, width);
  if (after.trim()) {
    pdf.moveDown(1);
    text(after.trim(), 'regular', 11);
  }
  if (input.footer) {
    pdf.moveDown(1);
    text(input.footer, 'regular', 10, GREY);
  }
  pdf.end();
  return done;
}

function table(
  pdf: PDFKit.PDFDocument,
  lines: readonly OfferLine[],
  currency: string,
  width: number,
): void {
  const discounted = lines.some(({ discount }) => discount > 0);
  const columns = [
    { title: 'Наименование', share: discounted ? 0.4 : 0.46, right: false },
    { title: 'Кол-во', share: 0.15, right: true },
    { title: 'Цена', share: 0.18, right: true },
    ...(discounted ? [{ title: 'Скидка', share: 0.08, right: true }] : []),
    { title: 'Сумма', share: discounted ? 0.19 : 0.21, right: true },
  ];
  const row = (cells: readonly string[], font: keyof typeof FONTS, color: string, size: number) => {
    pdf.font(font).fontSize(size);
    const height = Math.max(
      ...cells.map((cell, at) =>
        pdf.heightOfString(cell, { width: columns[at]!.share * width - 8 }),
      ),
    );
    if (pdf.y + height + 12 > pdf.page.height - MARGIN) {
      pdf.addPage();
      pdf.font(font).fontSize(size);
    }
    const top = pdf.y + 6;
    let left = MARGIN;
    pdf.fillColor(color);
    for (const [at, cell] of cells.entries()) {
      const { share, right } = columns[at]!;
      pdf.text(cell, left + 4, top, {
        width: share * width - 8,
        align: right ? 'right' : 'left',
      });
      left += share * width;
    }
    pdf.y = top + height + 6;
    pdf
      .moveTo(MARGIN, pdf.y)
      .lineTo(MARGIN + width, pdf.y)
      .lineWidth(0.5)
      .stroke(LINE);
  };
  row(
    columns.map(({ title }) => title),
    'regular',
    GREY,
    9,
  );
  for (const line of lines) {
    const total = lineTotal(line);
    row(
      [
        line.title,
        qtyText(line),
        line.price === null ? '—' : moneyText(line.price, currency),
        ...(discounted ? [line.discount > 0 ? `${line.discount}%` : ''] : []),
        total === null ? '—' : moneyText(total, currency),
      ],
      'regular',
      '#111111',
      10,
    );
  }
  const total = offerTotal(lines);
  if (total !== null) {
    pdf.moveDown(0.6);
    pdf
      .font('bold')
      .fontSize(12)
      .fillColor('#111111')
      .text(`Итого: ${moneyText(total, currency)}`, MARGIN, pdf.y, { width, align: 'right' });
  }
  pdf.x = MARGIN;
}
